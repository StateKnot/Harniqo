"""Exercise gateway login and revocation on a disposable Linux OpenBao volume."""
from hashlib import sha256
from http.client import HTTPSConnection
import ssl
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile
import time
from uuid import uuid4

from bundle import IMAGES, require
import control
import gateway
import services


def verify_service(root, site, admin, client, other, public):
    org, project = services.project(root).values()
    route = dict(organization_id=org, project_id=project, endpoint_ref=str(uuid4()),
                 secret_ref=str(uuid4()), secret_version=1, url='https://reports.example.invalid/mcp',
                 private_addresses=['127.0.0.1', '::1'], ca=(root/'bao.pem').read_text())
    values = {1: secrets.token_hex(26), 2: secrets.token_hex(26)}

    def check(version, allowed, directory=client):
        file = directory/(route['secret_ref']+'.'+str(version)+'.json')
        subprocess.run([control.NODE, '--input-type=module', '-e', """
            import {mcpServiceToken} from './apps/control-plane/provider-token.ts';
            import {readFileSync} from 'node:fs';
            import assert from 'node:assert/strict';
            const path=process.argv[1], {grant,...route}=JSON.parse(readFileSync(path));
            const read=(scope=route,current=async()=>true)=>mcpServiceToken(path,grant,scope,current,AbortSignal.timeout(5000));
            if(process.argv[2]==='allow') {
              const sample=readFileSync(0,'utf8');
              assert.ok(await read()===sample);
              await assert.rejects(read({...route,url:'https://other.example.invalid/mcp'}),/mcp_grant_unavailable/);
              await assert.rejects(read({...route,secret_version:route.secret_version+1}),/mcp_grant_unavailable/);
              await assert.rejects(read(route,async()=>false),/mcp_grant_unavailable/);
            } else await assert.rejects(read(),/mcp_grant_unavailable/);
        """, file, 'allow' if allowed else 'deny'], input=values[version].encode(), cwd=control.ROOT, check=True)

    for version, token in values.items():
        current = dict(route, secret_version=version)
        services.mcp_service(root, site, admin, dict(current, token=token), 'mcp-import')
        try:
            services.mcp_service(root, site, admin, dict(current, token=token), 'mcp-import')
        except ValueError as error:
            require(str(error).endswith('400'), 'unexpected import failure')
        else:
            raise ValueError('MCP service version overwritten')
        path = 'secret/data/harniqo/mcp-services/'+'/'.join(
            [org, project, route['endpoint_ref'], route['secret_ref'], str(version)])
        for name in ['openbao.json', 'gateway-openbao.json']:
            member_token = json.loads(control.secure(root/name))['token']
            try:
                services.request(root, site, path, member_token)
            except ValueError as error:
                require(str(error).endswith('403'), 'unexpected service scope rejection')
            else:
                raise ValueError('member token read a service credential')
        before = set(root.glob('*.binding.json'))
        services.mcp_service(root, site, admin, current, 'mcp-bind', public)
        binding, = set(root.glob('*.binding.json')) - before
        payload = control.secure(binding)
        require(token.encode() not in payload and b'"token"' not in payload and b'PRIVATE KEY' not in payload,
                'non-public MCP binding')
        for directory in [client, other]:
            control.write(directory/(route['secret_ref']+'.'+str(version)+'.json'), payload)
        check(version, True)
        check(version, False, other)
    for invalid in [dict(route, project_id=str(uuid4())), dict(route, secret_version=True),
                    dict(route, token=values[1]), dict(route, url='http://localhost/test')]:
        try:
            services.mcp_service(root, site, admin, invalid, 'mcp-bind', public)
        except ValueError:
            pass
        else:
            raise ValueError('invalid service binding accepted')
    services.mcp_service(root, site, admin, route, 'mcp-unbind', public)
    check(1, False)
    check(2, True)
    print('MCP service immutable import, pinned route, certificate and version isolation, unbind OK')


