"""Two-site orchestration with real fleet rendering. DB and edge tested separately."""
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

HERE=Path(__file__).resolve().parent
sys.path.insert(0,str(HERE))
import rollout
from control import settings,ROOT
from backup_job import save
from bundle import digest


def load(path):
    return json.loads(path.read_text())


def release(root,revision):
    root.mkdir()
    save(root/'package.json',load(ROOT/'package.json'))
    files=dict(format=rollout.FORMAT,revision=revision*40,node='node',pnpm_lock='pnpm',harbor_lock='lock')
    save(root/'release.json',dict(files,identity='external'))
    save(root/'runner.json',dict(files,identity='runner'))
    return dict(root=str(root),runnerManifest=str(root/'runner.json'),control=digest(root/'release.json'),
                runner=digest(root/'runner.json'))


def inputs(folder,site):
    folder.mkdir()
    template=load(HERE.parent/'private/execution.example.json')
    template.update(organizationId=site['edge']['organizationId'],platformEpoch=str(uuid4()))
    profile={k:template[k] for k in ('organizationId','projectId','platformEpoch')}
    save(folder/'profile.json',dict(profile,principalId=str(uuid4()),budgetPolicyId=str(uuid4())))
    settings(folder,load(HERE.parent/'private/site.example.json'),dict(revision='b'*40))
    config=load(folder/'workbench.json')
    config['access']['audience']='workbench-'+site['edge']['organizationId']
    save(folder/'workbench.json',config,replace=True)
    platform=config['platform']
    save(folder/'grading.json',{node['name']:str(uuid4()) for node in site['execution']})
    for node in site['execution']:
        slots=[dict(network_id=str(uuid4()),gateway_ip='10.213.0.'+str(i*4+1),
                    guest_ip='10.213.0.'+str(i*4+2),connector_port=10070+2*i,model_port=10071+2*i)
               for i in range(7)]
        save(folder/(node['name']+'.json'),dict(template,slots=slots,runnerId=str(uuid4()),
             slotReservations={k:node['slots'][k] for k in ('interactive','trial')},
             executionTargetId=str(uuid4()),platformId=platform['platform_id'],
             platformOrigin='https://'+site['runnerName']+':10068'))


