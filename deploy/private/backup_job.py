"""Run on an independent backup host against read-only, coordinated site snapshots."""
import argparse
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from time import monotonic
from uuid import UUID, uuid4

from bundle import digest, require
from control import secure
from database_backup import private
from vault import REPOSITORY, TAG, Vault, read, require_startup_files

MAX_AGE = timedelta(minutes=15)


class StalePoint(ValueError):
    def __init__(self, seconds):
        super().__init__('recovery point expired')
        self.age = int(seconds)


def now():
    return datetime.now(timezone.utc)


def instant(text):
    value = datetime.fromisoformat(text)
    require(value.utcoffset() == timedelta(0), 'UTC timestamp required')
    return value


def identifier(value):
    require(str(UUID(value)) == value, 'invalid UUID')
    return value


@contextmanager
def exclusive(directory):
    private(directory)
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def save(path, data, *, replace=False):
    """Publish one fsynced record. Receipt history is create-only."""
    with tempfile.TemporaryDirectory(dir=path.parent) as folder:
        stage = Path(folder)/'record'
        with stage.open('x') as out:
            os.fchmod(out.fileno(), 0o600)
            json.dump(data,out,sort_keys=True)
            out.write('\n')
            out.flush()
            os.fsync(out.fileno())
        if replace:
            stage.replace(path)
        else:
            try:
                os.link(stage,path)
            except FileExistsError:
                require(read(path) == data, 'conflicting receipt')
        fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def announce(point):
    """Called by the snapshot producer after sealing <source>/<point UUID>."""
    private(point)
    info = read(point/'point.json')
    require(point.name == identifier(info['id']), 'point directory must be its UUID')
    require_startup_files(point)
    platform = read(point/'config/workbench.json')['platform']
    require(platform['platform_epoch'] == info['platformEpoch'], 'wrong epoch')
    marker = dict(platform=identifier(platform['platform_id']), epoch=identifier(info['platformEpoch']),
                  point=info['id'], started=info['started'], manifest=digest(point/'point.json'))
    require(instant(marker['started']) <= now(), 'future source')
    with exclusive(point.parent):
        current = point.parent/'ready.json'
        if os.path.lexists(current):
            previous = read(current)
            if previous == marker:
                return
            require(previous['platform'] == marker['platform'] and previous['point'] != marker['point']
                    and instant(previous['started']) < instant(marker['started']), 'source regression')
        save(current,marker,replace=True)


def validate(item, platform, epoch):
    identifier(item['point'])
    require(item['platform'] == platform and item['epoch'] == epoch and
            re.fullmatch('[a-f0-9]{64}',item['manifest']), 'foreign site or epoch')
    stamp = instant(item['started'])
    require(stamp <= now(), 'future recovery point')
    return stamp


def latest(ledger, platform, epoch):
    private(ledger)
    head = read(ledger/'current.json')
    stamp = validate(head,platform,epoch)
    require(head['format'] == TAG and re.fullmatch('[a-f0-9]{64}',head['snapshot']) and
            read(ledger/(head['point']+'.json')) == head, 'uncommitted receipt')
    return head, stamp


def publish(source, ledger, vault, epoch):
    """Only the ledger head designates a checked, eligible recovery point."""
    private(source)
    with exclusive(ledger):
        marker = read(source/'ready.json')
        stamp = validate(marker,vault.platform,epoch)
        point = marker['point']
        path = ledger/(point+'.json')
        if os.path.lexists(ledger/'current.json'):
            previous = read(ledger/'current.json')
            _, old = latest(ledger,vault.platform,identifier(previous['epoch']))
            require(stamp > old or (stamp == old and previous['point'] == point), 'older recovery point')
        pending = ledger/(point+'.pending')
        if os.path.lexists(path):
            receipt = read(path)
        elif os.path.lexists(pending):
            receipt = read(pending)
        else:
            root = source/point
            private(root)
            require(digest(root/'point.json') == marker['manifest'], 'source changed')
            require_startup_files(root)
            receipt = vault.publish(root)
            save(pending,receipt)
        require(set(marker) == {'platform','epoch','point','started','manifest'} and
                all(receipt[key] == value for key,value in marker.items()), 'wrong source receipt')
        vault.verify_receipt(receipt)
        save(path,receipt)
        save(ledger/'current.json',receipt,replace=True)
        pending.unlink(missing_ok=True)
        return receipt


def freshness(ledger, platform, epoch, clock=None):
    receipt, stamp = latest(ledger,platform,epoch)
    elapsed = (clock or now())-stamp
    if not timedelta(0) <= elapsed <= MAX_AGE:
        raise StalePoint(elapsed.total_seconds())
    return dict(point=receipt['point'], started=receipt['started'], ageSeconds=int(elapsed.total_seconds()))


