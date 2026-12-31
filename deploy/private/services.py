"""Private loopback data services. No bootstrap material in Compose or argv."""
from hashlib import sha256
from http.client import HTTPSConnection
from ipaddress import ip_address
import json
import os
from pathlib import Path
import re
import secrets
import ssl
import subprocess
import tempfile
import time
from urllib.parse import urlsplit
from uuid import UUID

from bundle import require


def prepare(root, site, write):
    # Only the individual, read-only bind mounts are accessible to container UIDs.
    require(not root.stat().st_mode & 0o077, 'private parent required')

    def mounted(name, value):
        write(root / name, value)
        (root / name).chmod(0o444)

    if 'objects' in site:
        objects = site['objects']
        bucket = objects['bucket']
        identities = []
        for name, actions in [('bootstrap', ['Admin']), ('assets', ['Read:'+bucket, 'Write:'+bucket, 'List:'+bucket]),
                              ('maintenance', ['Read:'+bucket, 'Write:'+bucket])]:
            cred = dict(accessKey=secrets.token_hex(12), secretKey=secrets.token_hex(32))
            identities.append(dict(name=name, credentials=[cred], actions=actions))
            if name != 'bootstrap':
                write(root/(name+'.json'), dict(endpoint='http://127.0.0.1:'+str(objects['port']), region='us-east-1',
                      bucket=bucket, accessKeyId=cred['accessKey'], secretAccessKey=cred['secretKey']))
        mounted('s3.json', dict(identities=identities))
    if 'openbao' in site:
        (root/'mcp').mkdir(mode=0o700)
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            key, cert = Path(tmp)/'key', Path(tmp)/'cert'
            subprocess.run(['openssl', 'req', '-x509', '-days', '365', '-noenc', '-newkey', 'rsa:3072',
                            '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
                            '-keyout', key, '-out', cert], check=True, stderr=subprocess.DEVNULL)
            mounted('bao.key', key.read_bytes())
            mounted('bao.pem', cert.read_bytes())
        mounted('bao.json', dict(api_addr=origin(site), cluster_addr='https://127.0.0.1:8201', disable_mlock=True,
                storage=dict(raft=dict(path='/openbao/file', node_id='harniqo-private')),
                listener=dict(tcp=dict(address='0.0.0.0:8200', tls_cert_file='/openbao/config/bao.pem',
                                       tls_key_file='/openbao/config/bao.key'))))


def compose(root, site, refs, action, project='harniqo-private-data', *, restored=None, subnets=None):
    plan = dict(services={}, volumes={}, networks={})

    def add(name, user, command, ports, data, mounts):
        plan['volumes'][name] = {}
        plan['networks'][name] = {} if subnets is None else dict(ipam=dict(config=[dict(subnet=subnets[name])]))
        volumes = [dict(type='volume', source=name, target=data)]
        for filename, target in mounts.items():
            volumes.append(dict(type='bind', source=str(root/filename), target=target,
                                read_only=True, bind=dict(create_host_path=False)))
        plan['services'][name] = dict(image=refs[name], restart='unless-stopped', user=user,
                entrypoint=[command[0]], command=command[1:], ports=ports, networks=[name], volumes=volumes,
                cap_drop=['ALL'], security_opt=['no-new-privileges:true'])

    if 'objects' in site:
        add('seaweed', '1000:1000', ['/usr/bin/weed', 'server', '-dir=/data', '-ip=127.0.0.1',
            '-ip.bind=0.0.0.0', '-volume.max=8', '-s3', '-s3.port=8333', '-s3.config=/etc/seaweedfs/s3.json',
            '-s3.autoCreateBucket=false'], [f"127.0.0.1:{site['objects']['port']}:8333"], '/data',
            {'s3.json': '/etc/seaweedfs/s3.json'})
        # Allow SeaweedFS to flush its directories before a cold backup or shutdown.
        plan['services']['seaweed']['stop_grace_period'] = '60s'
        # The S3 socket is live before the master can allocate writable volumes.
        plan['services']['seaweed']['healthcheck'] = dict(
            test=['CMD-SHELL', 'curl -fsS --max-time 2 http://127.0.0.1:9333/cluster/status | '
                  'grep -Eiq \'"isLeader"[[:space:]]*:[[:space:]]*true\''],
            interval='2s', timeout='4s', retries=40)
    if 'openbao' in site:
        port = site['openbao']['port']
        add('bao', '100:1000', ['/usr/bin/bao', 'server', '-config=/openbao/config/bao.json'],
            [f'127.0.0.1:{port}:8200', f'[::1]:{port}:8200'], '/openbao/file',
            {n: '/openbao/config/'+n for n in ('bao.json', 'bao.key', 'bao.pem')})
    if restored is not None:
        require(set(restored) == set(plan['volumes']) and len(set(restored.values())) == len(restored),
                'incomplete recovery volume set')
        for name, volume in restored.items():
            require(re.fullmatch('[a-f0-9]{64}', volume), 'invalid recovery volume')
            plan['volumes'][name] = dict(name=volume, external=True)
    if plan['services']:
        subprocess.run(['docker', 'compose', '--env-file', '/dev/null', '-p', project, '-f', '-', *action],
                       input=json.dumps(plan).encode(), check=True,
                       env={'PATH': '/usr/bin:/bin:/usr/local/bin', 'HOME': str(Path.home())})


