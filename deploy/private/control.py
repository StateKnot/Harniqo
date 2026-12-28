#!/usr/bin/env python3
"""Single private control node. Run from the installed release as site administrator."""
import argparse
import fcntl
import ipaddress
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
import tempfile
from uuid import uuid4

import services
from bundle import FORMAT, IMAGES, require, run, verify_image

ROOT = Path(__file__).resolve().parents[2]
NODE = ROOT / 'node/bin/node'
ADMIN = Path('/etc/harniqo-private')
UNITS = Path('/etc/systemd/system')
RUNNER = 'harniqo-private-runner.service'
API = 'harniqo-private-api.service'
HTTP = 'harniqo-private-discovery.service'


def validate(site, identity):
    fields = {'host', 'bind', 'httpPort', 'httpsPort', 'runnerPort', 'databasePort', 'identity', 'budget'}
    require(isinstance(site, dict) and fields <= set(site) <= fields | {'objects', 'openbao'}, 'unexpected site fields')
    host = site['host']
    require(isinstance(host, str) and len(host) <= 253 and all(
        re.fullmatch('[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', label) for label in host.split('.')), 'invalid host')
    bind = ipaddress.IPv4Address(site['bind'])
    require(str(bind) == site['bind'] and not (bind.is_unspecified or bind.is_multicast or bind.is_reserved),
            'bind one IPv4 interface explicitly')
    ident = site['identity']
    require(identity in ('standalone', 'external') and ident['mode'] == identity, 'wrong release identity mode')
    ports = [site[k] for k in ('httpsPort', 'runnerPort', 'databasePort')]
    if 'objects' in site:
        objects = site['objects']
        require(set(objects) == {'port','bucket'} and re.fullmatch('[a-z][a-z0-9-]{1,61}[a-z0-9]', objects['bucket']),
                'invalid private bucket')
        ports.append(objects['port'])
    if 'openbao' in site:
        require(set(site['openbao']) == {'port'}, 'invalid OpenBao fields')
        ports.append(site['openbao']['port'])
    if site['httpPort'] is not None:
        ports.append(site['httpPort'])
    if identity == 'standalone':
        require(set(ident) == {'mode', 'port', 'username'} and
                re.fullmatch('[a-z0-9][a-z0-9_.-]{1,62}', ident['username']), 'invalid initial user')
        ports.append(ident['port'])
    else:
        require(set(ident) == {'mode', 'issuer', 'clientId', 'audience', 'profile', 'jwks', 'subject', 'algorithm'},
                'invalid external identity fields')
    require(all(type(p) is int and 10000 <= p <= 10100 and p != 10023 for p in ports)
            and len(ports) == len(set(ports)), 'invalid or conflicting ports')
    budget = site['budget']
    require(set(budget) == {'organizationRunLimit', 'projectRunLimit', 'concurrentLimit'} and
            all(type(v) is int and 0 < v <= 2147483647 for v in budget.values())
            and budget['concurrentLimit'] <= min(budget.values()), 'invalid project limits')


def secure(path, *, maximum=65536):
    info = path.lstat()
    require(path.resolve() == path and stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
            and not info.st_mode & 0o077 and info.st_nlink == 1 and 0 < info.st_size <= maximum,
            'expected private owner-only regular file: ' + path.name)
    return path.read_bytes()


def write(path, value):
    if not isinstance(value, bytes):
        value = (json.dumps(value, indent=2) + '\n').encode()
    with path.open('xb') as file:
        file.write(value)


