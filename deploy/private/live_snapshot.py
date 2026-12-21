"""Linux private-site snapshots. Only immutable copies cross the database barrier."""
from contextlib import contextmanager, ExitStack
import json
import os
from pathlib import Path
import subprocess
import tempfile
from time import monotonic, sleep

import backup_job
import database_backup as pg
from vault import read
from bundle import digest, require, run

NAMES = dict(database='harniqo-private-database_workbench-data',
             identity='harniqo-private-identity_identity-data',
             seaweed='harniqo-private-data_seaweed')


def volumes(servers, overrides, images):
    objects = run('docker','ps','-q','--no-trunc','--filter','label=com.docker.compose.project=harniqo-private-data',
                  '--filter','label=com.docker.compose.service=seaweed').splitlines()
    require(len(objects)==1, 'expected one live SeaweedFS service')
    result = {}
    for key, container in dict(servers,seaweed=objects[0]).items():
        name = overrides[key] if overrides else NAMES[key]
        target = '/data' if key=='seaweed' else pg.DATA
        volumes = json.loads(run('docker','inspect','-f','{{json .Mounts}}',container))
        mounts = [m for m in volumes if m['Destination']==target or m['Destination'].startswith(target+'/')]
        require(len(mounts)==1 and mounts[0]['Destination']==target and mounts[0]['Type']=='volume'
                and mounts[0]['Name']==name and mounts[0]['RW'], 'unexpected or nested storage mount')
        m = mounts[0]
        path = Path(m['Source'])
        details = json.loads(run('docker','volume','inspect',name))[0]
        options = details.get('Options')
        if options:
            device = Path(options['device'])
            require(options==dict(type='none',o='bind',device=str(device)) and device.is_absolute()
                    and device.resolve(strict=True)==device and device.samefile(path),'unexpected volume bind')
        require(details['Driver']=='local' and details['Mountpoint']==str(path)
                and path.is_absolute() and path.resolve(strict=True)==path and path.is_dir()
                and path.name=='_data' and path.parent.name==name, 'local physical Docker volume required')
        state = run('docker','inspect','-f','{{.Image}} {{.State.Status}} {{.State.StartedAt}}',container).split()
        image = images['seaweed' if key=='seaweed' else 'postgres']
        require(state[:2]==[run('docker','image','inspect','-f','{{.Id}}',image),'running']
                and run('docker','ps','-q','--no-trunc','--filter','volume='+name)==container,
                'volume writer changed or unexpected image')
        require(path.stat().st_ino==256 and not run('btrfs','subvolume','list','-o',path),
                'volume must be a dedicated Btrfs subvolume without children')
        # Nested mounts (including a separate WAL device) would be silently omitted.
        targets = run('findmnt','-rn','-o','TARGET').splitlines()
        require(not any(item.startswith(str(path)+'/') for item in targets)
                and not any(ch.isspace() or ch=='\\' for ch in str(path)), 'nested storage mount')
        root_id = run('btrfs','inspect-internal','rootid',path)
        require(root_id.isdigit() and all(other[3]!=root_id for other in result.values()), 'duplicate volume root')
        result[key] = (path, container, state[2], root_id)
    return result


@contextmanager
def snapshots(scratch):
    """Keep raw snapshots out of the publication share. No recursive file deletion."""
    pg.private(scratch)
    parent = Path(tempfile.mkdtemp(dir=scratch))
    try:
        with ExitStack() as cleanup:
            def take(inventory):
                result = {}
                for name, (source, _, _, source_id) in inventory.items():
                    target = parent/name
                    require(name in NAMES and not os.path.lexists(target) and source not in parent.parents
                            and run('btrfs','inspect-internal','rootid',source)==source_id,'wrong volume')
                    run('btrfs','subvolume','snapshot','-r',source,target)
                    cleanup.callback(run,'btrfs','subvolume','delete',target)
                    require(run('btrfs','property','get','-ts',target,'ro')=='ro=true','mutable storage copy')
                    require(',' not in str(target), 'invalid storage path')
                    result[name] = 'type=bind,src='+str(target)+',dst=/source,readonly'
                return result
            yield take
    finally:
        parent.rmdir()