def origin(site):
    return 'https://localhost:' + str(site['openbao']['port'])


def request(root, site, path, token=None, body=None, method=None):
    ctx = ssl.create_default_context(cafile=str(root/'bao.pem'))
    conn = HTTPSConnection('localhost', site['openbao']['port'], timeout=15, context=ctx)
    headers = {'Content-Type': 'application/json'}
    if token:
        headers['X-Vault-Token'] = token
    try:
        conn.request(method or ('GET' if body is None else 'POST'), '/v1/'+path,
                     None if body is None else json.dumps(body), headers)
        response = conn.getresponse()
        require(response.status in (200, 204), f'OpenBao {path} returned {response.status}')
        raw = response.read(1024*1024)
        return json.loads(raw) if raw else {}
    finally:
        conn.close()


def ready(root, site):
    for _ in range(30):
        try:
            return request(root, site, 'sys/seal-status')
        # A published container port can close during the first TLS handshake.
        # Retry only this read. An interrupted sys/init may already have committed.
        except (ConnectionError, TimeoutError, ssl.SSLEOFError):
            time.sleep(1)
    raise ValueError('OpenBao startup timeout')


def initialize(root, site, custody):
    require(custody.is_absolute() and custody.resolve() == custody and not custody.is_relative_to(root)
            and custody.parent.stat().st_uid == os.getuid() and not custody.parent.stat().st_mode & 0o077,
            'provide a new path on protected offline media')
    require(not ready(root, site)['initialized'], 'already initialized')
    custody.mkdir(mode=0o700)
    # Persist the full response before splitting. Never retry an ambiguous init.
    with (custody/'recovery.json').open('xb') as file:
        result = request(root, site, 'sys/init', body=dict(secret_shares=5, secret_threshold=3), method='PUT')
        file.write(json.dumps(result).encode())
        file.flush()
        os.fsync(file.fileno())
    keys = result['keys_base64']
    require(len(keys) == 5, 'unexpected key count, preserve offline recovery file')
    for name, value in [('admin', result['root_token']), *[(f'share-{i+1}', k) for i, k in enumerate(keys)]]:
        with (custody/name).open('xb') as file:
            file.write((value+'\n').encode())
            file.flush()
            os.fsync(file.fileno())
    (custody/'recovery.json').unlink()


def project(root):
    profile = json.loads((root/'profile.json').read_bytes())
    return {k: str(UUID(profile[k])) for k in ('organizationId', 'projectId')}


def scope(root):
    return 'secret/data/harniqo/mcp/'+'/'.join(project(root).values())+'/'


def check_access(root, site, store, gateway=False):
    require(store['origin'] == origin(site) and store['ca'] == (root/'bao.pem').read_text()
            and store['private_addresses'] == ['127.0.0.1', '::1'], 'wrong OpenBao connection')
    path = scope(root)+'probe'
    denied = 'secret/data/harniqo/mcp/other/probe'
    result = request(root, site, 'sys/capabilities-self', store['token'], {'paths': [path, denied]})
    expected = {'read', 'update'} if gateway else {'read', 'create', 'update'}
    require(set(result[path]) == expected and result[denied] == ['deny'], 'wrong OpenBao scope')


