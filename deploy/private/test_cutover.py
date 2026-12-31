"""File and cutover state regression. No service, admission or database changes."""
from contextlib import ExitStack
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

import backup_job
import bundle
import control
import cutover
from test_private import site
import upgrade


class Cutover(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        self.addCleanup(os.umask, os.umask(0o077))
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = Path(temp.name).resolve()
        self.records = base/'records'
        self.records.mkdir()
        stack.enter_context(patch.multiple(control, ROOT=base/'installed', ADMIN=base/'admin', UNITS=base/'units'))
        for area in (control.ROOT,control.ADMIN,control.UNITS):
            area.mkdir()
        self.organization, self.member = str(uuid4()), str(uuid4())
        cfg = site()
        self.restore = base/'restored'
        (self.restore/'config').mkdir(parents=True)
        prior = dict(runner='c'*64,identity='standalone', platform=str(uuid4()), epoch=str(uuid4()), revision='a'*40,
                     seal=dict(revision=str(uuid4()), system='1234'), point='before', snapshot='d'*64)
        control.write(control.ROOT/'release.json', prior)
        prior['control'] = bundle.digest(control.ROOT/'release.json')
        control.write(control.ADMIN/'site.json', cfg)
        control.write(control.ADMIN/'workbench.json', dict(access=dict(organizationId=self.organization),
                      platform=dict(platform_id=prior['platform'], platform_epoch=prior['epoch'],
                                    build_id=prior['revision'], software_version='0.1.0')))
        control.write(control.ADMIN/'deployment.json', dict(site=cfg,revision=prior['revision'],root=str(control.ROOT)))
        for name,data in control.unit_files(cfg).items():
            control.write(control.UNITS/name, data)
        self.target = dict(runner='d'*64,revision='b'*40, schema='e'*64)
        artifact = base/'candidate'
        control.write(artifact,self.target)
        self.target['control'] = bundle.digest(artifact)
        def install(spec,target,root,records):
            root.mkdir()
            control.write(root/'release.json',artifact.read_bytes())
            control.write(root/'package.json',dict(version='0.1.1'))
        backup_job.save(self.records/'plan.json', dict(format=upgrade.FORMAT, rollback=prior, candidate=self.target))
        self.sha = bundle.digest(self.records/'plan.json')
        self.system = stack.enter_context(patch.object(cutover,'system'))
        self.probe = stack.enter_context(patch.object(cutover,'probe'))
        stack.enter_context(patch.object(cutover,'install',side_effect=install))
        stack.enter_context(patch.object(cutover.coordinate,'maintenance'))
        stack.enter_context(patch.object(cutover.pg,'sources',return_value={'database':'db'}))
        self.gate = stack.enter_context(patch.object(cutover.coordinate,'upgrade_seal',return_value=dict(
            revision=prior['seal']['revision'], system='1234', schema=self.target['schema'])))
        stack.enter_context(patch.object(upgrade,'stationary'))
        self.check = stack.enter_context(patch.object(upgrade,'operate',return_value=dict(status='target_schema')))
        self.resume = stack.enter_context(patch.object(upgrade,'invoke',return_value=dict(mode='accepting',revision=str(uuid4()))))
        self.revision = prior['seal']['revision']
        self.runner = str(uuid4())
        registration = dict(runnerId=self.runner,platformEpoch=prior['epoch'])
        self.roster = dict(build=self.target['revision'],revision=self.revision,hosts=[registration])
        self.resume.return_value['roster'] = self.roster
        stack.enter_context(patch.object(bundle,'run',return_value='inactive'))
        stack.enter_context(patch.object(cutover.recovery_plan,'catalog',return_value={}))
        control.write(self.restore/'config/recovery-nodes.json',dict(point='before',runners=[self.runner]))
        control.write(self.restore/'config/workspace-bindings.json',{})

    def do(self,action):
        return cutover.operate(action,dict(restoredPoint=str(self.restore)),self.records,self.sha,principal=self.member,token=b'fixture')

    def test_promotion(self):
        stage = self.do('stage')
        self.assertEqual(stage['phase'],'preview')
        self.assertIn(stage['root'],(control.UNITS/control.API).read_text())
        self.assertEqual(cutover.private_json('workbench.json')['canaryMember'],self.organization+'/'+self.member)
        self.assertNotIn(control.RUNNER,[arg for c in self.system.call_args_list for arg in c.args if c.args[0]=='start'])
        with self.assertRaisesRegex(ValueError,'verify'):
            self.do('promote')
        self.do('verify')
        self.do('runners')
        self.assertTrue((self.records/('runner-'+self.runner+'.json')).is_file())
        self.assertEqual(self.do('promote')['phase'],'promoted')
        cfg = cutover.private_json('workbench.json')
        self.assertNotIn('canaryMember',cfg)
        self.assertEqual(cfg['platform']['software_version'],'0.1.1')
        self.assertEqual([c.args[1] for c in self.probe.call_args_list],['live','live','canary','live','canary','live','canary','live','promote'])
        self.resume.assert_called_with(Path(stage['root']),'runner-cutover','resume',self.revision,self.records/'runner-roster.json')
        with self.assertRaises(ValueError):
            self.do('abort')

    def test_incomplete_cohort_or_changed_roster(self):
        self.do('stage')
        self.do('verify')
        with self.assertRaisesRegex(ValueError,'stage runners'):
            self.do('promote')
        hosts = self.roster.pop('hosts')
        self.roster['hosts'] = []
        with self.assertRaisesRegex(ValueError,'cohort'):
            self.do('runners')
        self.roster['hosts'] = hosts
        self.do('runners')
        (self.records/'runner-roster.json').write_text('{}')
        with self.assertRaisesRegex(ValueError,'roster changed'):
            self.do('promote')
        self.assertEqual(self.do('abort')['phase'],'restore_required')

    def test_refuse_source_schema_or_unit_drift(self):
        self.check.return_value = dict(status='source_schema')
        with self.assertRaisesRegex(ValueError,'incomplete'):
            self.do('stage')
        self.check.return_value = dict(status='unchanged_schema')
        (control.UNITS/control.RUNNER).write_text('other')
        with self.assertRaisesRegex(ValueError,'unit changed'):
            self.do('stage')
        self.system.assert_not_called()

    def test_probe_failure_abort_and_recheck(self):
        self.do('stage')
        self.do('verify')
        self.do('runners')
        def fail(root,mode,token=None):
            if mode=='promote':
                raise ValueError('runner probe')
        self.probe.side_effect = fail
        with self.assertRaisesRegex(ValueError,'runner probe'):
            self.do('promote')
        self.assertEqual(self.resume.call_args.args[2],'ready')
        self.assertEqual(self.system.call_args.args[:2],('disable','--now'))
        self.check.side_effect = ValueError('wrong snapshot')
        with self.assertRaisesRegex(ValueError,'wrong snapshot'):
            self.do('abort')
        self.check.side_effect = None
        self.assertEqual(self.do('abort')['point'],'before')
        self.assertEqual(self.check.call_args.args[0],'rollback-check')

    def test_lost_resume_ack_never_stops_reopened_site(self):
        self.do('stage')
        self.do('verify')
        self.do('runners')
        def lost(root,cmd,action,*args):
            if action=='resume':
                raise TimeoutError()
        self.resume.side_effect = lost
        with self.assertRaises(TimeoutError):
            self.do('promote')
        self.system.reset_mock()
        self.gate.side_effect = ValueError('not sealed')
        with self.assertRaisesRegex(ValueError,'not sealed'):
            self.do('abort')
        self.system.assert_not_called()
        self.resume.side_effect = None
        result = self.do('status')
        self.assertEqual((result['phase'],result['mode']),('opening','accepting'))
        self.assertEqual(self.resume.call_args.args[1:],('intake','status'))

    def test_config_changed_and_abort(self):
        self.do('stage')
        (control.ADMIN/'workbench.json').write_text('{}')
        with self.assertRaisesRegex(ValueError,'configuration changed'):
            self.do('verify')
        self.assertEqual(self.do('abort')['phase'],'restore_required')
        self.resume.assert_not_called()


if __name__=='__main__':
    unittest.main()
