import copy
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from uuid import uuid4

HERE=Path(__file__).resolve().parent
sys.path.insert(0,str(HERE))
from fleet import validate,generate,ROOT
from control import settings


def load(path):
    return json.loads(path.read_text())


class Fleet(unittest.TestCase):
    def setUp(self):
        self.plan=load(HERE/'fleet.example.json')
        self.site=self.plan['sites'][0]

    def test_domain_loss(self):
        _,report=validate(self.plan)
        self.assertEqual({r['lost'] for r in report},{None,'east','west'})
        for r in report[1:]:
            self.assertEqual((r['subscriptions'],r['apiReplicas'],r['workerProcesses'],r['executionHosts']),(100,1,1,1))
            self.assertEqual(r['slots'],self.site['minimumSlots'])
            self.assertTrue(all(v==100 for v in r['capacityPercent'].values()))

    def test_capacity_and_placement(self):
        for path,value in [
            (['execution',0,'cpu'],[32,23]),(['execution',0,'memoryMiB'],[98304,65535]),
            (['execution',0,'diskGiB'],[1024,447]),(['execution',0,'slots','grading'],0),
            (['execution',0,'slots','flex'],3),(['execution',0,'name'],'control-west'),
            (['controls',0,'address'],'10.20.2.7'),(['workers',0,'failureDomain'],'east'),
            (['controls',0,'subscriptions'],99),(['controls',0,'subscriptions'],129),
            (['dependencies','postgres','capacityPercent','east'],99),
            (['dependencies','identity','capacityPercent'],{'west':400}),
            (['dependencies','runnerIngress','addresses'],['10.20.1.2']),
            (['runnerPort'],10023),(['dns'],['10.20.2.7']),(['dns'],['10.30.1.5']),(['minimumSlots','flex'],3)
        ]:
            with self.subTest(field=path,value=value),self.assertRaises(ValueError):
                plan=copy.deepcopy(self.plan)
                obj=plan['sites'][0]
                for k in path[:-1]:
                    obj=obj[k]
                obj[path[-1]]=value
                validate(plan)
        self.plan['edges'].pop()
        with self.assertRaises(ValueError):
            validate(self.plan)

    def test_artifacts(self):
        self.addCleanup(os.umask,os.umask(0o077))
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp).resolve()
            org=self.site['edge']['organizationId']
            files=root/org
            files.mkdir()
            template=load(HERE.parent/'private/execution.example.json')
            profile={k:template[k] for k in ('organizationId','projectId','platformEpoch')}
            profile.update(principalId=str(uuid4()),budgetPolicyId=str(uuid4()))
            (files/'profile.json').write_text(json.dumps(profile))
            settings(files,load(HERE.parent/'private/site.example.json'),dict(revision='a'*40))
            platform=load(files/'workbench.json')['platform']
            generate(self.plan,root,root/'before',controls_only=True)
            self.assertFalse((root/'before'/org/'execution-west').exists())
            (files/'grading.json').write_text(json.dumps({h['name']:str(uuid4()) for h in self.site['execution']}))
            for host in self.site['execution']:
                slots=[dict(network_id=str(uuid4()),gateway_ip='10.213.0.'+str(i*4+1),
                            guest_ip='10.213.0.'+str(i*4+2),connector_port=10070+2*i,model_port=10071+2*i)
                       for i in range(7)]
                data=dict(template,slots=slots,platformId=platform['platform_id'],runnerId=str(uuid4()),
                          slotReservations={k:host['slots'][k] for k in ('interactive','trial')},
                          executionTargetId=str(uuid4()),platformOrigin='https://runner.internal.invalid:10068')
                plan=files/(host['name']+'.json')
                plan.write_text(json.dumps(data))
            release=root/'release'
            generate(self.plan,root,release)
            self.assertEqual(len(load(release/'capacity.json')),3)
            self.assertIn('10.20.1.5:10051',(release/'nginx.conf').read_text())
            base=release/org
            control=base/'control-west'
            for file in control.rglob('*'):
                if file.is_file():
                    self.assertEqual(file.read_bytes(),(root/'before'/org/'control-west'/file.relative_to(control)).read_bytes())
            runner=(control/'harniqo-saas-runner.service').read_text()
            api=(control/'harniqo-saas-api.service').read_text()
            worker=(base/'dispatch-west/harniqo-saas-dispatch.service').read_text()
            self.assertIn('apps/control-plane/main-dispatch.ts',worker)
            self.assertIn('HARNIQO_HARBOR_PYTHON=',worker)
            self.assertIn('HARNIQO_RUNNER_CA_KEY_FILE=',runner)
            self.assertEqual(load(control/'api/workbench.json')['access']['admission'],'saas')
            self.assertEqual(len(load(control/'runner/broker.keys')),4)
            for key in load(control/'runner/broker.keys'):
                self.assertIn('LoadCredential='+Path(key).name+':',runner)
            self.assertNotIn('HARNIQO_HARBOR',api)
            self.assertNotIn('TLS_KEY',worker)
            for unit in (api,worker):
                self.assertNotIn('broker.',unit)
                self.assertNotIn('runner-issuer',unit)
            self.assertNotIn('10.20.1.2',worker)
            self.assertIn('10.20.1.2',api)
            execution=base/'execution-west'
            self.assertIn('IPAddressAllow=127.0.0.1\n',(execution/'preparer-manager.conf').read_text())
            self.assertEqual(len(list(execution.glob('harniqo-model-*.service.d'))),7)
            for path in execution.glob('*.service.d/50-network.conf'):
                policy=path.read_text()
                self.assertIn('IPAddressDeny=any',policy)
                self.assertNotIn('10.30.1.5',policy) # no direct database
                if 'model-' in path.parent.name:
                    self.assertIn('192.0.2.45',policy)
                    self.assertNotIn('10.30.1.9',policy)
                else:
                    self.assertNotIn('192.0.2.45',policy)
                    self.assertIn('10.30.1.9',policy)
            if sys.platform=='linux' and shutil.which('systemd-analyze') and Path(ROOT+'/node/bin/node').is_file():
                subprocess.run(['systemd-analyze','verify','--man=no',*control.glob('*.service'),
                                *list((base/'dispatch-west').glob('*.service'))],check=True)
            with self.assertRaises(ValueError):
                generate(self.plan,root,release)
            for patch in [dict(platformId=str(uuid4())),dict(slots=data['slots'][:-1]),dict(organizationId=str(uuid4())),
                          dict(slotReservations={'interactive':1,'trial':2})]:
                plan.write_text(json.dumps({**data,**patch}))
                with self.assertRaises(ValueError):
                    generate(self.plan,root,root/'invalid')
                self.assertFalse((root/'invalid').exists())
            ref=str(uuid4())+'.1.json'
            self.site['mcp']=dict(gatewayIPs=['192.0.2.46'],consentIPs=['192.0.2.47'],projections=[ref])
            plan.write_text(json.dumps(data))
            with self.assertRaisesRegex(ValueError,'MCP gateway'):
                generate(self.plan,root,root/'mcp')
            for h in self.site['execution']:
                file=files/(h['name']+'.json')
                file.write_text(json.dumps(dict(load(file),mcpDirectory='/var/lib/harniqo-model/mcp')))
            generate(self.plan,root,root/'mcp')
            control=root/'mcp'/org/'control-east'
            api=(control/'harniqo-saas-api.service').read_text()
            self.assertIn(ref,api)
            self.assertNotIn(ref,(control/'harniqo-saas-runner.service').read_text())
            self.assertIn('192.0.2.47',api)
            self.assertNotIn('192.0.2.46',api)
            policy=(root/'mcp'/org/'execution-east/harniqo-model-1.service.d/50-network.conf').read_text()
            self.assertIn('192.0.2.46',policy)
            self.assertNotIn('192.0.2.47',policy)
            self.site['mcp']['projections']=['../operator.json']
            with self.assertRaises(ValueError):
                validate(self.plan)


if __name__=='__main__':
    unittest.main()
