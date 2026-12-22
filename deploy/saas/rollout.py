"""Orchestrate a SaaS release, one independently backed organization at a time."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from uuid import UUID

sys.path.insert(0,str(Path(__file__).resolve().parent))
import fleet
from backup_job import save
from bundle import digest, require, FORMAT
from control import secure
from database_backup import private

LIMIT = 4*1024*1024
TRANSITIONS = {'drain':('planned','draining'), 'seal':('draining','sealed'),
               'migrate':('sealed','migrated'), 'tickets':('migrated','staged'),
               'verify':('staged','verified'),
               'promote':('verified','accepting'), 'finish':('accepting','complete')}


def read(path,sha=None):
    raw=secure(path,maximum=LIMIT)
    require(sha is None or hashlib.sha256(raw).hexdigest()==sha,'rollout input changed')
    return json.loads(raw)


def release(spec):
    # Installed operator copies come from the same verified bundles as the fleet.
    root=Path(spec['root'])
    require(root.is_absolute() and root.resolve(strict=True)==root,'physical operator release required')
    manifests=[]
    for name,path in [('control',root/'release.json'),('runner',Path(spec['runnerManifest']))]:
        require(not path.is_symlink() and path.is_file() and digest(path)==spec[name],'unexpected release digest')
        manifests.append(json.loads(path.read_bytes()))
    control,runner=manifests
    require(control['identity'] in ('external','standalone') and runner['identity']=='runner'
            and control['format']==FORMAT and re.fullmatch('[a-f0-9]{40}',control['revision'])
            and all(control[k]==runner[k] for k in ('format','revision','node','pnpm_lock','harbor_lock')),
            'control and runner mismatch')
    return dict(build=control['revision'],version=json.loads((root/'package.json').read_bytes())['version'],
                control=spec['control'],runner=spec['runner'],root=str(root))


def invoke(root,admin,*args):
    root=Path(root)
    result=subprocess.run([root/'node/bin/node',root/'deploy/workbench/bootstrap.mjs',admin,*args],
        stdin=subprocess.DEVNULL,capture_output=True,timeout=600,env={'PATH':os.defpath,'HOME':str(root)})
    if result.returncode:
        try:
            code=json.loads(result.stderr).get('code')
        except (ValueError,AttributeError):
            code=None
        raise ValueError(code if isinstance(code,str) and re.fullmatch('[A-Z0-9_]{1,64}',code)
                         else 'rollout command failed')
    data=json.loads(result.stdout)
    require(data.get('ok') is True,'missing command receipt')
    return data


def processes(site,inputs):
    replicas=[role+'/'+h['name'] for kind,roles in [('controls',('api','runner')),('workers',('dispatch',))]
              for h in site[kind] for role in roles]
    grading=read(inputs/'grading.json')
    runners={}
    require(set(grading)=={h['name'] for h in site['execution'] if h['slots']['grading']},'wrong grading hosts')
    for h in site['execution']:
        slots=h['slots']
        count=sum(slots[k] for k in fleet.CLASSES if k!='grading')
        if count:
            host=read(inputs/(h['name']+'.json'))
            runner=host['runnerId']
            require(runner not in runners,'repeated execution identity')
            runners[runner]=dict(kind='workspace',slots=count,project=host['projectId'],target=host['executionTargetId'],
                                pins=dict(host['base'],recovery_generation=host['recoveryGeneration'],
                                          interactive_reserve=slots['interactive'],trial_reserve=slots['trial']))
        if slots['grading']:
            runner=str(UUID(grading[h['name']]))
            require(runner not in runners,'repeated grading identity')
            runners[runner]=dict(kind='grading',slots=slots['grading'])
    return sorted(replicas),runners


def gate(records,plan,org,action,revision):
    entry=plan['sites'][org]
    spec=records/org/'site-plan.json'
    read(spec,entry['digest'])
    require(digest(Path(plan['candidate']['root'])/'release.json')==plan['candidate']['control'],'operator release changed')
    return invoke(plan['candidate']['root'],Path(plan['admin'])/org,'saas-rollout',spec,action,revision)


def inventory_hash(folder):
    private(folder)
    files={}
    for path in folder.rglob('*'):
        require(not path.is_symlink() and (path.is_file() or path.is_dir()),'invalid rollout file')
        if path.is_file():
            files[str(path.relative_to(folder))]=digest(path)
    return files


def prepare(records,spec):
    require(not (records/'plan.json').exists(),'use a fresh rollout directory')
    inventory=read(Path(spec['inventory']))
    inputs,admin=Path(spec['inputs']),Path(spec['admin'])
    private(inputs)
    private(admin)
    source,candidate=release(spec['source']),release(spec['candidate'])
    require(source['build']!=candidate['build'],'expected a different candidate')
    stage=records/'release'
    fleet.generate(inventory,inputs,stage)
    order=spec['order']
    require(isinstance(order,list) and len(order)==len(inventory['sites']) and
            set(order)=={s['edge']['organizationId'] for s in inventory['sites']},'each organization required once')
    plan=dict(format='harniqo.saas.rollout.v1',admin=str(admin),order=order,source=source,
              candidate=candidate,sites={},inventory=inventory)
    identities=set()
    for site in inventory['sites']:
        org=site['edge']['organizationId']
        private(admin/org)
        folder=records/org
        folder.mkdir(mode=0o700)
        config=read(stage/org/site['controls'][0]['name']/'api/workbench.json')
        platform=config['platform']
        require((platform['build_id'],platform['software_version'])==(candidate['build'],candidate['version']),
                'wrong candidate metadata')
        old=invoke(source['root'],admin/org,'schema-plan')
        new=invoke(candidate['root'],admin/org,'schema-plan')
        require(not old['pending'] and old['fingerprint']==new['currentFingerprint'] and old['applied']>=107,
                'wrong source schema')
        replicas,runners=processes(site,inputs/org)
        require(identities.isdisjoint(runners),'runner shared between organizations')
        identities.update(runners)
        save(folder/'site-plan.json',dict(organization=org,platform=platform,source=old['fingerprint'],
            target=new['fingerprint'],prior=source['control'],control=candidate['control'],replicas=replicas,runners=runners))
        save(folder/'site.json',dict(host=site['edge']['host'],httpPort=inventory['httpPort'],httpsPort=inventory['httpsPort']))
        save(folder/'workbench.json',config)
        entry=dict(digest=digest(folder/'site-plan.json'),pending=new['pending'],files=inventory_hash(folder),
                   deployment=inventory_hash(stage/org))
        plan['sites'][org]=entry
        status=gate(records,plan,org,'status','-')
        require(status['gate']['mode']=='accepting' and status['schema']==old['fingerprint'],'site not serving source')
        entry['revision']=status['gate']['revision']
    save(records/'plan.json',plan)
    sha=digest(records/'plan.json')
    save(records/'progress.json',dict(plan=sha,completed={},phase='planned',index=0,revision=plan['sites'][order[0]]['revision']))
    return dict(sha256=sha,order=order,first=order[0])


def probe(records,plan,org,token_file):
    root=Path(plan['candidate']['root'])
    admin=Path(plan['admin'])/org
    token=secure(token_file).strip()
    require(token,'missing member token')
    result=subprocess.run([root/'node/bin/node',root/'deploy/private/check.mjs',records/org,'fleet'],
        input=token,capture_output=True,timeout=60,env={'PATH':os.defpath,'NODE_EXTRA_CA_CERTS':str(admin/'trust.pem')})
    require(result.returncode==0,'organization entry probe failed')


def recovery(plan,scope,revision):
    return dict(format='harniqo.saas.recovery.v1',organization=scope['organization'],
                platform=scope['platform']['platform_id'],epoch=scope['platform']['platform_epoch'],
                revision=revision,schema=scope['source'],control=plan['source']['control'],runner=plan['source']['runner'])


def runner_tickets(records,plan,org,state):
    result=gate(records,plan,org,'tickets',state['revision'])
    hashes={}
    for host in result['hosts']:
        runner=str(UUID(host['runnerId']))
        ticket=dict(format='harniqo.runner.cutover.v1',plan=state['plan'],platform=state['binding']['platform'],
                    seal=state['revision'],source=plan['source']['build'],current=plan['source']['runner'],host=host,
                    revision=plan['candidate']['build'],runner=plan['candidate']['runner'],
                    bindings={k:v for k,v in result['bindings'].items() if v['runner_id']==runner})
        path=records/('runner-'+runner+'.json')
        save(path,ticket)
        hashes[runner]=digest(path)
    return hashes


def checkpoint(records,state):
    save(records/'progress.json',state,replace=True)


def operate(records,expected,action,org,*,token=None,receipt=None):
    plan=read(records/'plan.json',expected)
    state=read(records/'progress.json')
    require(state['plan']==expected and plan['format']=='harniqo.saas.rollout.v1','wrong rollout')
    if state['index']==len(plan['order']):
        require(action=='status','rollout complete')
        return state
    require(org==plan['order'][state['index']],'wrong organization or unfinished earlier stage')
    entry=plan['sites'][org]
    revision=state['revision']
    if action=='halt':
        state.update(halted=True,organization=org)
        save(records/'handoff.json',dict(progress=state,source=plan['source'],candidate=plan['candidate'],
            unstarted=plan['order'][state['index']+1:]))
        checkpoint(records,state)
        return state
    if action=='status':
        return dict(progress=state,actual=gate(records,plan,org,'status','-'))
    require(not state.get('halted'),'rollout halted')
    if action=='reconcile':
        intent=state.get('intent')
        require(intent in ('drain','seal','migrate','promote'),'no interrupted transition')
        actual=gate(records,plan,org,'status','-')
        scope=read(records/org/'site-plan.json',entry['digest'])
        current=actual['gate']
        if intent=='migrate':
            require(current['mode']=='sealed' and current['revision']==revision and
                    actual['schema'] in (scope['source'],scope['target']),'unknown migration outcome')
            if scope['source']!=scope['target'] and actual['schema']==scope['target']:
                state.update(phase='migrated')
        elif current['revision']==revision:
            require(current['mode']==dict(drain='accepting',seal='draining',promote='sealed')[intent],
                    'unexpected admission mode')
        else:
            require(actual.get('previous')==revision and current['mode']==dict(
                    drain='draining',seal='sealed',promote='accepting')[intent], 'unrelated transition')
            state.update(phase=TRANSITIONS[intent][1],revision=current['revision'])
            if intent=='seal':
                state['binding']=recovery(plan,scope,state['revision'])
        del state['intent']
        checkpoint(records,state)
        return state
    require(not state.get('intent'),'inspect uncertain operation before further changes')
    before,after=TRANSITIONS[action]
    require(state['phase']==before,'out of order rollout action')
    scope=read(records/org/'site-plan.json',entry['digest'])
    require(inventory_hash(records/org)==entry['files'] and
            inventory_hash(records/'release'/org)==entry['deployment'],'staged configuration changed')
    require(digest(Path(plan['candidate']['root'])/'release.json')==plan['candidate']['control'],'operator release changed')
    if action in ('drain','promote'):
        for previous,rev in state['completed'].items():
            gate(records,plan,previous,'live',rev)
    if action=='migrate':
        require(receipt and re.fullmatch('[0-9a-f]{64}',receipt),'approved recovery receipt required')
        proof=read(records/('recovery-'+org+'.json'),receipt)
        require(proof['binding']==recovery(plan,scope,revision) and str(UUID(proof['point']))==proof['point']
                and set(proof['snapshots'])=={'database','objects','workspaces','identity','secrets','configuration'}
                and all(re.fullmatch('[0-9a-f]{64}',v) for v in proof['snapshots'].values()),
                'unmatched recovery point')
        state['recovery']=dict(sha256=receipt,point=proof['point'])
    if action in ('tickets','verify','promote','finish'):
        read(records/('recovery-'+org+'.json'),state['recovery']['sha256'])
    if action=='tickets':
        state['tickets']=runner_tickets(records,plan,org,state)
    if action in ('verify','promote','finish'):
        require(token,'member token file required')
        for runner,sha in state['tickets'].items():
            read(records/('runner-'+runner+'.json'),sha)
        gate(records,plan,org,'live' if action=='finish' else 'ready',revision)
        probe(records,plan,org,token)
    if action in ('drain','seal','migrate','promote'):
        state.update(intent=action)
        checkpoint(records,state)
        result=gate(records,plan,org,'resume' if action=='promote' else action,revision)
        state.update(revision=result['revision'])
        del state['intent']
    state.update(phase=after)
    if action=='seal':
        state['binding']=recovery(plan,scope,state['revision'])
    if action=='finish':
        save(records/('completed-'+org+'.json'),dict(organization=org,revision=revision,
            plan=expected,recovery=state['recovery'],binding=state['binding'],tickets=state['tickets']))
        state['completed'][org]=revision
        state['index']+=1
        state.pop('tickets')
        state.pop('binding')
        state.pop('recovery')
        if state['index']<len(plan['order']):
            next_org=plan['order'][state['index']]
            state.update(phase='planned',revision=plan['sites'][next_org]['revision'])
    checkpoint(records,state)
    return state


def main():
    os.umask(0o077)
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['plan','halt','status','reconcile',*TRANSITIONS])
    parser.add_argument('records',type=Path)
    parser.add_argument('--spec',type=Path)
    parser.add_argument('--sha256')
    parser.add_argument('--organization')
    parser.add_argument('--token-file',type=Path)
    parser.add_argument('--receipt-sha256')
    args=parser.parse_args()
    private(args.records)
    with open(args.records/'.lock','a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if args.action=='plan':
            require(args.spec,'missing rollout specification')
            result=prepare(args.records,read(args.spec))
        else:
            require(args.sha256 and args.organization and re.fullmatch('[0-9a-f]{64}',args.sha256),'approved plan required')
            require(bool(args.token_file)==(args.action in ('verify','promote','finish')),'wrong token arguments')
            result=operate(args.records,args.sha256,args.action,args.organization,
                           token=args.token_file,receipt=args.receipt_sha256)
        print(json.dumps(result))


if __name__=='__main__':
    try:
        main()
    except (OSError,ValueError,TypeError,KeyError,subprocess.SubprocessError) as error:
        reason=str(error) if type(error) is ValueError else type(error).__name__
        print(json.dumps(dict(ok=False,reason=reason)),file=sys.stderr)
        sys.exit(1)