class Rollout(unittest.TestCase):
    def setUp(self):
        self.addCleanup(os.umask,os.umask(0o077))
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root=Path(tmp.name).resolve()
        inventory=load(HERE/'fleet.example.json')
        second=json.loads(json.dumps(inventory['sites'][0]).replace('alpha.','beta.').replace(
            'runner.internal','second.internal'))
        second['edge']['organizationId']=str(uuid4())
        for kind in ('controls','workers','execution'):
            for node in second[kind]:
                node['name']+='-b'
                node['address']=node['address'].replace('10.20.','10.21.')
        inventory['sites'].append(second)
        save(root/'inventory.json',inventory)
        self.records=root/'records'
        for path in (self.records,root/'inputs',root/'admin'):
            path.mkdir()
        order=[]
        self.db={}
        for site in inventory['sites']:
            org=site['edge']['organizationId']
            order.append(org)
            inputs(root/'inputs'/org,site)
            (root/'admin'/org).mkdir()
            self.db[org]=dict(mode='accepting',revision=str(uuid4()))
        self.first,self.second=order
        self.lost=self.busy=self.down=False
        for name,impl in [('invoke',self.invoke),('probe',None)]:
            mock=patch.object(rollout,name,side_effect=impl)
            self.addCleanup(mock.stop)
            self.probe=mock.start()
        spec=dict(inputs=str(root/'inputs'),admin=str(root/'admin'),inventory=str(root/'inventory.json'),
                  source=release(root/'old','a'),candidate=release(root/'new','b'),order=order)
        self.sha=rollout.prepare(self.records,spec)['sha256']
        for org in order:
            runners=load(self.records/org/'site-plan.json')['runners']
            expected=load(root/'inputs'/org/'grading.json')
            self.assertEqual({key:value['slots'] for key,value in runners.items() if value['kind']=='grading'},
                             dict.fromkeys(expected.values(),1))
            self.assertEqual(len(runners),4)
            for r in runners.values():
                if r['kind']=='workspace':
                    self.assertEqual((r['pins']['interactive_reserve'],r['pins']['trial_reserve']),(2,1))

    def invoke(self,root,admin,command,*args):
        if command=='schema-plan':
            return dict(pending=[],applied=108,fingerprint='c'*64,currentFingerprint='c'*64)
        path,action,rev=args
        gate=self.db[admin.name]
        if action=='status':
            return dict(gate=gate,schema='c'*64,previous=gate.get('previous'))
        self.assertEqual(rev,gate['revision'])
        if action=='seal' and self.busy or action=='live' and self.down:
            raise ValueError('unavailable')
        if action=='tickets':
            return dict(bindings={},hosts=[dict(runnerId=k) for k,v in load(path)['runners'].items()
                                            if v['kind']=='workspace'])
        if action in ('drain','seal','resume'):
            gate.update(previous=rev,revision=str(uuid4()),
                        mode=dict(drain='draining',seal='sealed',resume='accepting')[action])
        if self.lost is True or self.lost==action:
            self.lost=False
            raise TimeoutError()
        return gate

    def step(self,action,org=None,receipt=None):
        return rollout.operate(self.records,self.sha,action,org or self.first,token='fixture',receipt=receipt)

    def proof(self,org,state):
        path=self.records/('recovery-'+org+'.json')
        save(path,dict(binding=state['binding'],point=str(uuid4()),snapshots=dict.fromkeys(
            ('database','objects','workspaces','identity','secrets','configuration'),'e'*64)),replace=True)
        return digest(path)

    def test_full_fleet_checks_grading_before_publication(self):
        root=self.records.parent
        inventory=load(root/'inventory.json')
        inputs=root/'inputs'
        grading=inputs/self.second/'grading.json'
        original=load(grading)
        key=next(iter(original))
        other=next(iter(load(inputs/self.first/'grading.json').values()))
        workspace=load(inputs/self.first/'execution-west.json')['runnerId']
        cases=[{},dict.fromkeys(original,str(uuid4())),{**original,key:other},{**original,key:workspace},
               {**original,key:'invalid'},{**original,'extra':str(uuid4())}]
        for i,invalid in enumerate(cases):
            with self.subTest(case=i):
                save(grading,invalid,replace=True)
                dest=root/f'bad-{i}'
                with self.assertRaises(ValueError):
                    rollout.fleet.generate(inventory,inputs,dest)
                self.assertFalse(dest.exists())

    def test_same_issuer_requires_independent_audiences(self):
        root=self.records.parent
        inventory=load(root/'inventory.json')
        inputs=root/'inputs'
        path=inputs/self.second/'workbench.json'
        config=load(path)
        first=load(inputs/self.first/'workbench.json')['access']
        self.assertEqual(config['access']['issuer'],first['issuer'])
        config['access']['audience']=first['audience']
        save(path,config,replace=True)
        for controls_only in (True,False):
            with self.subTest(controls_only=controls_only):
                dest=root/f'duplicate-{controls_only}'
                with self.assertRaisesRegex(ValueError,'audience'):
                    rollout.fleet.generate(inventory,inputs,dest,controls_only)
                self.assertFalse(dest.exists())
        # An audience is scoped to its issuer. Independent providers may use the same name.
        config['access'].update(issuer='https://second.example.invalid',jwksUri='https://second.example.invalid/keys')
        save(path,config,replace=True)
        rollout.fleet.generate(inventory,inputs,root/'separate-issuers',True)

    def test_rollout(self):
        with self.assertRaisesRegex(ValueError,'wrong organization'):
            self.step('drain',self.second)
        self.lost=True
        with self.assertRaises(TimeoutError):
            self.step('drain')
        self.assertEqual(self.step('reconcile')['phase'],'draining')
        self.busy=True
        with self.assertRaisesRegex(ValueError,'unavailable'):
            self.step('seal')
        self.assertEqual(self.step('reconcile')['phase'],'draining')
        self.busy=False
        sealed=self.step('seal')
        wrong=self.proof(self.first,dict(binding=dict(sealed['binding'],organization=self.second)))
        with self.assertRaisesRegex(ValueError,'unmatched'):
            self.step('migrate',receipt=wrong)
        receipt=self.proof(self.first,sealed)
        self.lost=True
        with self.assertRaises(TimeoutError):
            self.step('migrate',receipt=receipt)
        self.assertEqual(self.step('reconcile')['phase'],'sealed')
        self.step('migrate',receipt=receipt)
        with self.assertRaisesRegex(ValueError,'out of order'):
            self.step('verify')
        tickets=self.step('tickets')['tickets']
        self.assertEqual(len(tickets),2)
        for runner,sha in tickets.items():
            ticket=rollout.read(self.records/('runner-'+runner+'.json'),sha)
            self.assertEqual(ticket['seal'],sealed['revision'])
            self.assertEqual(ticket['plan'],self.sha)
        self.probe.side_effect=ValueError('entry failed')
        with self.assertRaisesRegex(ValueError,'entry failed'):
            self.step('verify')
        self.assertEqual(self.db[self.first]['mode'],'sealed')
        self.probe.side_effect=None
        self.step('verify')
        self.step('promote')
        with self.assertRaisesRegex(ValueError,'wrong organization'):
            self.step('drain',self.second)
        self.step('finish')
        self.down=True
        with self.assertRaisesRegex(ValueError,'unavailable'):
            self.step('drain',self.second)
        self.assertEqual(self.db[self.second]['mode'],'accepting')
        self.down=False
        self.step('drain',self.second)
        state=self.step('seal',self.second)
        self.step('migrate',self.second,self.proof(self.second,state))
        for action in ('tickets','verify','promote','finish'):
            state=self.step(action,self.second)
        self.assertEqual(state['phase'],'complete')
        self.assertEqual(set(state['completed']),set(self.db))

    def test_handoff_survives_interrupted_progress_write(self):
        # The handoff is already durable when progress publication fails.
        with patch.object(rollout,'checkpoint',side_effect=OSError('storage interrupted')):
            with self.assertRaisesRegex(OSError,'interrupted'):
                self.step('halt')
        handoff=load(self.records/'handoff.json')
        self.assertTrue(handoff['progress']['halted'])
        with self.assertRaisesRegex(ValueError,'halted'):
            self.step('drain')
        self.assertEqual(self.db[self.first]['mode'],'accepting')
        self.assertEqual(self.step('status')['progress'],handoff['progress'])
        self.assertEqual(self.step('halt'),handoff['progress'])
        self.assertEqual(load(self.records/'progress.json'),handoff['progress'])
        self.assertEqual(load(self.records/'handoff.json'),handoff)

    def test_halt_freezes_pending_transition_without_replaying_it(self):
        self.step('drain')
        sealed=self.step('seal')
        self.step('migrate',receipt=self.proof(self.first,sealed))
        self.step('tickets')
        self.step('verify')
        self.lost='resume'
        with self.assertRaises(TimeoutError):
            self.step('promote')
        with patch.object(rollout,'checkpoint',side_effect=OSError):
            with self.assertRaises(OSError):
                self.step('halt')
        status=self.step('status')
        self.assertTrue(status['progress']['halted'])
        self.assertEqual(status['progress']['intent'],'promote')
        self.assertEqual(status['actual']['gate']['mode'],'accepting')
        with self.assertRaisesRegex(ValueError,'halted'):
            self.step('reconcile')
        with self.assertRaisesRegex(ValueError,'wrong organization'):
            self.step('drain',self.second)
        self.assertEqual(self.db[self.second]['mode'],'accepting')
        handoff=self.records/'handoff.json'
        changed=load(handoff)
        changed['unstarted']=[]
        save(handoff,changed,replace=True)
        with self.assertRaisesRegex(ValueError,'conflicting halt handoff'):
            self.step('finish')

    def test_halt(self):
        path=self.records/'release'/self.first/'control-west/api/workbench.json'
        path.write_text('{}')
        with self.assertRaisesRegex(ValueError,'configuration changed'):
            self.step('drain')
        self.step('halt')
        self.assertEqual(load(self.records/'handoff.json')['unstarted'],[self.second])
        with self.assertRaisesRegex(ValueError,'halted'):
            self.step('drain')


if __name__=='__main__':
    unittest.main()