def settings(directory, site, release):
    profile = json.loads(secure(directory / 'profile.json'))
    organization = profile['organizationId']
    principal = profile['principalId']
    idp = site['identity']
    if idp['mode'] == 'standalone':
        issuer = f"https://{site['host']}:{idp['port']}/realms/harniqo"
        subject = str(uuid4())
        password = secrets.token_urlsafe(32)
        realm = json.loads((ROOT / 'deploy/identity/standalone/harniqo-realm.json').read_text())
        # Realm import does not schedule a password change from temporary alone.
        realm['users'] = [dict(id=subject, username=idp['username'], enabled=True,
                              requiredActions=['UPDATE_PASSWORD'],
                              credentials=[dict(type='password', value=password, temporary=True)])]
        write(directory / 'realm.json', realm)
        write(directory / 'first-login.password', (password + '\n').encode())
        write(directory / 'identity-db.password', (secrets.token_hex(32) + '\n').encode())
        idp = dict(issuer=issuer, jwks=issuer + '/protocol/openid-connect/certs', audience='harniqo-workbench',
                   clientId='harniqo-desktop', subject=subject, algorithm='RS256', profile='keycloak')
    write(directory / 'seed.json', dict(
        profile={k: profile[k] for k in ('organizationId', 'projectId', 'budgetPolicyId')},
        identities=[dict(issuer=idp['issuer'], subject=idp['subject'], principalId=principal, canRead=True, canSubmit=True)],
        budget=site['budget']))
    write(directory / 'discovery.json', dict(issuer=idp['issuer'], client_id=idp['clientId'],
          required_scopes=['openid', 'profile'], authorization_code_pkce_required=True))
    version = json.loads((ROOT / 'package.json').read_text())['version']
    write(directory / 'workbench.json', dict(
        access=dict(organizationId=organization, issuer=idp['issuer'], jwksUri=idp['jwks'], audience=idp['audience'],
                    desktopClientId=idp['clientId'], accessTokenProfile=idp['profile'], algorithm=idp['algorithm']),
        platform=dict(platform_id=str(uuid4()), platform_epoch=profile['platformEpoch'], build_id=release['revision'],
                      software_version=version, selected_contract_version='0.1.0', supported_contract_versions=['0.1.0'],
                      minimum_component_versions=dict(desktop=version, runner=version, execution_agent=version),
                      feature_flags=[])))
    write(directory / 'broker.keys', ['/run/credentials/' + RUNNER + '/broker.key'])
    write(directory / 'deployment.json', dict(revision=release['revision'], root=str(ROOT), site=site))


def unit_files(site, *, root=None):
    root = root or ROOT
    node = root / 'node/bin/node'

    def unit(name, program, port, creds, extra=None):
        env = {'NODE_ENV': 'production', **(extra or {})}
        if name == RUNNER:
            env.update(HARNIQO_RUNNER_API_HOST=site['bind'], HARNIQO_RUNNER_API_PORT=port)
        else:
            env.update(HARNIQO_CONTROL_HOST=site['bind'], HARNIQO_CONTROL_PORT=port,
                       HARNIQO_CONTROL_PROTOCOL='http' if name == HTTP else 'https')
        lines = ['[Unit]', 'After=network-online.target docker.service', 'Wants=network-online.target',
                 '[Service]', 'DynamicUser=yes', 'UMask=0077', 'PrivateTmp=yes', 'NoNewPrivileges=yes',
                 'ProtectSystem=strict', 'ProtectHome=yes', 'Restart=on-failure', 'RestartSec=5',
                 'WorkingDirectory=' + str(root), f'ExecStart={node} {root}/apps/control-plane/{program}.ts']
        if name == API:
            lines.extend(['StateDirectory=harniqo-private-api', 'RuntimeDirectory=harniqo-private-api',
                          'RuntimeDirectoryMode=0700'])
            env['HARNIQO_MONITOR_DIRECTORY'] = '/run/harniqo-private-api'
            if 'openbao' in site:
                lines.append(f'LoadCredential=openbao.json:{ADMIN}/openbao.json')
                env['HARNIQO_MCP_CONSENT_DIRECTORY'] = '%d'
        for filename in sorted(set(creds.values())):
            lines.append(f'LoadCredential={filename}:{ADMIN}/{filename}')
        env.update({key: '%d/' + filename for key, filename in creds.items() if key})
        lines.extend(f'Environment={key}={v}' for key, v in env.items())
        return ('\n'.join(lines) + '\n[Install]\nWantedBy=multi-user.target\n').encode()

    common = dict(HARNIQO_WORKBENCH_FILE='workbench.json', HARNIQO_ASSETS_FILE='assets.json',
                  NODE_EXTRA_CA_CERTS='trust.pem')
    discovery = dict(HARNIQO_DISCOVERY_FILE='discovery.json')
    units = {
        API: unit(API, 'main', site['httpsPort'], dict(**common, **discovery,
                  HARNIQO_TLS_CERT_FILE='api.pem', HARNIQO_TLS_KEY_FILE='api.key',
                  HARNIQO_WORKBENCH_DATABASE_URL_FILE='control.database-url'),
                  dict(HARNIQO_HARBOR_PYTHON=root / 'harbor/bin/python',
                       HARNIQO_HARBOR_SCRATCH='/var/lib/harniqo-private-api')),
        RUNNER: unit(RUNNER, 'main-runner-api', site['runnerPort'],
                     {**common, 'HARNIQO_TLS_CERT_FILE': 'runner.pem', 'HARNIQO_TLS_KEY_FILE': 'runner.key',
                      'HARNIQO_RUNNER_CA_FILE': 'runner-issuer.pem', 'HARNIQO_RUNNER_CA_KEY_FILE': 'runner-issuer.key',
                      'HARNIQO_RUNNER_API_DB_FILE': 'runner_api.database-url',
                      'HARNIQO_VM_BROKER_KEYS_FILE': 'broker.keys', '': 'broker.key'}),
    }
    if site['httpPort']:
        units[HTTP] = unit(HTTP, 'main', site['httpPort'], discovery)
    return units


