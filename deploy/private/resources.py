#!/usr/bin/env python3
"""Transfer sealed VM bases separately from the Runner runtime. Never copy live slots."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from deploy.private.bundle import require
from scripts.deploy import workspace_vm_base as base

FORMAT = 'harniqo.private.bases.v1'
WORKSPACE = Path('vm/base/harniqo/noble/amd64')
GRADING = Path('vm/base/ubuntu/noble/amd64')
BROWSER = Path('vm/base/browser/ubuntu/noble/amd64')


def inventory(pins):
    require(isinstance(pins, dict) and pins and pins.keys() <= {'workspace','manifest','grading','browser'}
            and ('workspace' in pins) == ('manifest' in pins)
            and ('browser' not in pins or 'grading' in pins), 'invalid base selection')
    files = {}
    if 'workspace' in pins:
        name = base.sha(pins['workspace'])
        files[WORKSPACE/(name+'.raw')] = (base.broker.WORKSPACE_DISK_BYTES, name)
        files[WORKSPACE/(name+'.provenance.json')] = (65536, base.sha(pins['manifest']))
    if 'grading' in pins:
        name = base.sha(pins['grading'])
        require(name == base.NOBLE_SHA, 'unexpected grading base')
        files[GRADING/(name+'.qcow2')] = (8*base.GIB, name)
        files[GRADING/(name+'.SHA256SUMS')] = (2*1024**2, None)
        files[GRADING/(name+'.SHA256SUMS.gpg')] = (1024**2, None)
    if 'browser' in pins:
        name = base.sha(pins['browser'])
        files[BROWSER/(name+'.qcow2')] = (8*base.GIB, name)
        files[BROWSER/(name+'.sources')] = (1024, None)
    return files


def check_bases(images, pins):
    records = []
    if 'workspace' in pins:
        name = pins['workspace']
        record = json.loads((images/WORKSPACE/(name+'.provenance.json')).read_bytes())
        base.resolve(images, name, pins['manifest'], record['image_id'], record['adapter_sha256'])
        require(record['inputs']['ubuntu_sha256'] == base.NOBLE_SHA and
                record['inputs']['installer_sha256'] == base.digest(ROOT/'deploy/runner/workspace-base-guest.sh')
                and all(base.digest(ROOT/f) == h for f, h in record['release']['files'].items()),
                'guest runtime does not match installed release')
        records.append(dict(component='harniqo-workspace', sha256=name, manifest_sha256=pins['manifest'],
                            image_id=record['image_id'], adapter_sha256=record['adapter_sha256'],
                            relative_path=record['relative_path']))
    if 'grading' in pins:
        name = pins['grading']
        base.verify_ubuntu(images/GRADING, name, name)
        records.append(dict(component='ubuntu', sha256=name, signer=base.SIGNER,
                            relative_path=str(GRADING/(name+'.qcow2'))))
    if 'browser' in pins:
        name = pins['browser']
        receipt = (images/BROWSER/(name+'.sources')).read_bytes()
        match = re.fullmatch(rb'base=([0-9a-f]{64})\noverlay=([0-9a-f]{64})\nimage=([0-9a-f]{64})\n', receipt)
        require(match and match[1].decode() == pins['grading'] and match[3].decode() == name,
                'invalid browser provenance')
        base.check_disk(images/BROWSER, name)
        records.append(dict(component='browser', sha256=name, overlay_sha256=match[2].decode(),
                            base_sha256=pins['grading'], relative_path=str(BROWSER/(name+'.qcow2'))))
    return [dict(record, kind='vm_base', platform='linux/amd64', qualification_passed=False) for record in records]


def transfer(source, destination, pins, expected=None):
    # Only caller-approved digest names select paths. Inspect the exact copies
    # we will publish, never the source after the copy.
    selected = inventory(pins)
    base.broker._no_links(source)
    if expected is None:
        base.owned_parent(destination.parent)
    else:
        base.broker._directory(destination.parent)
    require(not os.path.lexists(destination) and destination.name not in ('', '.', '..'),
            'destination already exists or is unsafe')
    if expected is not None:
        require(set(expected) == set(map(str, selected)), 'partial resource manifest')
        allowed = set(selected) | {Path('resources.json')}
        parents = {p for f in allowed for p in f.parents}
        for path in source.rglob('*'):
            entry = path.relative_to(source)
            require(not path.is_symlink() and
                    (entry in allowed if path.is_file() else entry in parents and path.is_dir()),
                    'unexpected resource path')
    required = sum((source/path).lstat().st_size for path in selected)
    require(shutil.disk_usage(destination.parent).free > 50*base.GIB+required, 'insufficient disk headroom')
    with tempfile.TemporaryDirectory(dir=destination.parent) as tmp:
        stage = Path(tmp)/'images'
        files = {}
        for path, (maximum, pin) in selected.items():
            target = stage/path
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            h = hashlib.sha256()
            with base.source(source/path, maximum, signed_ubuntu_input=path.parent==GRADING) as (stream, size):
                with target.open('xb') as output:
                    while chunk := stream.read(1024**2):
                        require(output.tell()+len(chunk) <= size, 'base changed while copying')
                        h.update(chunk)
                        output.write(chunk)
                    require(output.tell() == size, 'short image')
                    output.flush()
                    os.fsync(output.fileno())
            target.chmod(0o400)
            checksum = h.hexdigest()
            require(pin is None or checksum == pin, 'wrong disk or provenance digest')
            if expected is not None:
                require(checksum == expected[str(path)], 'resource checksum mismatch')
            files[str(path)] = checksum
        records = check_bases(stage, pins)
        receipt = dict(format=FORMAT, pins=pins, files=files)
        if expected is None:
            output = stage/'resources.json'
        else:
            require(destination.name == 'images', 'installation requires a new images directory')
            output = stage/'manifest.local.json'
            receipt = dict(schema_version=1, images=records)
        output.write_text(json.dumps(receipt, indent=2, sort_keys=True)+'\n')
        checksum = base.digest(output)
        require(not os.path.lexists(destination), 'destination conflict')
        stage.rename(destination)
    return checksum


def install(folder, digest, images):
    with base.source(folder/'resources.json', 16384) as (source, size):
        data = source.read(size+1)
        require(len(data) == size and hashlib.sha256(data).hexdigest() == base.sha(digest), 'wrong resource manifest')
    receipt = json.loads(data)
    require(set(receipt) == {'format','pins','files'} and receipt['format'] == FORMAT
            and isinstance(receipt['files'],dict), 'invalid resource manifest')
    return transfer(folder, images, receipt['pins'], receipt['files'])


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='action', required=True)
    export = commands.add_parser('export')
    export.add_argument('--workspace')
    export.add_argument('--manifest')
    export.add_argument('--grading', action='store_true')
    export.add_argument('--browser')
    restore = commands.add_parser('install')
    restore.add_argument('--sha256', required=True)
    for cmd in [export, restore]:
        cmd.add_argument('--images-root', type=Path, required=True)
        cmd.add_argument('--folder', type=Path, required=True)
    args = parser.parse_args()
    require(sys.platform == 'linux' and os.geteuid() != 0 and os.getuid() == os.geteuid(),
            'run as the dedicated Linux image owner')
    require(args.images_root.name == 'images' and args.images_root.is_absolute()
            and args.folder.is_absolute(), 'absolute paths required')
    if args.action == 'export':
        require(args.folder.parent == args.images_root/'private', 'export to images/private')
        pins = {k:v for k,v in dict(workspace=args.workspace, manifest=args.manifest,
                grading=base.NOBLE_SHA if args.grading else None, browser=args.browser).items() if v is not None}
        checksum = transfer(args.images_root, args.folder, pins)
        print('resources.json SHA-256', checksum)
    else:
        print('manifest.local.json SHA-256', install(args.folder, args.sha256, args.images_root))


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, base.broker.BrokerError, subprocess.SubprocessError) as exc:
        sys.exit(str(exc) if isinstance(exc, ValueError) else 'VM base transfer failed: '+type(exc).__name__)