def provision(root, site, admin):
    call = lambda path, body=None: request(root, site, path, admin, body)
    mounts = call('sys/mounts')['data']
    if 'secret/' not in mounts:
        call('sys/mounts/secret', dict(type='kv', options=dict(version='2')))
        call('secret/config', dict(max_versions=1, cas_required=True))
        mounts = call('sys/mounts')['data']
    kv = mounts['secret/']
    require(kv['type'] == 'kv' and kv['options']['version'] == '2', 'expected KV v2')
    cfg = call('secret/config')['data']
    require(cfg['max_versions'] == 1 and cfg['cas_required'], 'expected single version with CAS')
    for name, actions in [('api', ['create','read','update']), ('gateway', ['read','update'])]:
        policy = 'harniqo-mcp-'+name
        acl = {'path': {scope(root)+'*': {'capabilities': actions},
                        'sys/capabilities-self': {'capabilities': ['update']}}}
        call('sys/policies/acl/'+policy, {'policy': json.dumps(acl)})
        auth = call('auth/token/create-orphan', dict(policies=[policy], no_default_policy=True,
                    ttl='720h', renewable=False, display_name=policy))['auth']
        store = dict(origin=origin(site), ca=(root/'bao.pem').read_text(),
                     private_addresses=['127.0.0.1','::1'], token=auth['client_token'])
        check_access(root, site, store, name == 'gateway')
        target = root/'openbao.json' if name == 'api' else root/'gateway-openbao.json'
        with tempfile.NamedTemporaryFile(dir=root, delete=False) as file:
            file.write(json.dumps(store).encode())
        os.replace(file.name, target)
        print(f"{policy} TTL {auth['lease_duration']}s")


def model(root, site, admin, route, action, certificate=None):
    require(action in ('model-import', 'model-grant', 'model-bind', 'model-unbind'), 'unsupported model action')
    fields = {'providerBase', 'endpointRef', 'secretRef'}
    require(set(route) == (fields | {'key'} if action == 'model-import' else fields), 'unexpected model fields')
    base = route['providerBase']
    require(isinstance(base, str) and len(base) <= 2048 and
            re.fullmatch(r'https://[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?/(?:[A-Za-z0-9._-]+/)*v1', base) and
            not re.search(r'/\.{1,2}/', base) and urlsplit(base).port != 0, 'invalid HTTPS model base')
    ids = project(root)
    for key in ('endpointRef', 'secretRef'):
        require(str(UUID(route[key])) == route[key], 'noncanonical model reference')
        ids[key] = route[key]
    suffix = 'harniqo/models/'+'/'.join(ids.values())
    data = None
    if action == 'model-import':
        require(re.fullmatch('[!-~]{1,8192}', route['key']), 'invalid provider key')
        data = dict(providerBase=base, key=route['key'])
    _gateway(root, site, admin, suffix, data, dict(**ids, providerBase=base), action, certificate)