def execute(*args, env=None):
    subprocess.run(args, cwd=ROOT, check=True, stdin=subprocess.DEVNULL, env=env)


def probe(directory, mode):
    execute(NODE, ROOT / 'deploy/private/check.mjs', directory, mode,
            env={'PATH': '/usr/bin:/bin', 'NODE_EXTRA_CA_CERTS': str(directory / 'trust.pem')})


def initialize(source, release):
    require(not ADMIN.exists() and source.is_absolute() and source.resolve() == source
            and not source.stat().st_mode & 0o077 and source.stat().st_uid == os.getuid(),
            'use a protected input directory and an uninitialized site')
    site = json.loads(secure(source / 'site.json'))
    validate(site, release['identity'])
    inputs = ['site.json', 'api.pem', 'api.key', 'trust.pem', 'runner.pem', 'runner.key',
              'runner-issuer.pem', 'runner-issuer.key', 'broker.key']
    if 'objects' not in site:
        inputs.append('assets.json')
    if release['identity'] == 'standalone':
        inputs += ['identity.pem', 'identity.key']
    with tempfile.TemporaryDirectory(dir=ADMIN.parent) as tmp:
        temp = Path(tmp) / 'site'
        execute(sys.executable, '-I', ROOT / 'deploy/workbench/prepare.py', '--directory', temp,
                '--database-image', IMAGES['postgres'], '--database-port', str(site['databasePort']))
        # Compose is always run with explicit, verified images and paths.
        (temp / 'database.env').unlink()
        for name in inputs:
            write(temp / name, secure(source / name))
        services.prepare(temp, site, write)
        settings(temp, site, release)
        probe(temp, 'local')
        if release['identity'] == 'standalone':
            for file in ('realm.json', 'identity-db.password'):
                os.chown(temp / file, 1000, -1)
        temp.rename(ADMIN)


def references(meta):
    refs = {}
    for name, image in meta['images'].items():
        ref = verify_image(image)
        if ref.startswith('sha256:'):
            alias = 'harniqo-private-local/' + name + ':' + ref[7:]
            existing = subprocess.check_output(['docker', 'image', 'ls', '--no-trunc', '-q', alias], text=True).strip()
            if not existing:
                execute('docker', 'image', 'tag', ref, alias)
            else:
                require(existing == ref, 'offline image tag conflict')
            ref = alias
        refs[name] = ref
    return refs