# Copy the read-only crash image into the container's anonymous PGDATA volume.
# Never run initdb, restore commands, replication, or startup hooks from the site.
REPLAY = r'''
set -eu
test "$(cat /source/PG_VERSION)" = 17
test ! -e /source/standby.signal && test ! -e /source/recovery.signal || exit 1
test -z "$(find /source -type l -print -quit)"
test -z "$(ls -A /source/pg_tblspc)"
test -z "$(ls -A "$PGDATA")"
chown postgres:postgres "$PGDATA"
chmod 700 "$PGDATA"
exec gosu postgres sh -ec '
  cp -a /source/. "$PGDATA/"
  rm -f "$PGDATA/postmaster.pid"
  exec postgres -D "$PGDATA" -c listen_addresses=127.0.0.1 -c archive_mode=off \
    -c shared_preload_libraries= -c log_statement=none -c autovacuum=off
'
'''


def system_id(container, key):
    user, database = pg.CLUSTERS[key]
    value = run('docker','exec','-u','postgres',container,'psql','-XqAtw','-U',user,'-d',database,
                '-c','SELECT system_identifier FROM pg_control_system() WHERE NOT pg_is_in_recovery()')
    require(value.isdecimal(), 'expected primary database')
    return value


@contextmanager
def replay(image, mount, key, system):
    require(mount.endswith(',dst=/source,readonly'), 'read-only storage copy required')
    container = run('docker','run','-d','--network','none','--pull=never','--security-opt=no-new-privileges',
                    '--mount',mount,'--entrypoint','sh',image,'-ec',REPLAY)
    try:
        deadline = monotonic()+300
        user, database = pg.CLUSTERS[key]
        while subprocess.run(['docker','exec',container,'pg_isready','-h','127.0.0.1','-U',user,'-d',database],
                             stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode:
            require(monotonic()<deadline and run('docker','inspect','-f','{{.State.Status}}',container)=='running',
                    'isolated PostgreSQL recovery failed')
            sleep(.25)
        require(system_id(container,key)==system, 'wrong recovered cluster')
        yield container
    finally:
        run('docker','stop','-t','30',container)
        run('docker','rm','-v',container)


def independent(spool, ledger):
    return ledger.stat().st_dev!=spool.stat().st_dev and os.statvfs(ledger).f_flag & os.ST_RDONLY


def retire(spool, platform, epoch, policy):
    """Opt-in cache rotation. Leave independent backups and maintenance snapshots alone."""
    minutes = policy['minutes']
    ledger = Path(policy['ledger'])
    require(set(policy)=={'minutes','ledger'} and type(minutes) is int and minutes>=30,
            'invalid handoff retention policy')
    pg.private(spool)
    pg.private(ledger)
    require(independent(spool,ledger),'independent read-only receipt ledger required')
    if not os.path.lexists(ledger/'current.json') or not os.path.lexists(spool/'ready.json'):
        return
    head = read(ledger/'current.json')
    if head['epoch']!=epoch:
        return
    receipt, published = backup_job.latest(ledger,platform,epoch)
    verified = spool/backup_job.identifier(receipt['point'])
    with backup_job.exclusive(spool):
        latest = read(spool/'ready.json')
        if latest['epoch']!=epoch or not verified.exists():
            return
        require(backup_job.validate(latest,platform,epoch)>=published, 'handoff head behind ledger')
        pg.private(verified)
        require(digest(verified/'point.json')==receipt['manifest'] and
                digest(verified/'postgres/clusters.json')==receipt['database'],'local receipt mismatch')
        # Use the independently confirmed timestamp, not the machine clock.
        for folder in spool.iterdir():
            if folder.name in (latest['point'],verified.name) or not (folder/'config/online-handoff.json').is_file():
                continue
            pg.private(folder)
            if read(folder/'config/online-handoff.json')!=dict(point=folder.name,disposable=True):
                continue
            info = read(folder/'point.json')
            record = read(folder/'config/snapshot.json')
            if (record.get('mode')!='online' or record.get('point')!=folder.name or
                    info['platformEpoch']!=epoch or read(folder/'config/workbench.json')['platform']['platform_id']!=platform):
                continue
            require(backup_job.identifier(info['id'])==folder.name, 'wrong handoff folder')
            if (published-backup_job.instant(info['started'])).total_seconds() >= minutes*60:
                require(run('btrfs','property','get','-ts',folder,'ro')=='ro=true','mutable handoff')
                run('btrfs','subvolume','delete',folder)