def restore_check(ledger, scratch, vault, epoch, *, handoff=False):
    """Restore every file to a fresh location without interrupting the publisher."""
    private(scratch)
    with exclusive(scratch):
        declared = now()
        started = monotonic()
        result = dict(check=str(uuid4()), declared=declared.isoformat(), stage='receipt',
                      archiveVerified=False, businessVerified=False)
        try:
            pending = scratch/'pending-drill'
            if handoff:
                require(not os.path.lexists(pending), 'previous drill still pending')
            receipt, stamp = latest(ledger,vault.platform,epoch)
            result.update(snapshot=receipt['snapshot'], point=receipt['point'], started=receipt['started'],
                          ageSeconds=(declared-stamp).total_seconds(), withinWindow=timedelta(0)<=declared-stamp<=MAX_AGE)
            if handoff:
                # The timer simulates the fault at declaration, not at the end of restore.
                fault = declared.isoformat(timespec='milliseconds').replace('+00:00','Z')
                declaration = dict(receipt=receipt, declared=fault, fault=fault, experiment=str(uuid4()))
                record = ledger/(result['check']+'.drill.json')
                save(record,declaration)
                result['seal'] = digest(record)
            result['stage'] = 'remote'
            vault.verify_receipt(receipt)
            with tempfile.TemporaryDirectory(dir=scratch) as tmp:
                staging = Path(tmp)/'verified'
                staging.mkdir(mode=0o700)
                root = staging/'site'
                result['stage'] = 'restore'
                vault.recover(receipt,root)
                result['stage'] = 'inventory'
                require_startup_files(root)
                result.update(identity=receipt['identity'], workspaces=len(read(root/'point.json')['workspaces']),
                              clusters=sorted(read(root/'postgres/clusters.json')['clusters']))
                if handoff:
                    result['stage'] = 'handoff'
                    operator = staging/'operator'
                    operator.mkdir(mode=0o700)
                    save(operator/'declaration.json',declaration)
                    require(digest(operator/'declaration.json') == result['seal'], 'declaration mismatch')
                    save(staging/'receipt.json',receipt)
                    require(not os.path.lexists(pending), 'previous drill still pending')
                    staging.rename(pending)
            result.update(archiveVerified=True,stage='handoff' if handoff else 'archive')
            if not result['withinWindow']:
                raise StalePoint(result['ageSeconds'])
        finally:
            result.update(finished=now().isoformat(),elapsedSeconds=round(monotonic()-started,3))
            save(scratch/(result['check']+'.json'),result)
        return result


def config(path):
    spec = json.loads(secure(path))
    require(set(spec) == {'platform','epoch','source','ledger','repository','restic','passwordFile','scratch'}
            and re.fullmatch(REPOSITORY,spec['repository']), 'invalid backup configuration')
    for name in ('platform','epoch'):
        identifier(spec[name])
    for name in ('source','ledger','scratch','restic','passwordFile'):
        value = Path(spec[name])
        # Health checks must not touch a wedged or missing source mount.
        require(value.is_absolute() and '..' not in value.parts, 'absolute paths required')
        spec[name] = value
    paths = [spec[name] for name in ('source','ledger','scratch','restic','passwordFile')]+[path]
    require(len(set(paths)) == len(paths) and not any(a in b.parents for a in paths for b in paths),
            'overlapping backup paths')
    return spec


def run_job(action, spec):
    platform, epoch = spec['platform'], spec['epoch']
    ledger = spec['ledger']
    if action == 'health':
        return freshness(ledger,platform,epoch)
    for name in ('passwordFile','restic'):
        require(spec[name].resolve(strict=True) == spec[name], 'physical files required')
    if action in ('restore-check','restore-drill'):
        vault = Vault(spec['restic'],spec['repository'],spec['passwordFile'],platform)
        return restore_check(ledger,spec['scratch'],vault,epoch,handoff=action=='restore-drill')
    if action == 'publish':
        source = spec['source']
        require(source.stat().st_dev != ledger.stat().st_dev and
                os.statvfs(source).f_flag & os.ST_RDONLY, 'use read-only source and separate ledger')
        vault = Vault(spec['restic'],spec['repository'],spec['passwordFile'],platform)
        publish(source,ledger,vault,epoch)
    return freshness(ledger,platform,epoch)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['announce','publish','health','restore-check','restore-drill'])
    parser.add_argument('path',type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    try:
        if args.action == 'announce':
            announce(args.path)
            return
        print(json.dumps(run_job(args.action,config(args.path))))
    except StalePoint as error:
        print(json.dumps(dict(action=args.action,failed='recovery_point_expired',ageSeconds=error.age,
                              maxAgeSeconds=int(MAX_AGE.total_seconds()))),file=sys.stderr)
        sys.exit(1)
    except (OSError,ValueError,KeyError,TypeError,subprocess.CalledProcessError) as error:
        # Do not put file contents, paths, commands or repository credentials into journald.
        print(json.dumps(dict(action=args.action,failed=type(error).__name__)),file=sys.stderr)
        sys.exit(1)


if __name__=='__main__':
    main()
