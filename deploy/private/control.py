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

from bundle import FORMAT, IMAGES, require, verify_image

ROOT = Path(__file__).resolve().parents[2]
NODE = ROOT / 'node/bin/node'
ADMIN = Path('/etc/harniqo-private')
UNITS = Path('/etc/systemd/system')
RUNNER = 'harniqo-private-runner.service'
API = 'harniqo-private-api.service'
HTTP = 'harniqo-private-discovery.service'


def validate(site, identity):
    fields = {'host', 'bind', 'httpPort', 'httpsPort', 'runnerPort', 'databasePort', 'identity', 'budget'}
    require(isinstance(site, dict) and set(site) == fields, 'unexpected site fields')
    host = site['host']
    require(isinstance(host, str) and len(host) <= 253 and all(
        re.fullmatch('[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?', label) for label in host.split('.')), 'invalid host')
    bind = ipaddress.IPv4Address(site['bind'])
    require(str(bind) == site['bind'] and not (bind.is_unspecified or bind.is_multicast or bind.is_reserved),
            'bind one IPv4 interface explicitly')
    ident = site['identity']
    require(identity in ('standalone', 'external') and ident['mode'] == identity, 'wrong release identity mode')
    ports = [site[k] for k in ('httpsPort', 'runnerPort', 'databasePort')]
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


def secure(path):
    info = path.lstat()
    require(path.resolve() == path and stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
            and not info.st_mode & 0o077 and info.st_nlink == 1 and 0 < info.st_size <= 65536,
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
        realm['users'] = [dict(id=subject, username=idp['username'], enabled=True,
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


def unit_files(site):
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
                 'WorkingDirectory=' + str(ROOT), f'ExecStart={NODE} {ROOT}/apps/control-plane/{program}.ts']
        if name == API:
            lines.append('StateDirectory=harniqo-private-api')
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
                  dict(HARNIQO_HARBOR_PYTHON=ROOT / 'harbor/bin/python',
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
    inputs = ['site.json', 'assets.json', 'api.pem', 'api.key', 'trust.pem', 'runner.pem', 'runner.key',
              'runner-issuer.pem', 'runner-issuer.key', 'broker.key']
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


def compose(site, refs, action):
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
        execute('docker', 'compose', '--env-file', '/dev/null', '-p', 'harniqo-private-' + label,
                '-f', ROOT / 'deploy' / folder / 'compose.yaml', *action, env=env)


def operate(action, release):
    require(ADMIN.resolve() == ADMIN and ADMIN.stat().st_uid == 0 and not ADMIN.stat().st_mode & 0o077,
            'insecure deployment directory')
    site = json.loads(secure(ADMIN / 'site.json'))
    validate(site, release['identity'])
    require(json.loads(secure(ADMIN / 'deployment.json')) == dict(revision=release['revision'], root=str(ROOT), site=site),
            'wrong release for this site')
    units = unit_files(site)
    for name, content in units.items():
        target = UNITS / name
        require(not target.is_symlink() and (not target.exists() or (target.is_file() and target.stat().st_uid == 0 and
                not target.stat().st_mode & 0o022 and target.read_bytes() == content)), 'conflicting unit')
    if action == 'down':
        for name in units:
            if (UNITS / name).exists():
                execute('systemctl', 'disable', '--now', name)
                (UNITS / name).unlink()
        execute('systemctl', 'daemon-reload')
        compose(site, IMAGES, ['down'])
        return
    for name in ('assets.json', 'api.key', 'runner.key', 'runner-issuer.key', 'broker.key', 'admin.password',
                 'discovery.json', 'workbench.json', 'seed.json', 'trust.pem'):
        secure(ADMIN / name)
    if release['identity'] == 'standalone':
        secure(ADMIN / 'identity.key')
    probe(ADMIN, 'local')
    refs = references(release)
    compose(site, refs, ['config', '-q'])
    if action == 'check':
        return
    if action == 'diagnose':
        compose(site, refs, ['ps'])
        execute('systemctl', 'is-active', *units)
        probe(ADMIN, 'live')
        return
    compose(site, refs, ['up', '-d', '--pull', 'never', '--no-build', '--wait', '--wait-timeout', '240'])
    probe(ADMIN, 'dependencies')
    bootstrap = [NODE, ROOT / 'deploy/workbench/bootstrap.mjs', ADMIN]
    execute(*bootstrap, ADMIN / 'seed.json')
    receipt = ADMIN / 'initial-grant.json'
    if not receipt.exists():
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
    parser.add_argument('action', choices=['init', 'check', 'up', 'down', 'diagnose'])
    parser.add_argument('--input', type=Path)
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
            operate(args.action, release)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as e:
        sys.exit(str(e) if isinstance(e, ValueError) else 'Deployment step failed: ' + type(e).__name__)
