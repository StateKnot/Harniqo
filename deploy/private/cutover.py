"""Activate a pinned private control release under the platform maintenance seal."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from uuid import UUID

import backup_job
import bundle
from bundle import require
import control
import coordinate
import database_backup as pg
import recovery_plan
import upgrade
import vault


def sealed(plan):
    prior = plan['rollback']
    seal = prior['seal']
    server = pg.sources(prior['identity'])['database']
    observed = coordinate.upgrade_seal(server, seal['revision'])
    require(observed == dict(revision=seal['revision'], system=seal['system'], schema=plan['candidate']['schema']),
            'database or migration history changed')


def install(spec, target, root, records):
    # Verify a private copy so import, extraction and wheel installation all
    # consume the same bytes. Never install over the source release.
    with tempfile.TemporaryDirectory(dir=records) as tmp:
        folder = Path(tmp)/'control'
        shutil.copytree(Path(spec['candidate'])/'control', folder, symlinks=True)
        meta = bundle.verify(folder, target['control'])
        require(meta['revision'] == target['revision'], 'wrong candidate revision')
        bundle.install(folder, meta, root)
    require(bundle.digest(root/'release.json') == target['control'], 'installed release mismatch')


def system(*args):
    subprocess.run(['systemctl', *args], check=True, timeout=180, stdin=subprocess.DEVNULL,
                   stdout=subprocess.DEVNULL)


def units_match(units):
    for name, data in units.items():
        path = control.UNITS/name
        require(path.resolve() == path and path.is_file() and path.stat().st_uid == os.geteuid()
                and not path.stat().st_mode & 0o022 and path.read_bytes() == data, 'unit changed: '+name)


def publish(units):
    for name, data in units.items():
        with tempfile.TemporaryDirectory(dir=control.UNITS) as tmp:
            stage = Path(tmp)/name
            with stage.open('xb') as out:
                out.write(data)
                os.fchmod(out.fileno(), 0o644)
                out.flush()
                os.fsync(out.fileno())
            stage.replace(control.UNITS/name)
    fd = os.open(control.UNITS, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    system('daemon-reload')


def probe(root, mode, token=None):
    result = subprocess.run([root/'node/bin/node', root/'deploy/private/check.mjs', control.ADMIN, mode],
                            input=token or b'', capture_output=True, timeout=60,
                            env={'PATH':os.defpath, 'NODE_EXTRA_CA_CERTS':str(control.ADMIN/'trust.pem')})
    require(result.returncode == 0, 'candidate check failed: '+mode)


def ready(root, names):
    for attempt in range(15):
        try:
            for name in names:
                system('is-active', name)
            probe(root, 'live')
            return
        except (ValueError, subprocess.CalledProcessError):
            if attempt == 14:
                raise
            time.sleep(1)


def private_json(name):
    return json.loads(control.secure(control.ADMIN/name))


def host_tickets(spec, records, expected, plan, root):
    prior, target = plan['rollback'], plan['candidate']
    revision = prior['seal']['revision']
    restored = Path(spec['restoredPoint'])/'config'
    nodes = vault.read(restored/'recovery-nodes.json')
    bindings = vault.read(restored/'workspace-bindings.json')
    database = pg.sources(prior['identity'])['database']
    require(recovery_plan.catalog(database,control.ADMIN) == bindings, 'workspace scope changed')
    roster = upgrade.invoke(root,'runner-cutover','inventory',revision)['roster']
    hosts = roster['hosts']
    ids = [h['runnerId'] for h in hosts]
    require(roster['build']==target['revision'] and roster['revision']==revision
            and nodes==dict(point=prior['point'],runners=ids)
            and {b['runner_id'] for b in bindings.values()} <= set(ids), 'wrong runner cohort')
    backup_job.save(records/'runner-roster.json',roster)
    hashes = {}
    for host in hosts:
        runner = str(UUID(host['runnerId']))
        require(host['platformEpoch']==prior['epoch'] and runner==host['runnerId'], 'wrong runner epoch')
        ticket = dict(format='harniqo.runner.cutover.v1', plan=expected, platform=prior['platform'],
                      seal=revision, source=prior['revision'], current=prior['runner'], host=host,
                      revision=target['revision'], runner=target['runner'],
                      bindings={k:v for k,v in bindings.items() if v['runner_id']==runner})
        path = records/('runner-'+runner+'.json')
        backup_job.save(path,ticket)
        hashes[runner] = bundle.digest(path)
    return hashes


def operate(action, spec, records, expected, *, principal=None, token=None):
    pg.private(records)
    pg.private(control.ADMIN)
    plan = upgrade.pinned(records/'plan.json', expected)
    prior, target = plan['rollback'], plan['candidate']
    require(plan['format'] == upgrade.FORMAT and bundle.digest(control.ROOT/'release.json') == prior['control'],
            'use original release and approved plan')
    root = control.ROOT.parent/('harniqo-'+expected)
    path = records/'cutover.json'
    site = private_json('site.json')
    control.validate(site, prior['identity'])
    original = control.unit_files(site)
    revision = prior['seal']['revision']

    def record(phase, **fields):
        state.update(phase=phase, **fields)
        backup_job.save(path, state, replace=True)
        return dict(phase=phase, root=str(root), plan=expected, **fields)

    if action == 'stage':
        require(not os.path.lexists(path) and not os.path.lexists(root), 'slot already used')
        member = str(UUID(principal))
        result = upgrade.operate('reconcile', spec, records, expected)
        require(result['status'] in ('unchanged_schema','target_schema'), 'candidate migration incomplete')
        units_match(original)
        deployment = private_json('deployment.json')
        workbench = private_json('workbench.json')
        platform = workbench['platform']
        require(deployment['site'] == site and platform['platform_id'] == prior['platform']
                and platform['platform_epoch'] == prior['epoch'] and platform['build_id'] == prior['revision'],
                'wrong source configuration')
        install(spec, target, root, records)
        upgrade.stationary(spec, prior, target['schema'])
        units_match(original)
        deployment.update(root=str(root), revision=target['revision'])
        platform.update(build_id=target['revision'], software_version=vault.read(root/'package.json')['version'])
        actor = str(UUID(workbench['access']['organizationId']))+'/'+member
        workbench['canaryMember'] = actor
        candidate_units = control.unit_files(site, root=root)
        state = dict(plan=expected, member=actor, source=str(control.ROOT), site=bundle.digest(control.ADMIN/'site.json'))
        record('staging')
        # Disable old boot links before publishing any new config. No Runner
        # listener or background admission while the preview is in progress.
        system('disable','--now',*original)
        backup_job.save(control.ADMIN/'deployment.json', deployment, replace=True)
        backup_job.save(control.ADMIN/'workbench.json', workbench, replace=True)
        state.update(config={name:bundle.digest(control.ADMIN/name) for name in ('deployment.json','workbench.json')})
        publish(candidate_units)
        sealed(plan)
        preview = [name for name in candidate_units if name != control.RUNNER]
        system('start', *preview)
        ready(root, preview)
        sealed(plan)
        return record('preview')

    state = json.loads(control.secure(path))
    require(state['plan'] == expected and state['source'] == str(control.ROOT)
            and state['site'] == bundle.digest(control.ADMIN/'site.json'), 'wrong site or attempt')
    phase = state['phase']
    if action == 'status':
        gate = upgrade.invoke(root,'intake','status')
        return dict(phase=phase, mode=gate['mode'], revision=gate['revision'], originalSeal=revision)
    require(phase in ('staging','preview','verified','runners','switching','opening','stopped'), 'cutover already ended')
    sealed(plan)
    if action == 'abort':
        # A broken archive must not prevent stopping the candidate. A lost
        # commit acknowledgement must never take a reopened site offline.
        system('disable','--now',*original)
        coordinate.maintenance()
        record('stopped')
        upgrade.operate('rollback-check', spec, records, expected)
        return record('restore_required', point=prior['point'], snapshot=prior['snapshot'])

    allowed = {'verify':('preview','verified'), 'runners':('verified',), 'promote':('runners',)}
    require(phase in allowed.get(action,()), 'verify the preview and stage runners before promotion')
    require(bundle.digest(root/'release.json') == target['control'] and
            all(bundle.digest(control.ADMIN/name) == sha for name,sha in state['config'].items()),
            'candidate or configuration changed')
    workbench = private_json('workbench.json')
    require(workbench.pop('canaryMember') == state['member'], 'wrong preview member')
    candidate_units = control.unit_files(site, root=root)
    units_match(candidate_units)
    preview = [name for name in candidate_units if name != control.RUNNER]
    ready(root, preview)
    probe(root, 'canary', token)
    sealed(plan)
    if action == 'verify':
        return record('verified')

    upgrade.operate('rollback-check', spec, records, expected)
    roster = records/'runner-roster.json'
    if action == 'runners':
        tickets = host_tickets(spec, records, expected, plan, root)
        sealed(plan)
        system('start', control.RUNNER)
        system('is-active', control.RUNNER)
        return record('runners', tickets=tickets, roster=bundle.digest(roster))

    require(bundle.digest(roster)==state['roster'], 'runner roster changed')
    database = pg.sources(prior['identity'])['database']
    require(recovery_plan.catalog(database,control.ADMIN) ==
            vault.read(Path(spec['restoredPoint'])/'config/workspace-bindings.json'), 'workspace scope changed')
    upgrade.invoke(root,'runner-cutover','ready',revision,roster)
    sealed(plan)
    record('switching')
    system('stop', *preview)
    require(bundle.run('systemctl','show','--value','--property=ActiveState',control.API)=='inactive',
            'preview still running')
    units_match(candidate_units)
    backup_job.save(control.ADMIN/'workbench.json', workbench, replace=True)
    try:
        system('start', *candidate_units)
        ready(root, candidate_units)
        probe(root, 'promote', token)
        units_match(candidate_units)
        sealed(plan)
        system('enable', *candidate_units)
    except Exception:
        sealed(plan)
        system('disable','--now',*candidate_units)
        record('stopped')
        raise
    record('opening')
    gate = upgrade.invoke(root,'runner-cutover','resume',revision,roster)
    require(gate['mode'] == 'accepting' and gate['revision'] != revision, 'inspect admission before any retry')
    return record('promoted', revision=gate['revision'])


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['stage','verify','runners','promote','abort','status'])
    parser.add_argument('spec',type=Path)
    parser.add_argument('records',type=Path)
    parser.add_argument('--plan-sha256',required=True)
    parser.add_argument('--principal')
    parser.add_argument('--token-file',type=Path)
    args = parser.parse_args()
    require((args.action=='stage') == bool(args.principal) and
            (args.action in ('verify','promote')) == bool(args.token_file), 'wrong cutover arguments')
    require(os.geteuid()==0 and control.ROOT.parent==Path('/opt'), 'use installed administrator under /opt')
    for path in [control.ROOT,*control.ROOT.parents]:
        require(path.stat().st_uid==0 and not path.stat().st_mode & 0o022, 'unsafe installed path')
    with open('/run/harniqo-private.lock','a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX | fcntl.LOCK_NB)
        token = control.secure(args.token_file).strip() if args.token_file else None
        print(json.dumps(operate(args.action, json.loads(control.secure(args.spec)), args.records,
                                 args.plan_sha256, principal=args.principal, token=token)))


if __name__=='__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        message = str(error) if type(error) is ValueError else type(error).__name__
        print(json.dumps(dict(ok=False, reason=message)), file=sys.stderr)
        sys.exit(1)
