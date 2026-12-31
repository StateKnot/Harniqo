"""Real PG capture, migration and rollback checks. Synthetic storage, release archives and receipt."""
import json
import os
from pathlib import Path
import shutil
import tempfile
from unittest.mock import patch
from uuid import uuid4

import bundle
from bundle import digest, require
import control
import coordinate
from test_coordinate import prepare, release
from test_recovery_plan import exercise
import upgrade
import vault

ROOT = control.ROOT


def runtime(folder, migration=None):
    # Use the installed development Node and dependencies, never copy package caches.
    (folder/'node/bin').mkdir(parents=True)
    (folder/'node/bin/node').symlink_to(shutil.which('node'))
    scripts = folder/'deploy/workbench'
    scripts.mkdir(parents=True)
    for name in ['bootstrap.mjs','configuration-binding.mjs','configuration-option.mjs']:
        shutil.copyfile(ROOT/'deploy/workbench'/name,scripts/name)
    app = folder/'apps/control-plane'
    app.mkdir(parents=True)
    (folder/'apps/runner').symlink_to(ROOT/'apps/runner')
    source = ROOT/'apps/control-plane'
    (app/'node_modules').symlink_to(source/'node_modules')
    for name in ['package.json','release-schema.ts']:
        shutil.copyfile(source/name,app/name)
    for path in source.glob('workbench-*/*.sql'):
        target = app/path.parent.name
        target.mkdir(exist_ok=True)
        shutil.copyfile(path,target/path.name)
    if migration:
        (app/'workbench-store'/migration[0]).write_text(migration[1])


def denied(fragment, action):
    try:
        action()
    except ValueError as error:
        require(fragment in str(error),'unexpected denial '+str(error))
        return
    raise AssertionError('unsafe upgrade accepted: '+fragment)