def run(parent, peer=None):
    root = parent/'site'
    root.mkdir()
    site = dict(openbao=dict(port=10091))
    control.write(root/'profile.json', dict(organizationId=str(uuid4()), projectId=str(uuid4())))
    services.prepare(root, site, control.write)
    project = 'harniqo-m701-'+secrets.token_hex(8)
    custody = parent/'offline'
    route = dict(endpointRef=str(uuid4()), secretRef=str(uuid4()), providerBase='https://model.example.invalid/v1')
    sample = secrets.token_hex(24)
    client = parent/'gateway'
    other = parent/'other'
    fingerprint = gateway.identity(client)
    gateway.identity(other)
    public = control.secure(client/'gateway.pem')

    def verify(file, allowed):
        subprocess.run([control.NODE, '--input-type=module', '-e', '''
            import {providerToken} from './apps/control-plane/provider-token.ts';
            import {readFileSync} from 'node:fs';
            import assert from 'node:assert/strict';
            const providerGrantFile=process.argv[1], ref=JSON.parse(readFileSync(providerGrantFile));
            const cfg={providerGrantFile,providerBase:ref.providerBase};
            if(process.argv[2]==='allow') {
              const sample=readFileSync(0,'utf8');
              for(let i=0;i<2;i++) assert.ok(await providerToken(cfg,ref)===sample);
            } else await assert.rejects(providerToken(cfg,ref),/provider_grant_unavailable/);
        ''', file, 'allow' if allowed else 'deny'], input=sample.encode(), cwd=control.ROOT, check=True)

    try:
        services.compose(root, site, IMAGES, ['up','-d','--pull','never','--no-build'], project)
        services.initialize(root, site, custody)
        for i in range(1,4):
            share = control.secure(custody/f'share-{i}').decode().strip()
            services.request(root, site, 'sys/unseal', body={'key':share}, method='PUT')
        admin = control.secure(custody/'admin').decode().strip()
        services.provision(root, site, admin)
        services.model(root, site, admin, dict(**route, key=sample), 'model-import')
        services.model(root, site, admin, route, 'model-bind', public)
        binding = next(root.glob('*.binding.json'))
        payload = control.secure(binding)
        require(sample.encode() not in payload and b'PRIVATE KEY' not in payload and
                b'"token"' not in payload and json.loads(payload)['fingerprint'] == fingerprint, 'unsafe binding')
        control.write(client/'binding.json', payload)
        control.write(other/'binding.json', payload)
        # Check actual usage restrictions on the issued token independently of the gateway.
        tls = ssl.create_default_context(cafile=str(root/'bao.pem'))
        tls.load_cert_chain(client/'gateway.pem', client/'gateway.key')
        connection = HTTPSConnection('localhost', site['openbao']['port'], context=tls, timeout=8)
        try:
            connection.request('POST', '/v1/auth/harniqo-gateway/login',
                               json.dumps({'name':json.loads(payload)['binding']}), {'Content-Type':'application/json'})
            token = json.loads(connection.getresponse().read())['auth']['client_token']
        finally:
            connection.close()
        path = 'secret/data/harniqo/models/'+'/'.join(services.project(root).values())
        path += '/'+route['endpointRef']+'/'+route['secretRef']
        require(services.request(root, site, path, token)['data']['data']['key'] == sample, 'read failed')
        try:
            services.request(root, site, path, token)
        except ValueError as error:
            require(str(error).endswith('403'), 'unexpected repeated access status')
        else:
            raise ValueError('one-use token accepted twice')
        print('spent grant rejected OK')
        verify(client/'binding.json', True)
        verify(other/'binding.json', False)
        print('repeated gateway read and certificate mismatch OK', flush=True)
        if peer:
            remote = control.secure(peer/'gateway.pem')
            services.model(root, site, admin, route, 'model-bind', remote)
            second = next(p for p in root.glob('*.binding.json') if p != binding)
            control.write(peer/'expected.sha256', sha256(sample.encode()).hexdigest().encode())
            shutil.copyfile(second, peer/'binding.json')
            print('peer ready', flush=True)
            for _ in range(180):
                if (peer/'finished').is_file():
                    break
                time.sleep(1)
            else:
                raise ValueError('peer timeout')
            services.model(root, site, admin, route, 'model-unbind', remote)
        services.model(root, site, admin, route, 'model-unbind', public)
        verify(client/'binding.json', False)
        print('revoked gateway denied OK')
        verify_service(root, site, admin, client, other, public)
    finally:
        services.compose(root, site, IMAGES, ['down', '--volumes'], project)


if __name__ == '__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory(dir=Path.cwd()) as private:
        run(Path(private))
