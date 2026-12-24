"""Disposable restic repository using the OpenSSH SFTP subsystem directly over stdio."""
from datetime import timedelta
import json
import os
from pathlib import Path
import secrets
import shutil
import sys
import subprocess
import tempfile
from unittest.mock import patch
from uuid import uuid4

from backup_job import announce, config, exclusive, freshness, instant, latest, publish, restore_check, run_job
from bundle import digest, require
from test_vault import fixture, hashes, rejected, write
from vault import ROLES, Vault, read


def prepare(source, platform):
    stage = source/'stage'
    fixture(stage,platform)
    config = stage/'config'
    write(config/'deployment.json',dict(site=read(config/'site.json'),revision='a'*40))
    write(config/'broker.keys',['/run/test'])
    for role in ROLES:
        (config/(role+'.database-url')).write_text('synthetic')
    info = read(stage/'point.json')
    root = source/info['id']
    stage.rename(root)
    return root, info['platformEpoch']


def exercise(parent, binary, subsystem):
    platform = str(uuid4())
    source, ledger = parent/'source', parent/'ledger'
    source.mkdir()
    ledger.mkdir()
    root, epoch = prepare(source,platform)
    expected = hashes(root)
    password = parent/'password'
    password.write_text(secrets.token_hex(32))
    vault = Vault(binary,'sftp:local:'+str(parent/'repository'),password,platform)
    # Only the transport is test-specific. No network, agents, user SSH config or remote login.
    require(vault.command[-1].startswith('sftp.args='), 'unexpected SSH options')
    vault.command[-1] = 'sftp.command='+str(subsystem)
    vault.run('init')
    spec = parent/'job.json'
    write(spec,dict(platform=platform,epoch=epoch,source=str(source),ledger=str(ledger),scratch=str(parent/'checks'),
                    repository='sftp:local:/repository',restic=str(binary.resolve()),passwordFile=str(password)))
    command = [sys.executable,'-EsB',Path(__file__).with_name('backup_job.py')]
    subprocess.run([*command,'announce',root],check=True)
    announce(root)
    rejected(lambda:run_job('publish',config(spec)),
             'read-only source')
    rejected(lambda:publish(source,ledger,vault,str(uuid4())), 'foreign site')
    with exclusive(ledger):
        try:
            publish(source,ledger,vault,epoch)
        except BlockingIOError:
            pass
        else:
            raise AssertionError('overlapping writers')
    with patch.object(vault,'verify_receipt',side_effect=OSError):
        try:
            publish(source,ledger,vault,epoch)
        except OSError:
            pass
        else:
            raise AssertionError('missing remote failure')
    require(not (ledger/'current.json').exists() and (ledger/(root.name+'.pending')).is_file(),
            'unverified snapshot promoted')
    with patch.object(vault,'publish',side_effect=AssertionError('duplicate upload')):
        receipt = publish(source,ledger,vault,epoch)
        require(publish(source,ledger,vault,epoch)==receipt, 'duplicate delivery')
    require(len(json.loads(vault.run('snapshots','--json')))==1,'duplicate snapshots')
    print('SFTP publication, lost verification retry and checked receipt readback OK',flush=True)
    when = instant(receipt['started'])
    require(freshness(ledger,platform,epoch,when+timedelta(minutes=15))['ageSeconds']==900,'wrong boundary')
    rejected(lambda:freshness(ledger,platform,epoch,when+timedelta(seconds=901)), 'expired')
    rejected(lambda:vault.verify_receipt(dict(receipt,database='f'*64)), 'manifest mismatch')
    rejected(lambda:vault.verify_receipt(dict(receipt,epoch=str(uuid4()))), 'identity mismatch')
    other, new_epoch = prepare(source,platform)
    announce(other)
    rejected(lambda:announce(root),'regression')
    (other/'objects/object').write_bytes(b'corrupt')
    rejected(lambda:publish(source,ledger,vault,new_epoch),'inventory mismatch')
    require(latest(ledger,platform,epoch)[0]==receipt,'failed job replaced last good receipt')
    print('overlap, writable source, wrong epoch, mismatch, rollback and stale point rejected',flush=True)
    shutil.rmtree(source)
    health = json.loads(subprocess.check_output([*command,'health',spec]))
    require(health['point']==root.name, 'watchdog depended on source')
    scratch = parent/'checks'
    scratch.mkdir()
    result = restore_check(ledger,scratch,vault,epoch)
    require(result['archiveVerified'] and not result['businessVerified'] and result['withinWindow'] and
            result['workspaces']==1 and result['clusters']==['database','identity'] and
            read(scratch/(result['check']+'.json'))==result,'wrong restore report')
    with patch.object(vault,'recover',side_effect=OSError):
        try:
            restore_check(ledger,scratch,vault,epoch)
        except OSError:
            pass
        else:
            raise AssertionError('missing restore error')
    reports = [read(f) for f in scratch.iterdir()]
    require(len(reports)==2 and any(not r['archiveVerified'] and r['stage']=='restore' for r in reports),
            'failure report missing')
    print('full archive check and failure report recorded separately from business acceptance')
    pending = scratch/'pending-drill'
    require(not pending.exists(),'ordinary archive check retained decrypted data')
    with patch.object(vault,'recover',side_effect=ValueError('interrupted')):
        rejected(lambda:restore_check(ledger,scratch,vault,epoch,handoff=True),'interrupted')
    require(not pending.exists(),'interrupted drill exposed partial site')
    drill = restore_check(ledger,scratch,vault,epoch,handoff=True)
    declaration = pending/'operator'/'declaration.json'
    record = ledger/(drill['check']+'.drill.json')
    require(drill['stage']=='handoff' and drill['archiveVerified'] and not drill['businessVerified']
            and digest(record)==digest(declaration)==drill['seal']
            and read(record)['receipt']==read(pending/'receipt.json')==receipt
            and read(record)['fault']==read(record)['declared']
            and abs((instant(drill['declared'])-instant(read(record)['declared'].replace('Z','+00:00'))).total_seconds())<0.001,
            'timer did not preserve the original declaration and receipt')
    rejected(lambda:restore_check(ledger,scratch,vault,epoch,handoff=True),'previous drill')
    require(hashes(pending/'site')==expected,'retained recovery point changed')
    print('scheduled handoff, original start, interrupted recovery and pending overwrite guard OK')
    vault.recover(read(ledger/(root.name+'.json')),parent/'restore')
    require(hashes(parent/'restore')==expected,'restored files differ')
    print('independent ledger selected exact encrypted snapshot after source removal, all files match')


if __name__=='__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as tmp:
        exercise(Path(tmp).resolve(),Path(sys.argv[1]),Path(sys.argv[2]))