def suite(parent,server,image):
    current = parent/'installed'
    runtime(current)
    admin = parent/'config'
    config = dict(prepare(parent,admin),custody=str(uuid4()),runners={},snapshotToken=str(parent/'token'))
    (parent/'token').write_bytes(os.urandom(32))
    shutil.copyfile(parent/'images/control/release.json',current/'release.json')
    deployment = vault.read(admin/'deployment.json')
    (admin/'deployment.json').write_text(json.dumps(dict(deployment,root=str(current))))

    def raft(config,site,token,root):
        (root/'raft.snap').write_bytes(os.urandom(64))
        control.write(config/'raft-recovery.json',dict(cluster=str(uuid4()),sha256=digest(root/'raft.snap')))

    def objects(folder,*_,**kwargs):
        folder.mkdir()
        (folder/'seaweed.tar').write_bytes(os.urandom(256))

    def intake(action, *args):
        return upgrade.invoke(current,'intake',action,*args)

    def archives(folder,meta,destination):
        change = 'CREATE TABLE harniqo_deploy.upgrade_ok (id integer);'
        if meta['revision']=='c'*40:
            change += ' SELECT 1/0;'
        runtime(destination,None if meta['revision']=='d'*40 else (next_step,change))

    with patch.object(control,'ROOT',current),patch.object(control,'ADMIN',admin), \
            patch.object(coordinate,'maintenance'),patch.object(coordinate.pg,'sources',return_value={'database':server}), \
            patch.object(coordinate.data_recovery,'stopped_volume',return_value=('vol','id','finished')), \
            patch.object(coordinate.data_recovery,'save_objects',side_effect=objects), \
            patch.object(coordinate.data_recovery,'save_raft',side_effect=raft), \
            patch.object(bundle,'verify_image',return_value=image),patch.object(bundle,'extract_runtime',side_effect=archives):
        denied('not sealed',lambda:coordinate.upgrade_seal(server,intake('status')['revision']))
        drain=intake('drain',intake('status')['revision'])
        config['upgradeRevision']=intake('seal',drain['revision'])['revision']
        denied('maintenance window',lambda:coordinate.coordinate(config,online=True))
        point=coordinate.coordinate(config,stage_only=True)
        restored=parent/'spool'/point['point']
        receipt=parent/'receipt.json'
        control.write(receipt,dict(vault.inspect(restored,config['platform']),snapshot='e'*64))
        spec=dict(restoredPoint=str(restored),receipt=str(receipt),receiptSha256=digest(receipt),
                  platform=config['platform'],epoch=config['epoch'],intakeRevision=config['upgradeRevision'],
                  currentControlSha256=config['controlSha256'],currentRunnerSha256=config['runnerSha256'])
        denied('epoch',lambda:upgrade.rollback(dict(spec,epoch=str(uuid4()))))
        denied('checksum',lambda:upgrade.rollback(dict(spec,receiptSha256='f'*64)))
        denied('seal',lambda:upgrade.rollback(dict(spec,intakeRevision=str(uuid4()))))
        print('Sealed physical backup, wrong snapshot receipt, stale seal and epoch checks OK',flush=True)
        initial=upgrade.invoke(current,'schema-plan')
        next_step=f"{initial['applied']:03d}-plan-check.sql"
        for version in ['c','d','b']:
            folder=parent/('candidate-'+version)
            records=parent/('records-'+version)
            folder.mkdir()
            records.mkdir()
            spec.update(candidate=str(folder),candidateControlSha256=release(folder/'control','external',version*40),
                        candidateRunnerSha256=release(folder/'runner','runner',version*40))

            def action(mode):
                return upgrade.operate(mode,spec,records,approval)

            plan=upgrade.operate('plan',spec,records)
            approval=plan['sha256']
            require(plan['plan']['candidate']['pending']==([] if version=='d' else [next_step]),'wrong migration plan')
            denied('approvals changed',lambda:upgrade.operate('migrate',dict(spec,candidateControlSha256='f'*64),records,approval))
            marker=admin/'changed'
            marker.write_text('drift')
            denied('configuration changed',lambda:action('migrate'))
            marker.unlink()
            runner=folder/'runner/runtime.tar.gz'
            original=runner.read_bytes()
            runner.write_bytes(b'changed')
            denied('corrupt',lambda:action('migrate'))
            runner.write_bytes(original)
            denied('checksum',lambda:upgrade.operate('migrate',spec,records,'0'*64))
            require(not (records/'attempt.json').exists(),'preflight caused a write')
            if version=='c':
                denied('22012',lambda:action('migrate'))
                require((records/'uncertain.json').is_file() and not (records/'migrated.json').exists(),
                        'failed migration published success')
                require(upgrade.invoke(current,'schema-plan')==initial,'failed migration changed ledger')
                denied('attempt already',lambda:action('migrate'))
                require(intake('status')['mode']=='sealed','failure opened admission')
                print('Changed site, payload and plan refused. Failed DDL rolled back, no automatic retry.',flush=True)
            elif version=='d':
                result=action('migrate')
                require(result['status']=='migrated_sealed' and result['migration']['applied']==initial['applied'],
                        'same-schema update changed history')
            else:
                invoke=upgrade.invoke
                def lost_receipt(runtime_root,command,*args):
                    result=invoke(runtime_root,command,*args)
                    if command=='schema-upgrade':
                        raise ValueError('post-commit receipt lost')
                    return result
                with patch.object(upgrade,'invoke',side_effect=lost_receipt):
                    denied('post-commit receipt lost',lambda:action('migrate'))
                require((records/'uncertain.json').is_file() and not (records/'migrated.json').exists(),
                        'lost acknowledgement treated as success')
                denied('attempt already',lambda:action('migrate'))
                denied('UNKNOWN_OR_MISSING_MIGRATION',lambda:upgrade.invoke(current,'schema-plan'))
                print('Commit receipt lost while sealed, replay and older binary refused.',flush=True)
            observed=action('reconcile')
            require(observed['status']==dict(c='source_schema',d='unchanged_schema',b='target_schema')[version],
                    'could not distinguish committed and rolled-back schema')
            print('Identified',observed['status'],'without replay')
            # Failure of the candidate must not prevent the operator checking the recovery source.
            spec.pop('candidate')
            require(action('rollback-check')['status']=='isolated_restore_inputs_checked','offline check failed')
        (restored/'objects/seaweed.tar').write_bytes(b'changed')
        denied('inventory mismatch',lambda:action('rollback-check'))
        print('Rollback input check independent of candidate, altered object archive refused.')


if __name__=='__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp).resolve()
        image=bundle.IMAGES['postgres']
        exercise(root,image,coordinated=lambda server:suite(root,server,image))
