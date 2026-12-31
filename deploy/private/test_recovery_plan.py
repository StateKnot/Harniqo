"""Run inventory SQL against an isolated private control database after all real migrations."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from uuid import uuid4

from bundle import require, run
from control import ROOT, settings
from recovery_plan import begin, compare


def exercise(root, image, capture=None, *, coordinated=None):
    config = root/'config'
    run(sys.executable, '-I', ROOT/'deploy/workbench/prepare.py', '--directory', config,
        '--database-image', image, '--database-port', '10096')
    site = json.loads(Path(__file__).with_name('site.example.json').read_bytes())
    if coordinated:
        site['identity'] = json.loads(Path(__file__).with_name('external.example.json').read_bytes())
        (config/'site.json').write_text(json.dumps(site))
    settings(config, site, dict(revision='a'*40))
    server = run('docker', 'run', '-d', '--rm', '--pull=never', '--tmpfs', '/var/lib/postgresql/data:rw,size=256m',
                 '-p','127.0.0.1:10096:5432','-e','POSTGRES_PASSWORD','-e','POSTGRES_USER=harniqo_admin',
                 '-e','POSTGRES_DB=harniqo',image,env={**os.environ,'POSTGRES_PASSWORD':(config/'admin.password').read_text().strip()})
    try:
        for _ in range(50):
            if not subprocess.run(['docker','exec',server,'pg_isready','-h','127.0.0.1','-U','harniqo_admin'],
                                  stdout=subprocess.DEVNULL).returncode:
                break
            time.sleep(.2)
        if capture:
            seed = json.loads((config/'seed.json').read_text())
            seed['profile'] = json.loads((config/'profile.json').read_text())
            (config/'seed.json').write_text(json.dumps(seed))
        applied = json.loads(run('node', ROOT/'deploy/workbench/bootstrap.mjs',config,config/'seed.json'))
        if coordinated:
            return coordinated(server)
        point = begin(root, server, str(uuid4()))
        require(point['workspaces'] == [], 'unexpected initial placement')
        compare(root, server)
        if capture:
            return capture(server)
        (config/'workspace-bindings.json').write_text(json.dumps({str(uuid4()):{}}))
        try:
            compare(root, server)
        except ValueError as exc:
            require('scope changed' in str(exc), 'wrong denial')
        else:
            raise AssertionError('accepted changed scope')
        print('Private database after', len(applied['migrations']), 'migrations, initial empty scope and drift rejection OK')
    finally:
        run('docker', 'stop', '-t', '5', server)


if __name__ == '__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as tmp:
        exercise(Path(tmp).resolve(), sys.argv[1])
