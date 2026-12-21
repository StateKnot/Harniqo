"""Capture private PostgreSQL clusters and reconstruct offline volumes, never start a site."""
import argparse
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
from uuid import uuid4

from bundle import CONFIGS, IMAGES, digest, require, run, verify_image

FORMAT = 'harniqo.postgres17.v1'
CLUSTERS = {'database': ('harniqo_admin', 'harniqo'), 'identity': ('keycloak', 'keycloak')}
DATA = '/var/lib/postgresql/data'
# Use the server namespace's loopback replication socket. Nothing is written to the serving container.
CAPTURE = r'''
set -eu
pg_basebackup -h 127.0.0.1 -U "$1" -w -D "$PGDATA" -Fp -X stream \
    --checkpoint=fast --manifest-checksums=SHA256
test "$(cat "$PGDATA/PG_VERSION")" = 17
test -z "$(ls -A "$PGDATA/pg_tblspc")"
test "$(LC_ALL=C pg_controldata "$PGDATA" | awk '/Database system identifier:/ {print $NF}')" = "$2"
pg_verifybackup -qe "$PGDATA"
exec tar -C "$PGDATA" -cf - .
'''
UNPACK = r'''
set -eu
test -z "$(ls -A "$PGDATA")"
tar --no-same-owner -C "$PGDATA" -xf -
test "$(cat "$PGDATA/PG_VERSION")" = 17
test ! -e "$PGDATA/standby.signal"
test ! -e "$PGDATA/recovery.signal"
test -z "$(ls -A "$PGDATA/pg_tblspc")"
test "$(LC_ALL=C pg_controldata "$PGDATA" | awk '/Database system identifier:/ {print $NF}')" = "$2"
pg_verifybackup -qe "$PGDATA"
'''


def sources(identity):
    require(identity in ('standalone', 'external'), 'unknown identity mode')
    found = {}
    for name in CLUSTERS if identity == 'standalone' else ['database']:
        ids = run('docker', 'ps', '--no-trunc', '--quiet',
                  '--filter', 'label=com.docker.compose.project=harniqo-private-' + name,
                  '--filter', 'label=com.docker.compose.service=database').splitlines()
        require(len(ids) == 1, 'expected one running ' + name + ' database')
        found[name] = ids[0]
    return found


def private(path):
    require(path.is_absolute() and path.resolve(strict=True) == path and path.is_dir()
            and path.stat().st_uid == os.geteuid() and not path.stat().st_mode & 0o077,
            'use an existing private physical directory')


def helper(image, network, *mount):
    # The official image declares a fresh anonymous PGDATA volume unless restore supplied one.
    return ['docker', 'run', '--rm', '-i', '--pull=never', '--network', network,
            '--security-opt=no-new-privileges', *mount, '--entrypoint', 'sh', image, '-ec',
            'chown postgres:postgres "$PGDATA"; chmod 700 "$PGDATA"; exec gosu postgres sh -ec "$1" sh "$2" "$3"', 'sh']


def capture(target, containers, image):
    private(target.parent)
    require(not target.exists() and not target.is_symlink(), 'new destination required')
    require(set(containers) in ({'database'}, set(CLUSTERS)), 'incomplete database selection')
    image_id = run('docker', 'image', 'inspect', '-f', '{{.Id}}', image)
    require(len(set(containers.values())) == len(containers), 'duplicate cluster')
    meta = dict(format=FORMAT, started=datetime.now(timezone.utc).isoformat(), clusters={})
    with tempfile.TemporaryDirectory(dir=target.parent) as temp:
        stage = Path(temp)
        for name, container in containers.items():
            require(re.fullmatch('[a-f0-9]{64}', container) and
                    run('docker', 'inspect', '-f', '{{.Image}}', container) == image_id,
                    'unexpected database image')
            user, database = CLUSTERS[name]
            system = run('docker', 'exec', '-u', 'postgres', container, 'psql', '-XAtw', '-U', user,
                         '-d', database, '-c', 'SELECT system_identifier FROM pg_control_system()')
            require(system.isdecimal(), 'invalid cluster identity')
            archive = stage / (name + '.tar')
            with archive.open('xb') as output:
                os.fchmod(output.fileno(), 0o600)
                subprocess.run([*helper(image_id, 'container:' + container), CAPTURE, user, system],
                               stdin=subprocess.DEVNULL, stdout=output, check=True)
                output.flush()
                os.fsync(output.fileno())
            meta['clusters'][name] = dict(system=system, sha256=digest(archive), size=archive.stat().st_size)
        manifest = stage / 'clusters.json'
        manifest.write_text(json.dumps(meta, indent=2) + '\n')
        stage.rename(target)
    return digest(target/'clusters.json')


def audit(source, expected, identity):
    private(source)
    manifest = source/'clusters.json'
    require(manifest.is_file() and not manifest.is_symlink() and digest(manifest) == expected,
            'database manifest mismatch')
    meta = json.loads(manifest.read_bytes())
    require(identity in ('standalone', 'external') and meta['format'] == FORMAT and
            set(meta['clusters']) == (set(CLUSTERS) if identity == 'standalone' else {'database'}),
            'incomplete database set')
    for name, entry in meta['clusters'].items():
        archive = source/(name + '.tar')
        require(archive.is_file() and not archive.is_symlink() and archive.stat().st_size == entry['size']
                and digest(archive) == entry['sha256'], 'database archive mismatch')
    return meta


def restore(source, expected, identity, image):
    meta = audit(source, expected, identity)
    volumes = {}
    try:
        for name in meta['clusters']:
            volume = run('docker', 'volume', 'create', '--label', 'harniqo.recovery=' + str(uuid4()),
                         '--label', 'harniqo.cluster=' + name, '--label', 'harniqo.manifest=' + expected)
            require(re.fullmatch('[a-f0-9]{64}', volume), 'unexpected new volume identity')
            volumes[name] = volume
            with (source/(name + '.tar')).open('rb') as stream:
                subprocess.run([*helper(image, 'none', '-v', volume + ':' + DATA), UNPACK, '', meta['clusters'][name]['system']],
                               stdin=stream, check=True)
    except BaseException:
        for volume in volumes.values():
            subprocess.run(['docker', 'volume', 'rm', volume], stdout=subprocess.DEVNULL)
        raise
    return volumes


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['capture', 'restore'])
    parser.add_argument('directory', type=Path)
    parser.add_argument('--manifest-sha256')
    parser.add_argument('--identity', required=True, choices=['standalone', 'external'])
    args = parser.parse_args()
    os.umask(0o077)
    ref = verify_image(dict(source=IMAGES['postgres'], config=CONFIGS['postgres']))
    if args.action == 'capture':
        print(capture(args.directory, sources(args.identity), ref))
    else:
        print(json.dumps(restore(args.directory, args.manifest_sha256, args.identity, ref)))
