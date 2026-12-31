"""Disposable private data services. Never address the production Compose project."""
from contextlib import ExitStack
import json
import hashlib
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
from uuid import uuid4

import control
import services
from bundle import IMAGES, require, run
from data_recovery import object_archive, save_raft, save_objects, fresh, import_objects, import_raft


def object_check(root, action, data):
    subprocess.run(['node', '--input-type=module', '-e', '''
        import {S3Client,PutObjectCommand,GetObjectCommand} from '@aws-sdk/client-s3';
        import {readFileSync} from 'node:fs';
        import {strict as assert} from 'node:assert';
        const {endpoint,region,bucket,accessKeyId,secretAccessKey}=JSON.parse(readFileSync(process.argv[1]));
        const client=new S3Client({endpoint,region,credentials:{accessKeyId,secretAccessKey},forcePathStyle:true});
        const params={Bucket:bucket,Key:'harniqo/recovery/roundtrip'};
        const body=readFileSync(0);
        if(process.argv[2]==='write') await client.send(new PutObjectCommand({...params,Body:body}));
        const result=await client.send(new GetObjectCommand(params));
        assert.ok(body.equals(await result.Body.transformToByteArray()));
        client.destroy();
    ''', root/'assets.json', action], input=data, cwd=control.ROOT/'apps/control-plane', check=True, timeout=30)


def exercise(parent, selection, crash=False):
    os.umask(0o077)
    point = parent/'point'
    root = point/'config'
    root.mkdir(parents=True)
    site = {}
    if 'bao' in selection:
        site['openbao'] = dict(port=10094)
    if 'seaweed' in selection:
        site['objects'] = dict(port=10095, bucket='harniqo-private')
    profile = dict(organizationId=str(uuid4()), projectId=str(uuid4()))
    control.write(root/'profile.json', profile)
    control.write(root/'site.json', site)
    services.prepare(root, site, control.write)
    project = 'harniqo-m703-'+secrets.token_hex(8)
    custody = parent/'custody'
    payload = secrets.token_bytes(3072)
    value = secrets.token_hex(24)
    helper = IMAGES['postgres']

    def compose(*args, restored=None):
        services.compose(root, site, IMAGES, args, project, restored=restored,
                         subnets={'bao':'192.0.2.208/29', 'seaweed':'192.0.2.216/29'})

    def start(volumes=None):
        compose('up', '-d', '--pull', 'never', '--no-build', '--wait', '--wait-timeout', '100', restored=volumes)

    def unlock():
        for i in range(1, 4):
            key = control.secure(custody/f'share-{i}').decode().strip()
            status = services.request(root, site, 'sys/unseal', body={'key': key}, method='PUT')
            require(status['sealed'] == (i < 3), 'unexpected seal state')

    try:
        start()
        if 'bao' in selection:
            services.initialize(root, site, custody)
            unlock()
            admin = control.secure(custody/'admin').decode().strip()
            services.provision(root, site, admin)
            token = json.loads(control.secure(root/'openbao.json'))['token']
            key = services.scope(root)+'recovery'
            services.request(root, site, key, token, dict(options=dict(cas=0), data=dict(value=value)))
            save_raft(root, site, custody/'admin', point)
            print('captured OpenBao snapshot', flush=True)
        if 'seaweed' in selection:
            subprocess.run(['node', 'deploy/private/check.mjs', root, 'objects'], check=True, timeout=90)
            object_check(root, 'write', payload)
            print('synthetic source sha256',hashlib.sha256(payload).hexdigest(),flush=True)
            try:
                save_objects(point/'objects', helper, project)
            except ValueError as error:
                require('cleanly stop' in str(error), 'wrong rejection')
            else:
                raise ValueError('copied running object volume')
            if crash:
                # Only the random disposable Compose project created above.
                volume = project+'_seaweed'
                server = run('docker','ps','-q','--no-trunc','--filter','volume='+volume)
                require(run('docker','inspect','-f','{{index .Config.Labels "com.docker.compose.project"}}',server)
                        ==project,'wrong test service')
                run('docker','update','--restart=no',server)
                run('docker','kill','--signal=KILL',server)
                require(not run('docker','ps','-q','--filter','volume='+volume),'test writer still active')
                with object_archive(point/'objects',helper,['--mount','type=volume,src='+volume+',dst=/source,readonly']):
                    pass
                print('archived read-only SeaweedFS volume after abrupt exit',flush=True)
            else:
                compose('stop', '-t', '30', 'seaweed')
                save_objects(point/'objects', helper, project)
                print('rejected running volume and captured stopped SeaweedFS', flush=True)
    finally:
        compose('down', '--volumes')
    volumes = {}
    with ExitStack() as stack:
        if 'bao' in selection:
            volumes['bao'] = stack.enter_context(fresh(helper, '100:1000', 'bao', 'a'*64))
            import_raft(volumes['bao'], point, IMAGES['bao'], [custody/f'share-{n}' for n in range(1, 4)])
        if 'seaweed' in selection:
            volumes['seaweed'] = stack.enter_context(fresh(helper, '1000:1000', 'seaweed', 'a'*64))
            import_objects(volumes['seaweed'], point/'objects/seaweed.tar', helper)
        try:
            start(volumes)
            if 'bao' in volumes:
                require(services.ready(root, site)['sealed'], 'unexpected unsealed restart')
                unlock()
                require(services.request(root, site, key, token)['data']['data']['value'] == value, 'lost KV value')
                print('Raft restored on new volume, original quorum and protected KV value verified')
            if 'seaweed' in volumes:
                subprocess.run(['node','deploy/private/check.mjs',root,'restored-objects'],check=True,timeout=90)
                object_check(root, 'read', payload)
                print('restored payload matched original bytes',flush=True)
                compose('stop','seaweed',restored=volumes)
                save_objects(point/'next', helper, project, expected=volumes['seaweed'])
                print('SeaweedFS restored on new volume, bucket/key/bytes verified and next cold backup captured')
        finally:
            compose('down', restored=volumes)
    run('docker', 'volume', 'rm', *volumes.values())


if __name__ == '__main__':
    selected = set(sys.argv[1:] or ('bao', 'seaweed'))
    crash = '--crash' in selected
    selected.discard('--crash')
    require(selected and selected <= {'bao', 'seaweed'} and (not crash or 'seaweed' in selected), 'invalid test selection')
    with tempfile.TemporaryDirectory(dir=Path.cwd()) as tmp:
        exercise(Path(tmp).resolve(), selected, crash)
