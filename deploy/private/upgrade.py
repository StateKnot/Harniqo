"""Plan a sealed private site upgrade, migrate without reseeding, or check an isolated rollback."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
from uuid import UUID

import backup_job
import bundle
from bundle import digest, require
import control
import coordinate
import database_backup as pg
import vault

FORMAT = 'harniqo.private.upgrade.v1'


def pinned(path, expected):
    raw = control.secure(path)
    require(hashlib.sha256(raw).hexdigest()==expected, 'private record checksum mismatch')
    return json.loads(raw)


def pair(folder, control_hash, runner_hash):
    vault.entries(folder)
    api = bundle.verify(folder/'control', control_hash)
    runner = bundle.verify(folder/'runner', runner_hash)
    require(api['identity'] in ('standalone','external') and runner['identity']=='runner'
            and all(api[k]==runner[k] for k in ('revision','node','pnpm_lock','harbor_lock')),
            'control and runner releases differ')
    return api


def rollback(spec):
    """No candidate, online source or database access is needed to recheck the offline inputs."""
    root = Path(spec['restoredPoint'])
    receipt = pinned(Path(spec['receipt']), spec['receiptSha256'])
    require(re.fullmatch('[0-9a-f]{64}',receipt['snapshot'])
            and dict(vault.inspect(root,spec['platform']),snapshot=receipt['snapshot'])==receipt,
            'restored content differs from the independent receipt')
    vault.require_startup_files(root)
    seal = vault.read(root/'config/upgrade-seal.json')
    clusters = vault.read(root/'postgres/clusters.json')['clusters']
    require(seal['point']==receipt['point'] and seal['revision']==str(UUID(spec['intakeRevision']))
            and seal['system']==clusters['database']['system'] and re.fullmatch('[a-f0-9]{64}',seal['schema'])
            and receipt['epoch']==spec['epoch'], 'wrong rollback database, seal or epoch')
    images = root/'images'
    source = pair(images,spec['currentControlSha256'],spec['currentRunnerSha256'])
    require(vault.read(root/'release.json')==source and source['revision']==receipt['revision'],
            'rollback release mismatch')
    bases = images/'bases'
    resources = vault.read(bases/'resources.json')
    require(resources['format']=='harniqo.private.bases.v1' and resources['files']
            and resources['files']=={str(p.relative_to(bases)):digest(p) for p in bases.rglob('*')
                                    if p.is_file() and p!=bases/'resources.json'}, 'rollback base mismatch')
    return dict(platform=receipt['platform'],epoch=receipt['epoch'],identity=receipt['identity'],
                point=receipt['point'],snapshot=receipt['snapshot'],custody=receipt['custody'],
                receiptSha256=spec['receiptSha256'],control=spec['currentControlSha256'],
                runner=spec['currentRunnerSha256'],revision=source['revision'],seal=seal)


def stationary(spec, prior, schema=None):
    coordinate.maintenance()
    site = vault.read(control.ADMIN/'deployment.json')
    require(site['root']==str(control.ROOT) and site['revision']==prior['revision']
            and digest(control.ROOT/'release.json')==prior['control'], 'wrong active release')
    vault.entries(control.ADMIN)
    capture = Path(spec['restoredPoint'])
    saved = vault.inventory(capture,'config','')['files']
    for name in ('workspace-bindings.json','raft-recovery.json','upgrade-seal.json','recovery-nodes.json'):
        saved.pop(name,None)
    current = vault.inventory(control.ADMIN.parent,control.ADMIN.name,'')['files']
    require(current==saved, 'site configuration changed since snapshot')
    servers = pg.sources(prior['identity'])
    seal = prior['seal']
    require(coordinate.upgrade_seal(servers['database'],seal['revision'])==dict(
        revision=seal['revision'],system=seal['system'],schema=schema or seal['schema']),
        'source no longer matches recovery point')
    return servers


def invoke(root, *args):
    result = subprocess.run([root/'node/bin/node',root/'deploy/workbench/bootstrap.mjs',control.ADMIN,*args],
                            capture_output=True,timeout=600,stdin=subprocess.DEVNULL,
                            env={'PATH':os.defpath,'HOME':str(root)})
    if result.returncode:
        try:
            code = json.loads(result.stderr)['code']
        except (ValueError, KeyError, TypeError):
            code = None
        raise ValueError(code if isinstance(code,str) and re.fullmatch('[A-Z0-9_]{1,64}',code)
                         else 'candidate command failed')
    reply = json.loads(result.stdout)
    require(reply.get('ok') is True,'candidate command incomplete')
    return reply


def prepare(spec, prior, root, candidate):
    servers = stationary(spec,prior)
    source = invoke(control.ROOT,'schema-plan')
    target = invoke(root,'schema-plan')
    require(not source['pending'] and not source['active'] and not target['active'],
            'source has pending migrations or connected services')
    require(source['fingerprint']==target['currentFingerprint']==prior['seal']['schema']
            and source['applied']==target['applied'], 'candidate disagrees on migration history')
    require(stationary(spec,prior)==servers,'database containers changed')
    return dict(format=FORMAT,rollback=prior,candidate=dict(revision=candidate['revision'],
                control=spec['candidateControlSha256'],runner=spec['candidateRunnerSha256'],
                schema=target['fingerprint'],pending=target['pending']))


def reconcile(spec, prior, root, plan):
    # Inspect only. Even a confirmed commit does not authorize a restart or admission.
    actual = invoke(root,'schema-plan')
    target = plan['candidate']
    fingerprint = actual['currentFingerprint']
    require(not actual['active'] and actual['fingerprint']==target['schema'],'target or connections changed')
    if fingerprint==prior['seal']['schema'] and actual['pending']==target['pending']:
        state = 'source_schema' if actual['pending'] else 'unchanged_schema'
    elif fingerprint==target['schema'] and not actual['pending']:
        state = 'target_schema'
    else:
        raise ValueError('unrecognized migration state; isolate for recovery')
    stationary(spec,prior,fingerprint)
    return dict(status=state,sealed=True,revision=prior['seal']['revision'],fingerprint=fingerprint)


def operate(action, spec, records, expected=None):
    pg.private(records)
    for area in (Path(spec['restoredPoint']),control.ADMIN,control.ROOT):
        require(not records.is_relative_to(area) and not area.is_relative_to(records),'use separate upgrade records')
    plan_file = records/'plan.json'
    prior = rollback(spec)
    if action!='plan':
        plan = pinned(plan_file,expected)
        require(plan['format']==FORMAT and plan['rollback']==prior, 'wrong rollback plan')
        if action=='rollback-check':
            return dict(status='isolated_restore_inputs_checked',rollback=prior)
        require(plan['candidate']['control']==spec['candidateControlSha256']
                and plan['candidate']['runner']==spec['candidateRunnerSha256'],'candidate approvals changed')
        if action=='reconcile':
            require(vault.read(records/'attempt.json')==dict(plan=expected),'missing upgrade attempt')
        else:
            require(not os.path.lexists(records/'attempt.json'),'attempt already recorded; inspect database before retry')
    require(action in ('plan','migrate','reconcile'),'unknown upgrade action')
    folder = Path(spec['candidate'])
    require(not records.is_relative_to(folder) and not folder.is_relative_to(records),'use separate upgrade records')
    candidate = pair(folder,spec['candidateControlSha256'],spec['candidateRunnerSha256'])
    require(candidate['identity']==prior['identity'] and candidate['revision']!=prior['revision'],
            'candidate must be a distinct release of the same topology')
    # Extract the pinned candidate independently of the serving installation.
    # No Docker imports, venv installation, unit replacement or traffic change.
    with tempfile.TemporaryDirectory(dir=records) as tmp:
        root = Path(tmp)/'candidate'
        # Pin the exact bytes that will be executed even if the staging
        # directory is replaced while a large archive is being copied.
        archive = Path(tmp)/'runtime.tar.gz'
        shutil.copyfile(folder/'control/runtime.tar.gz',archive)
        require(digest(archive)==candidate['files']['runtime.tar.gz'],'candidate runtime changed')
        bundle.extract_runtime(Path(tmp),candidate,root)
        if action=='reconcile':
            return reconcile(spec,prior,root,plan)
        proposed = prepare(spec,prior,root,candidate)
        if action=='plan':
            backup_job.save(plan_file,proposed)
            return dict(status='planned',sha256=digest(plan_file),plan=proposed)
        require(proposed==plan,'candidate or database changed since plan')
        backup_job.save(records/'attempt.json',dict(plan=expected))
        try:
            target = plan['candidate']['schema']
            seal = prior['seal']
            result = invoke(root,'schema-upgrade',seal['revision'],seal['schema'],target)
            require(result['fingerprint']==target and result['revision']==seal['revision'],'migration receipt mismatch')
            gate = invoke(root,'intake','status')
            require(gate['mode']=='sealed' and gate['idle'] and gate['revision']==seal['revision'],
                    'unexpected admission after migration')
            receipt = dict(plan=expected,status='migrated_sealed',migration=result)
            backup_job.save(records/'migrated.json',receipt)
            return receipt
        except Exception:
            # A lost connection is not proof that COMMIT failed. Never retry or
            # resume automatically. Keep the plan and recovery point independent.
            backup_job.save(records/'uncertain.json',dict(plan=expected,status='inspect_before_recovery'))
            raise


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['plan','migrate','reconcile','rollback-check'])
    parser.add_argument('spec',type=Path)
    parser.add_argument('records',type=Path)
    parser.add_argument('--plan-sha256')
    args = parser.parse_args()
    require((args.action=='plan')==(args.plan_sha256 is None),'supply the approved plan digest only after planning')
    require(os.geteuid()==0,'installed administrator required')
    if args.action!='rollback-check':
        require(control.ROOT.is_relative_to('/opt'),'installed control node required')
        for path in [control.ROOT,*control.ROOT.parents]:
            require(path.stat().st_uid==0 and not path.stat().st_mode & 0o022,'unsafe installed path')
    with open('/run/harniqo-private.lock','a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX | fcntl.LOCK_NB)
        result = operate(args.action,json.loads(control.secure(args.spec)),args.records,args.plan_sha256)
        print(json.dumps(result))


if __name__=='__main__':
    try:
        main()
    except (OSError,ValueError,KeyError,TypeError,subprocess.SubprocessError) as error:
        message = str(error) if type(error) is ValueError else type(error).__name__
        print(json.dumps(dict(ok=False,reason=message)),file=sys.stderr)
        sys.exit(1)