def recovery_volumes(site, binding, platform):
    require(binding and binding['epoch']==platform['platform_epoch'] and binding['platform']==platform['platform_id'],
            'recovery not bound to this site')
    names = {'database'}
    if site['identity']['mode']=='standalone':
        names.add('identity')
    if 'objects' in site:
        names.add('seaweed')
    if 'openbao' in site:
        names.add('bao')
    volumes = binding['volumes']
    require(set(volumes)==names and len(set(volumes.values()))==len(names), 'incomplete recovery volume set')
    for name, volume in volumes.items():
        manifest = binding['database'] if name in ('database','identity') else binding['snapshot']
        require(re.fullmatch('[0-9a-f]{64}',volume) and re.fullmatch('[0-9a-f]{64}',manifest),
                'invalid recovery identifiers')
        labels = json.loads(run('docker','volume','inspect','--format','{{json .Labels}}',volume))
        require(labels and labels.get('harniqo.manifest')==manifest and labels.get('harniqo.cluster')==name
                and labels.get('harniqo.recovery'), 'wrong recovery volume')
    return volumes


def compose(site, refs, action, restored=None, *, project='harniqo-private'):
    env = {'PATH': '/usr/bin:/bin:/usr/local/bin', 'HOME': str(Path.home()),
           'HARNIQO_WORKBENCH_POSTGRES_IMAGE': refs['postgres'],
           'HARNIQO_WORKBENCH_DATABASE_PORT': str(site['databasePort']),
           'HARNIQO_WORKBENCH_ADMIN_PASSWORD_FILE': str(ADMIN / 'admin.password')}
    plans = [('database', 'workbench')]
    if site['identity']['mode'] == 'standalone':
        port = str(site['identity']['port'])
        env.update(HARNIQO_IDENTITY_BIND=site['bind'], HARNIQO_IDENTITY_POSTGRES_IMAGE=refs['postgres'],
                   HARNIQO_IDENTITY_KEYCLOAK_IMAGE=refs['identity'], HARNIQO_IDENTITY_PROXY_IMAGE=refs['proxy'],
                   HARNIQO_IDENTITY_DB_PASSWORD_FILE=str(ADMIN / 'identity-db.password'),
                   HARNIQO_IDENTITY_PUBLIC_HOST=site['host'], HARNIQO_IDENTITY_PUBLIC_PORT=port,
                   HARNIQO_IDENTITY_LOCAL_PORT=port, HARNIQO_IDENTITY_PUBLIC_ORIGIN='https://' + site['host'] + ':' + port,
                   HARNIQO_IDENTITY_REALM_FILE=str(ADMIN / 'realm.json'),
                   HARNIQO_IDENTITY_TLS_CERT_FILE=str(ADMIN / 'identity.pem'),
                   HARNIQO_IDENTITY_TLS_KEY_FILE=str(ADMIN / 'identity.key'))
        plans.append(('identity', 'identity/standalone'))
    for label, folder in plans:
        command = ['docker', 'compose', '--env-file', '/dev/null', '-p', project+'-'+label,
                   '-f', ROOT / 'deploy' / folder / 'compose.yaml']
        if restored is None:
            execute(*command, *action, env=env)
        else:
            key = 'workbench-data' if label=='database' else 'identity-data'
            override = dict(volumes={key:dict(name=restored[label],external=True)})
            subprocess.run([*command,'-f','-',*action], input=json.dumps(override).encode(),
                           cwd=ROOT, check=True, env=env)


def projection_unit(action):
    # systemd 255 supports LoadCredential per file. Keep a generated drop-in
    # separate from the immutable unit so a retired projection can be removed.
    directory = UNITS/(API+'.d')
    target = directory/'70-harniqo-mcp.conf'
    marker = b'# managed by harniqo-private\n[Service]\n'
    require(not directory.is_symlink() and not target.is_symlink(), 'unexpected drop-in link')
    if directory.exists():
        require(directory.stat().st_uid == os.getuid() and not directory.stat().st_mode & 0o022,
                'insecure drop-in directory')
    if target.exists():
        require(target.is_file() and target.stat().st_uid == os.getuid() and target.read_bytes().startswith(marker),
                'conflicting MCP drop-in')
    if action == 'down':
        target.unlink(missing_ok=True)
        return
    lines = []
    for path in sorted((ADMIN/'mcp').iterdir()):
        require(re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.[1-9][0-9]*\.json', path.name),
                'invalid MCP projection')
        projection = json.loads(secure(path))
        require(isinstance(projection, dict) and projection.get('token') is None, 'API projections cannot contain tokens')
        lines.append(f'LoadCredential={path.name}:{path}\n')
    if action == 'up':
        directory.mkdir(exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=directory, delete=False) as file:
            file.write(marker + ''.join(lines).encode())
        os.replace(file.name, target)


