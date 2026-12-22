#!/usr/bin/env python3
"""Exercise the real OpenCode binary and adapter offline, with a scripted model."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import runpy
import shutil
import subprocess
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[2]
# Reuse the offline amd64 Debian filesystem. No database or image entrypoint runs.
BASE = 'sha256:d13db94ae661d517c5ed57c509a578d5ea64aae639871ba25294f4f42d83de28'


def prepare(out, package, node):
    bundle = runpy.run_path(str(ROOT / 'deploy/private/bundle.py'))
    oc = runpy.run_path(str(ROOT / 'scripts/qualification/prepare_opencode.py'))
    spec = oc['OPENCODE_NPM']
    if package.stat().st_size > spec['maximum']:
        raise ValueError('OpenCode archive exceeds pin')
    with package.open('rb') as source:
        digest = hashlib.file_digest(source, 'sha512').digest()
    if 'sha512-' + base64.b64encode(digest).decode() != spec['integrity']:
        raise ValueError('Unexpected OpenCode npm archive')
    (out / 'upstream').mkdir()
    oc['extract_selected'](package, out, 'opencode-npm')
    if oc['sha'](node) != bundle['NODE_SHA']:
        raise ValueError('Unexpected Node archive')
    with tarfile.open(node, 'r:xz') as archive:
        member = archive.getmember(bundle['NODE'] + '/bin/node')
        if not member.isfile() or not 0 < member.size <= 160 * 1024**2:
            raise ValueError('Expected regular Node binary')
        with archive.extractfile(member) as source, (out / 'node').open('xb') as target:
            shutil.copyfileobj(source, target)
    (out / 'node').chmod(0o555)
    entry = runpy.run_path(str(ROOT / 'deploy/qualification/opencode/entrypoint.py'))
    config = entry['configuration'](dict(model='local-qualification', context=32768, output=1024,
                                         base_url='https://127.0.0.1:10077/v1'))
    (out / 'native.json').write_text(json.dumps(config))
    (out / 'native.json').chmod(0o444)
    (out / 'config').mkdir()
    ignore = out / 'config/.gitignore'
    ignore.write_text('node_modules\npackage.json\npackage-lock.json\nbun.lock\n.gitignore\n')
    ignore.chmod(0o444)
    (out / 'config').chmod(0o755)


def run(out, image):
    script = 'scripts/qualification/opencode-native.mjs'
    cmd = ['docker', 'run', '--rm', '--platform=linux/amd64', '--network=none', '--pull=never',
           '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--memory=2g',
           '--pids-limit=256', '--user=10001:10001', '--entrypoint=/usr/local/bin/node']
    for path in ('/tmp', '/data'):
        cmd.extend(['--tmpfs', path + ':rw,nosuid,nodev,uid=10001,gid=10001,size=256m'])
    mounts = {out / 'node': '/usr/local/bin/node', out / 'opencode': '/usr/local/bin/opencode',
              out / 'config': '/opt/harniqo/config/opencode', out / 'native.json': '/opt/native.json'}
    for path in (script, 'packages/adapters/hermes/adapter.ts', 'packages/adapters/opencode'):
        mounts[ROOT / path] = '/work/' + path
    for source, target in mounts.items():
        cmd.extend(['--mount', f'type=bind,src={source},dst={target},readonly'])
    subprocess.run([*cmd, image, '/work/' + script], check=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--package', required=True, type=Path)
    parser.add_argument('--node', required=True, type=Path)
    parser.add_argument('--image', choices=[name + '@' + BASE for name in ('postgres', 'harniqo-m102-postgres')],
                        default='harniqo-m102-postgres@' + BASE)
    args = parser.parse_args()
    cache = ROOT / '.state/qualification'
    cache.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=cache) as scratch:
        prepare(Path(scratch), args.package, args.node)
        run(Path(scratch), args.image)
