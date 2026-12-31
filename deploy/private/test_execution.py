"""Offline contract checks. No system accounts, network, service or hypervisor required."""
import json
import os
from pathlib import Path
from hashlib import sha256
from types import SimpleNamespace
import subprocess
import shutil
import sys
import tempfile
import unittest
import xml.etree.ElementTree as ET

from execution import service_units, render, read_plan, validate, write, tls_pair, ROOT, ROLES
from control import settings
from gateway import identity
from runner_cutover import match, unit_choices, unit_file, RUNNER


def load(file):
    return json.loads(file.read_text())


class Execution(unittest.TestCase):
    def setUp(self):
        self.addCleanup(os.umask,os.umask(0o077))
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.source=Path(tmp.name).resolve()
        self.stage=self.source/'out'
        self.stage.mkdir()
        self.plan=load(ROOT/'deploy/private/execution.example.json')
        self.users={role:SimpleNamespace(pw_uid=20000+i+os.getuid(),pw_gid=21000+i,pw_name=self.plan['accounts'][role])
                    for i,role in enumerate(ROLES)}
        for role in ['provisioner','model_gateway']:
            write(self.source/(role+'.database-url'),
                  ('postgresql://harniqo_'+role+':test@127.0.0.1:10052/harniqo').encode())
        write(self.source/'broker.key',os.urandom(32))
        write(self.source/'enrollment.token',b'A'*43+b'\n')

    def render(self, digest=None):
        local=self.plan.copy()
        if digest:
            for key in ('runnerId','platformOrigin','platformId','platformEpoch','organizationId','projectId','executionTargetId'):
                del local[key]
        write(self.source/'plan.json',local)
        plan,credentials=read_plan(self.source,'a'*40,digest)
        self.assertEqual(plan,self.plan)
        render(self.source,self.stage,self.stage,plan,self.users,'a'*40,credentials)

    def issue(self, external=False):
        # Control configuration through to the operator writer. Only SQL is substituted.
        (self.source/'enrollment.token').unlink()
        site=load(ROOT/'deploy/private/site.example.json')
        if external:
            site['identity']=load(ROOT/'deploy/private/external.example.json')
            site['httpPort']=None
        profile={k:self.plan[k] for k in ('organizationId','projectId','platformEpoch')}
        write(self.source/'profile.json',dict(**profile,principalId='fixture',budgetPolicyId='fixture'))
        settings(self.source,site,dict(revision='a'*40))
        self.plan['platformId']=load(self.source/'workbench.json')['platform']['platform_id']
        result=subprocess.run(['node','--input-type=module','-e',r"""
          import assert from 'node:assert/strict';
          import {randomUUID,createHash} from 'node:crypto';
          import {readFileSync} from 'node:fs';
          import {manageRunner} from './deploy/workbench/runner-registration.mjs';
          const plan=JSON.parse(readFileSync(0)),dir=process.argv[1],file=dir+'/enrollment.json';
          const args=[plan.organizationId,plan.projectId,plan.executionTargetId,randomUUID(),plan.platformEpoch,'2',file];
          let calls=0,digest;
          const client={query:async(sql,values)=>{
            calls++;
            assert.match(sql,/INSERT INTO harniqo.runner_registrations/);
            assert.deepEqual(values.slice(0,6),[...args.slice(0,5),2]);
            digest=values[6];
            return {rows:[{runner_id:plan.runnerId,token_expires_at:new Date(Date.now()+300000)}]};
          }};
          const issue=a=>manageRunner(client,'runner-enroll-private',a,dir);
          for(const i of [0,4,5]) await assert.rejects(issue(args.with(i,i===5?'51':randomUUID())));
          assert.equal(calls,0);
          const receipt=await issue(args);
          const issued=JSON.parse(readFileSync(file));
          assert.equal(createHash('sha256').update(issued.token).digest('hex'),digest);
          assert.deepEqual(Object.keys(receipt).sort(),['enrollmentSha256','expiresAt','runnerId']);
          console.log(JSON.stringify(receipt));
        """,str(self.source)],cwd=ROOT,input=json.dumps(self.plan),text=True,capture_output=True)
        self.assertEqual(result.returncode,0,result.stderr)
        return json.loads(result.stdout)['enrollmentSha256']

    def test_private_handoff(self):
        write(self.source/'trust.pem',b'fixture trust')
        digest=self.issue(external=True)
        source=self.source
        ticket=source/'enrollment.json'
        self.assertEqual(ticket.stat().st_mode & 0o777,0o600)
        write(source/'plan.json',self.plan)
        def read():
            return read_plan(source,'a'*40,digest)
        self.assertEqual(read()[0],self.plan)
        for wrong in [None,'0'*64]:
            with self.assertRaises(ValueError):
                read_plan(source,'a'*40,wrong)
        with self.assertRaises(ValueError):
            read_plan(source,'b'*40,digest)
        for key in ('platformOrigin','platformId','runnerId','organizationId','projectId','executionTargetId','platformEpoch','slots'):
            (source/'plan.json').write_text(json.dumps({**self.plan,key:self.plan['slots'][:1] if key=='slots' else 'other'}))
            with self.subTest(key=key),self.assertRaises(ValueError):
                read()
        (source/'plan.json').write_text(json.dumps(self.plan))
        for name in ('trust.pem','broker.key'):
            previous=(source/name).read_bytes()
            (source/name).write_bytes(os.urandom(32))
            with self.subTest(name=name),self.assertRaises(ValueError):
                read()
            (source/name).write_bytes(previous)
        write(source/'enrollment.token',b'A'*43)
        with self.assertRaises(ValueError):
            read()
        (source/'enrollment.token').unlink()
        old=load(ticket)
        old['expiresAt']='2020-01-01T00:00:00.000Z'
        ticket.write_text(json.dumps(old))
        with self.assertRaisesRegex(ValueError,'expired'):
            read_plan(source,'a'*40,sha256(ticket.read_bytes()).hexdigest())

    def test_legacy_ticket(self):
        write(self.source/'plan.json',self.plan)
        write(self.source/'trust.pem',b'fixture trust')
        plan,credentials=read_plan(self.source,'a'*40,None)
        self.assertEqual(plan,self.plan)
        self.assertTrue(credentials.token==b'A'*43+b'\n')
        with self.assertRaises(ValueError):
            read_plan(self.source,'a'*40,'0'*64)

    def test_storage_failure_requires_recovery_before_automatic_restart(self):
        old=service_units(self.plan,self.users,self.stage)
        prior=service_units(self.plan,self.users,self.stage,installed=True)
        new=service_units(self.plan,self.users,self.stage,root=Path('/opt/candidate'),installed=True)
        rule=b'RestartPreventExitStatus=73\n'
        for name in new:
            self.assertEqual(rule in new[name],name==RUNNER)
            choices=unit_choices(name,old,prior,new)
            self.assertEqual(choices[-1],new[name])
            for version in (old,prior):
                self.assertIn(version[name].replace(rule,b''),choices)
            self.assertNotIn(new[name].replace(b'RestartSec=5',b'RestartSec=1'),choices)

    def test_invalid_plan(self):
        for field in self.plan['slots'][0]:
            with self.subTest(field=field):
                a,b=self.plan['slots']
                with self.assertRaises(ValueError):
                    validate(dict(self.plan,slots=[a,{**b,field:a[field]}]))
        for patch in [dict(platformOrigin='http://example.invalid:10068'),dict(routes=[]),
                      dict(routes=self.plan['routes']*2),dict(slots=[]),dict(recoveryGeneration=0)]:
            with self.assertRaises(ValueError):
                validate({**self.plan,**patch})

    def test_reservations(self):
        validate(self.plan)
        for limits in [None,{},dict(interactive=True,trial=0),dict(interactive=1,trial=-1),
                       dict(interactive=1,trial=2),dict(interactive=1,trial=0,extra=1)]:
            with self.assertRaisesRegex(ValueError,'reservations'):
                validate(dict(self.plan,slotReservations=limits))

    def test_swapped_role(self):
        write(self.source/'trust.pem',b'fixture trust')
        (self.source/'model_gateway.database-url').write_bytes((self.source/'provisioner.database-url').read_bytes())
        with self.assertRaisesRegex(ValueError,'wrong database role'):
            self.render()

    def test_consumers(self):
        _,_,trust=tls_pair(self.source,'trust')
        write(self.source/'trust.pem',trust)
        folder=self.source/'client'
        fingerprint=identity(folder)
        route=self.plan['routes'][0]
        ref=folder/'route.binding.json'
        route['providerGrantFile']=str(ref)
        org,project,runner=[self.plan[k] for k in ('organizationId','projectId','runnerId')]
        path='/'.join(['secret/data/harniqo/models',org,project,route['endpointRef'],route['secretRef'],fingerprint])
        binding=dict(kind='harniqo.openbao.gateway.v1',organizationId=org,projectId=project,
                     endpointRef=route['endpointRef'],secretRef=route['secretRef'],providerBase=route['providerBase'],
                     ca=trust.decode(),origin='https://localhost:10091',fingerprint=fingerprint,
                     binding=sha256(path.encode()).hexdigest())
        write(ref,binding)
        self.plan['mcpDirectory']=str(self.source/'mcp')
        self.plan['slotReservations']=dict(interactive=1,trial=1)
        self.render(self.issue())
        operator=self.stage/'operator'
        self.assertEqual(load(operator/'plan.json'),self.plan)
        self.assertTrue((self.stage/'runner/enrollment.token').read_text().strip()==load(self.source/'enrollment.json')['token'])
        reg=load(operator/'registration.json')
        self.assertEqual(reg['issuer_id'],sha256((self.source/'broker.key').read_bytes()).hexdigest())
        self.assertEqual(reg['slots'],2)
        self.assertEqual((reg['interactive_reserve'],reg['trial_reserve']),(1,1))
        self.assertEqual(reg['runner_id'],runner)
        prep,supervisor,gateway=[self.stage/role for role in ROLES]
        self.assertEqual({f.name for f in supervisor.iterdir()},
                         {'config.json','state','enrollment.token','trust.pem','controller.pem','controller.key'})
        self.assertFalse((gateway/'broker.key').exists())
        self.assertFalse((prep/'controller.key').exists())
        self.assertEqual((prep/'controller.pem').read_bytes(),(supervisor/'controller.pem').read_bytes())
        slots=load(supervisor/'config.json')['managedWorkspaces']['slots']
        for i,slot in enumerate(slots,1):
            name='slot-'+str(i)
            model=load(gateway/(name+'.json'))
            self.assertEqual(model['directory'],slot['directory'])
            self.assertEqual(model['mcpDirectory'],str(self.source/'mcp'))
            self.assertEqual(model['statusFile'],slot['statusFile'])
            self.assertEqual(model['networkId'],slot['networkId'])
            self.assertEqual((prep/(name+'.master')).read_bytes(),Path(model['modelKeyFile']).read_bytes())
            self.assertEqual((prep/(name+'.ca')).read_bytes(),Path(model['caFile']).read_bytes())
            for kind in ['network','nwfilter']:
                xml=ET.parse(operator/(name+'.'+kind+'.xml'))
                self.assertEqual(xml.findtext('uuid'),slot['networkId'])
        host={k:self.plan[k] for k in ('runnerId','organizationId','projectId','executionTargetId','platformEpoch')}
        ticket=dict(format='harniqo.runner.cutover.v1',plan='b'*64,platform=self.plan['platformId'],
                    host=dict(host,pins=dict(reg,model_limits={})),bindings={})
        match(ticket,self.plan,reg)
        with self.assertRaises(ValueError):
            match(ticket,dict(self.plan,slotReservations=dict(interactive=0,trial=1)),reg)
        with self.assertRaises(ValueError):
            match(ticket,dict(self.plan,executionTargetId=project),reg)
        with self.assertRaises(ValueError):
            match(ticket,self.plan,dict(reg,recovery_generation=2))
        with self.assertRaises(ValueError):
            match(dict(ticket,bindings={'x':dict(workspace_id='x',runner_id=project)}),self.plan,reg)
        original=service_units(self.plan,self.users,self.stage)
        updated=service_units(self.plan,self.users,self.stage,root=Path('/opt/candidate'),installed=True)
        self.assertIn(b' --installed',updated[RUNNER])
        for name,content in original.items():
            self.assertEqual((operator/name).read_bytes(),content)
            self.assertIn(b'WorkingDirectory=/opt/candidate',updated[name])
            self.assertIn(b'ExecStart=/opt/candidate/node/bin/node',updated[name])
            target=self.source/name
            target.write_bytes(content)
            unit_file(target,[content,updated[name]],publish=True)
            self.assertEqual(target.read_bytes(),updated[name])
            target.write_bytes(b'drift')
            with self.assertRaises(ValueError):
                unit_file(target,[content,updated[name]],publish=True)
        units=list(operator.glob('*.service'))
        self.assertEqual(len(units),4)
        if sys.platform=='linux' and shutil.which('systemd-analyze') and (ROOT/'node/bin/node').is_file():
            subprocess.run(['systemd-analyze','verify','--man=no',*units],check=True)
        for path in self.stage.rglob('*'):
            if path.is_file():
                self.assertEqual(path.stat().st_mode & 0o777,0o600)
        subprocess.run(['node','apps/runner/supervisor/service.mjs',supervisor/'config.json','--check-install','execution'],
                       cwd=ROOT,check=True)
        fingerprints=load(operator/'fingerprints.json')
        def check(role,ok=True):
            result=subprocess.run(['node','deploy/private/check-execution.mjs',role,self.stage/role,'2',org,project,runner],
                                  cwd=ROOT,capture_output=True,input=json.dumps(fingerprints[role]).encode())
            self.assertEqual(result.returncode==0,ok,result.stderr)
        check('runner')
        # After initial registration the one-use token is unnecessary. The
        # candidate must open the original database, with its exclusive lock.
        (supervisor/'enrollment.token').unlink()
        subprocess.run(['node','--input-type=module','-e',r"""
          import assert from 'node:assert/strict';
          import {readFileSync,existsSync} from 'node:fs';
          import {checkUpgrade} from './apps/runner/supervisor/service.mjs';
          import {openState} from './apps/runner/supervisor/state.mjs';
          const c=JSON.parse(readFileSync(process.argv[1]));
          const folder=c.stateDirectory;
          const scope=JSON.stringify([c.platformOrigin,c.platformId,c.platformEpoch,c.organizationId,c.projectId,c.executionTargetId]);
          await assert.rejects(checkUpgrade(c));
          assert(!existsSync(folder+'/supervisor.sqlite'));
          let db=await openState(folder,scope);
          db.save('identity',{runner_id:c.managedWorkspaces.runnerId});
          await assert.rejects(checkUpgrade(c));
          db.accept({id:'unfinished'});
          db.close();
          await assert.rejects(checkUpgrade(c),/runner_not_drained/);
          db=await openState(folder,scope,true);
          db.release('unfinished');
          db.save('claim',{request_id:'preserve'});
          db.close();
          await checkUpgrade(c);
          await assert.rejects(checkUpgrade({...c,platformEpoch:c.platformId}),/supervisor_scope_changed/);
          db=await openState(folder,scope,true);
          assert.equal(db.value('claim').request_id,'preserve');
          db.save('identity',{runner_id:c.platformId});
          db.close();
          await assert.rejects(checkUpgrade(c),/unexpected_runner_identity/);
        """,supervisor/'config.json'],cwd=ROOT,check=True)
        check('preparer')
        check('gateway')
        ref.write_text(json.dumps(dict(binding,projectId=org)))
        check('gateway',False)
        ref.write_text(json.dumps(binding))
        (prep/'slot-2.master').write_bytes(os.urandom(32))
        check('preparer',False)
        (gateway/'slot-2.key').write_bytes((gateway/'slot-1.key').read_bytes())
        fingerprints['gateway']['slot-2.key']=sha256((gateway/'slot-2.key').read_bytes()).hexdigest()
        check('gateway',False)


if __name__=='__main__':
    unittest.main()