def mcp_service(root, site, admin, route, action, certificate=None):
    require(action in ('mcp-import', 'mcp-bind', 'mcp-unbind'), 'unsupported MCP action')
    fields = {'organization_id', 'project_id', 'endpoint_ref', 'secret_ref', 'secret_version',
              'url', 'private_addresses', 'ca'}
    require(isinstance(route, dict) and set(route) == (fields | {'token'} if action == 'mcp-import' else fields),
            'unexpected MCP service fields')
    ids = [route[k] for k in ('organization_id', 'project_id', 'endpoint_ref', 'secret_ref')]
    require(ids[:2] == list(project(root).values()) and
            all(isinstance(k, str) and str(UUID(k)) == k for k in ids), 'wrong MCP project or reference')
    version = route['secret_version']
    require(type(version) is int and 1 <= version <= 9007199254740991, 'invalid MCP version')
    url = route['url']
    require(isinstance(url, str) and len(url) <= 2048 and
            re.fullmatch(r'https://[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?/[a-zA-Z0-9_./~-]*', url) and
            not re.search(r'/\.{1,2}(/|$)|//', urlsplit(url).path) and urlsplit(url).port != 0,
            'invalid MCP service URL')
    addresses = route['private_addresses']
    require(isinstance(addresses, list) and all(isinstance(a, str) and '%' not in a and
            re.fullmatch(r'[a-fA-F0-9.:]+', a) and ip_address(a) for a in addresses), 'invalid MCP addresses')
    require(route['ca'] is None or (isinstance(route['ca'], str) and re.fullmatch(
        r'(?:-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\r?\n?)+',
        route['ca'])), 'invalid MCP trust bundle')
    suffix = 'harniqo/mcp-services/'+'/'.join(ids)+'/'+str(version)
    public = {k: route[k] for k in sorted(fields)}
    data = None
    if action == 'mcp-import':
        require(isinstance(route['token'], str) and re.fullmatch(r'[A-Za-z0-9._~+/-]{1,4096}={0,2}', route['token']),
                'invalid MCP service credential')
        # Same canonical representation as mcpDigest for these validated JSON primitives.
        digest = sha256(json.dumps(public, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
        data = dict(route_sha256=digest, key=route['token'])
    _gateway(root, site, admin, suffix, data, public, action, certificate)


def _gateway(root, site, admin, suffix, data, route, action, certificate):
    path = 'secret/data/'+suffix
    if action in ('model-bind', 'model-unbind', 'mcp-bind', 'mcp-unbind'):
        require(isinstance(certificate, bytes) and re.fullmatch(
            rb'-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----\r?\n?', certificate),
            'expected one public gateway certificate')
        pem = certificate.decode('ascii')
        fingerprint = sha256(ssl.PEM_cert_to_DER_cert(pem)).hexdigest()
        binding = sha256((path+'/'+fingerprint).encode()).hexdigest()
        role = 'auth/harniqo-gateway/certs/'+binding
        if action in ('model-unbind', 'mcp-unbind'):
            request(root, site, role, admin, method='DELETE')
            return
        check = subprocess.run(['openssl', 'x509', '-noout', '-checkend', '60', '-ext', 'basicConstraints,extendedKeyUsage'],
                               env={'LC_ALL': 'C', 'PATH': '/usr/bin:/bin'}, input=certificate,
                               check=True, stdout=subprocess.PIPE).stdout
        require(b'CA:FALSE' in check and b'TLS Web Client Authentication' in check, 'client leaf required')
    config = request(root, site, 'secret/config', admin)['data']
    require(config['cas_required'] and config['max_versions'] == 1, 'expected dedicated KV v2')
    if data is not None:
        request(root, site, path, admin, dict(options=dict(cas=0), data=data))
        return
    # A grant issuer does not need to read the secret. The gateway
    # checks the bound origin and immutable version against the actual value.
    meta = request(root, site, 'secret/metadata/'+suffix, admin)['data']
    version = meta['versions']['1']
    require(meta['current_version'] == 1 and not version['destroyed'] and not version['deletion_time'],
            'expected a live immutable reference')
    prefix = 'harniqo-mcp-service-' if action == 'mcp-bind' else 'harniqo-model-'
    policy = prefix+sha256(path.encode()).hexdigest()
    acl = {'path': {path: {'capabilities': ['read']}}}
    request(root, site, 'sys/policies/acl/'+policy, admin, dict(policy=json.dumps(acl)))
    if action in ('model-bind', 'mcp-bind'):
        mounts = request(root, site, 'sys/auth', admin)['data']
        mount = 'harniqo-gateway/'
        if mount not in mounts:
            request(root, site, 'sys/auth/harniqo-gateway', admin, dict(type='cert'))
        else:
            require(mounts[mount]['type'] == 'cert', 'gateway auth path already occupied')
        request(root, site, role, admin, dict(certificate=pem, token_policies=[policy],
                token_no_default_policy=True, token_num_uses=1, token_ttl='60s', token_max_ttl='60s'))
        grant = dict(origin=origin(site), ca=(root/'bao.pem').read_text(), fingerprint=fingerprint, binding=binding)
        if action == 'mcp-bind':
            public = dict(**route, grant=dict(kind='harniqo.openbao.mcp-service.v1', **grant))
        else:
            public = dict(kind='harniqo.openbao.gateway.v1', **route, **grant)
        require(len(json.dumps(public, indent=2)) <= 65536, 'gateway projection too large')
        with tempfile.NamedTemporaryFile(dir=root, delete=False) as file:
            file.write(json.dumps(public, indent=2).encode())
        name = binding+'.binding.json'
        os.replace(file.name, root/name)
        print(name)
        return
    auth = request(root, site, 'auth/token/create-orphan', admin, dict(
        policies=[policy], no_default_policy=True, ttl='1h', renewable=False, display_name=policy))['auth']
    grant = dict(kind='harniqo.openbao.model.v1', **route, origin=origin(site),
                 ca=(root/'bao.pem').read_text(), token=auth['client_token'])
    name = route['endpointRef']+'.'+route['secretRef']+'.grant.json'
    with tempfile.NamedTemporaryFile(dir=root, delete=False) as file:
        file.write(json.dumps(grant, indent=2).encode())
    os.replace(file.name, root/name)
    print(f"{name} TTL {auth['lease_duration']}s")