def operate(action, release, input_path=None, admin_file=None, certificate=None):
    require(ADMIN.resolve() == ADMIN and ADMIN.stat().st_uid == 0 and not ADMIN.stat().st_mode & 0o077,
            'insecure deployment directory')
    site = json.loads(secure(ADMIN / 'site.json'))
    validate(site, release['identity'])
    deployment = json.loads(secure(ADMIN / 'deployment.json'))
    if action in ('up','down'):
        require('canaryMember' not in json.loads(secure(ADMIN/'workbench.json')),
                'finish or abort the active preview using cutover.py')
    restored = data = None
    if 'recovery' in deployment:
        restored = recovery_volumes(site, deployment.pop('recovery'), json.loads(secure(ADMIN/'workbench.json'))['platform'])
        data = {k:v for k,v in restored.items() if k in ('seaweed','bao')}
        require(action!='bao-init', 'cannot initialize recovered key storage')
    require(deployment == dict(revision=release['revision'], root=str(ROOT), site=site), 'wrong release for this site')
    if action in ('model-import', 'model-grant', 'model-bind', 'model-unbind', 'mcp-import', 'mcp-bind', 'mcp-unbind'):
        require('openbao' in site and input_path is not None and admin_file is not None,
                'managed OpenBao, private --input and --admin-file required')
        require(not admin_file.is_relative_to(ADMIN) and not input_path.is_relative_to(ADMIN),
                'keep import material and operator tokens outside the deployment')
        admin = secure(admin_file).decode().strip()
        require(re.fullmatch('[!-~]{1,4096}', admin), 'invalid operator token')
        if action in ('model-bind', 'model-unbind', 'mcp-bind', 'mcp-unbind'):
            require(certificate is not None, 'gateway --certificate required')
        configure = services.mcp_service if action.startswith('mcp-') else services.model
        configure(ADMIN, site, admin, json.loads(secure(input_path)), action,
                  secure(certificate) if certificate else None)
        return
    if action.startswith('bao-'):
        require('openbao' in site and input_path is not None, 'managed OpenBao and --input required')
        if action == 'bao-init':
            services.initialize(ADMIN, site, input_path)
            return
        secret = secure(input_path).decode().strip()
        require(re.fullmatch('[!-~]{1,4096}', secret), 'invalid credential file')
        if action == 'bao-unseal':
            status = services.request(ADMIN, site, 'sys/unseal', body={'key': secret}, method='PUT')
            print(json.dumps({'sealed': status['sealed'], 'progress': status['progress']}))
        else:
            services.provision(ADMIN, site, secret)
        return
    units = unit_files(site)
    for name, content in units.items():
        target = UNITS / name
        require(not target.is_symlink() and (not target.exists() or (target.is_file() and target.stat().st_uid == 0 and
                not target.stat().st_mode & 0o022 and target.read_bytes() == content)), 'conflicting unit')
    if action == 'down':
        if 'openbao' in site:
            projection_unit(action)
        for name in units:
            if (UNITS / name).exists():
                execute('systemctl', 'disable', '--now', name)
                (UNITS / name).unlink()
        execute('systemctl', 'daemon-reload')
        compose(site, IMAGES, ['down'], restored)
        services.compose(ADMIN, site, IMAGES, ['down'], restored=data)
        return
    for name in ('assets.json', 'api.key', 'runner.key', 'runner-issuer.key', 'broker.key', 'admin.password',
                 'discovery.json', 'workbench.json', 'seed.json', 'trust.pem'):
        secure(ADMIN / name)
    if release['identity'] == 'standalone':
        secure(ADMIN / 'identity.key')
    probe(ADMIN, 'local')
    refs = references(release)
    services.compose(ADMIN, site, refs, ['config', '-q'], restored=data)
    start = ['up', '-d', '--pull', 'never', '--no-build', '--wait', '--wait-timeout', '240']
    if action in ('services', 'up'):
        services.compose(ADMIN, site, refs, start, restored=data)
        if 'objects' in site:
            probe(ADMIN, 'objects' if restored is None else 'restored-objects')
        if 'openbao' in site:
            status = services.ready(ADMIN, site)
            print(json.dumps({k: status[k] for k in ('initialized', 'sealed')}))
        if action == 'services':
            return
    if 'openbao' in site and action != 'check':
        require(not services.ready(ADMIN, site)['sealed'], 'initialize and unseal OpenBao before up')
        services.check_access(ADMIN, site, json.loads(secure(ADMIN/'openbao.json')))
        services.check_access(ADMIN, site, json.loads(secure(ADMIN/'gateway-openbao.json')), True)
    if 'openbao' in site:
        projection_unit(action)
    compose(site, refs, ['config', '-q'], restored)
    if action == 'check':
        return
    if action == 'diagnose':
        services.compose(ADMIN, site, refs, ['ps'], restored=data)
        compose(site, refs, ['ps'], restored)
        execute('systemctl', 'is-active', *units)
        probe(ADMIN, 'live')
        return
    compose(site, refs, start, restored)
    if restored is not None:
        probe(ADMIN, 'recovered')
    probe(ADMIN, 'dependencies')
    bootstrap = [NODE, ROOT / 'deploy/workbench/bootstrap.mjs', ADMIN]
    # The physical image already contains the original permissions, including revocations.
    if restored is None:
        execute(*bootstrap, ADMIN / 'seed.json')
    receipt = ADMIN / 'initial-grant.json'
    if restored is None and not receipt.exists():
        profile = json.loads(secure(ADMIN / 'profile.json'))
        execute(*bootstrap, 'deployment-permission', 'grant', profile['organizationId'],
                profile['projectId'], profile['principalId'])
        write(receipt, {'initialized': True})
    for name, content in units.items():
        target = UNITS / name
        if not target.exists():
            write(target, content)
            target.chmod(0o644)
    execute('systemctl', 'daemon-reload')
    execute('systemctl', 'enable', '--now', *units)
    import time
    for _ in range(60):
        try:
            probe(ADMIN, 'live')
            execute('systemctl', 'is-active', *units)
            return
        except subprocess.CalledProcessError:
            time.sleep(1)
    raise ValueError('control node not ready, inspect systemd units')


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['init', 'check', 'services', 'bao-init', 'bao-unseal',
                                           'bao-provision', 'model-import', 'model-grant',
                                           'model-bind', 'model-unbind', 'mcp-import', 'mcp-bind',
                                           'mcp-unbind', 'up', 'down', 'diagnose'])
    parser.add_argument('--input', type=Path)
    parser.add_argument('--admin-file', type=Path)
    parser.add_argument('--certificate', type=Path)
    args = parser.parse_args()
    require(os.getuid() == 0 and ROOT.is_relative_to('/opt') and re.fullmatch('/[a-zA-Z0-9_./-]+', str(ROOT)),
            'use a system installation under /opt')
    for path in [ROOT, *ROOT.parents]:
        require(path.stat().st_uid == 0 and not path.stat().st_mode & 0o022, 'release must be administrator-owned')
    release = json.loads((ROOT / 'release.json').read_text())
    require(release['identity'] in ('standalone', 'external') and release['format'] == FORMAT and re.fullmatch('[a-f0-9]{40}', release['revision']), 'not installed')
    with open('/run/harniqo-private.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.action == 'init':
            require(args.input is not None, 'input directory required')
            initialize(args.input, release)
        else:
            operate(args.action, release, args.input, args.admin_file, args.certificate)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as e:
        sys.exit(str(e) if isinstance(e, ValueError) else 'Deployment step failed: ' + type(e).__name__)
