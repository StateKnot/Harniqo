"""Explicit integration check on an isolated Linux Docker host with the pinned images."""
import json
import os
from pathlib import Path
import secrets
import tempfile
from uuid import uuid4

from bundle import IMAGES, require
import control
import services


def run(root, parent):
    site = json.loads(Path(__file__).with_name('site.example.json').read_text())
    control.validate(site, 'standalone')
    control.write(root/'site.json', site)
    control.write(root/'profile.json', dict(organizationId=str(uuid4()), projectId=str(uuid4())))
    services.prepare(root, site, control.write)
    control.write(root/'trust.pem', (root/'bao.pem').read_bytes())
    project = 'harniqo-m701-'+secrets.token_hex(8)
    custody = parent/'offline'

    def compose(*args):
        services.compose(root, site, IMAGES, args, project)

    def unlock():
        for i in range(1, 4):
            share = control.secure(custody/f'share-{i}').decode().strip()
            status = services.request(root, site, 'sys/unseal', body={'key': share}, method='PUT')
            require(status['sealed'] == (i < 3), 'unexpected seal state')

    try:
        compose('up', '-d', '--pull', 'never', '--no-build', '--wait', '--wait-timeout', '100')
        services.initialize(root, site, custody)
        unlock()
        admin = control.secure(custody/'admin').decode().strip()
        services.provision(root, site, admin)
        api = json.loads(control.secure(root/'openbao.json'))['token']
        gateway = json.loads(control.secure(root/'gateway-openbao.json'))['token']
        require(api != gateway, 'shared token')
        path = services.scope(root)+'/'.join(str(uuid4()) for _ in range(4))
        value = secrets.token_hex()
        services.request(root, site, path, api, dict(options=dict(cas=0), data=dict(value=value)))
        for token, target in [(api, 'secret/data/harniqo/mcp/other/probe'), (gateway, path+'2')]:
            try:
                services.request(root, site, target, token, dict(options=dict(cas=0), data=dict(value=value)))
            except ValueError as error:
                require(str(error).endswith('403'), 'unexpected denial')
            else:
                raise ValueError('unexpected permission')
        print('KV access boundaries OK', flush=True)
        control.probe(root, 'objects')
        compose('down')
        compose('up', '-d', '--pull', 'never', '--no-build', '--wait', '--wait-timeout', '100')
        require(services.ready(root, site)['sealed'], 'expected sealed restart')
        unlock()
        require(services.request(root, site, path, gateway)['data']['data']['value'] == value, 'lost value')
        services.request(root, site, path, gateway, dict(options=dict(cas=1), data=dict(revoked=True)))
        services.provision(root, site, admin)
        require(json.loads(control.secure(root/'openbao.json'))['token'] != api, 'rotation failed')
        control.probe(root, 'objects')
        print('restart, unseal, KV update and rotation OK')
    finally:
        compose('down', '--volumes')


if __name__ == '__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory(dir=Path.cwd()) as directory:
        parent = Path(directory)
        (parent/'admin').mkdir()
        run(parent/'admin', parent)
