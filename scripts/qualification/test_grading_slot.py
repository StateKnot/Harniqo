"""Development checks of the frozen seed and descriptor handoff. No KVM or systemd."""
from hashlib import sha256
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from scripts.deploy import grading_slot as grading


class GradingSlotTests(unittest.TestCase):
    def setUp(self):
        self.rid = str(uuid.uuid4())
        folder = '/srv/design/images/vm/instances/' + self.rid
        self.spec = dict(schema_version=1, broker_identity=dict(uid=10021, gid=10021),
                         state_dir='/var/lib/grade', images_root='/srv/design/images',
                         channel_root='/run/grade', ipc_directory='/run/grading-ipc',
                         issuer_key_file='/var/lib/grade/issuer', journal_key_file='/var/lib/grade/journal',
                         lease=dict(max_seconds=130, max_clock_skew_seconds=5),
                         templates=[dict(template_id='grade1', resource_id=self.rid, name='grade1',
                                         resource_profile=grading.broker.LIMITED_PROFILE,
                                         disk=folder+'/active.raw', seed=folder+'/seed.iso',
                                         source_base_sha256='d'*64, channel='/run/grade/grade1', console='/run/grade/serial1')],
                         peers=[dict(uid=10022, gid=10022, resources=[dict(
                             organization_id=str(uuid.uuid4()), workspace_id=str(uuid.uuid4()),
                             resource_id=self.rid, operations=['ensure','observe','revoke'])])])

    def units(self):
        return grading.units(grading.service.parse_configuration(json.dumps(self.spec).encode()))

    def test_offline_seed_only_waits_for_loopback(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(grading, 'command') as command:
            grading.build_seed(Path(directory), self.rid, os.urandom(32), 'builtin')
            args = command.call_args.args[0]
            self.assertEqual(args[0], 'cloud-localds')
            network = command.call_args.kwargs['cwd']/args[args.index('--network-config') + 1]
            self.assertEqual(json.loads(network.read_bytes()), {
                'version': 2, 'ethernets': {'lo': {'addresses': ['127.0.0.1/8', '::1/128']}}
            })

    def test_secret_is_unique_to_guest_and_only_program_is_pinned(self):
        key = os.urandom(32)
        seed = grading.seed(self.rid, key)
        data = json.loads(seed.split(b'\n',1)[1])
        files = {Path(item['path']).name:item for item in data['write_files']}
        self.assertEqual(set(files), {'binding.json','guest.py','verifier.py'})
        self.assertEqual(files['binding.json']['permissions'], '0600')
        self.assertEqual(json.loads(files['binding.json']['content'])['key'],key.hex())
        self.assertEqual(sha256(files['verifier.py']['content'].encode()).hexdigest(),grading.PROGRAM)
        self.assertEqual(data['runcmd'][0][1:4],['-I','-B','-S'])
        self.assertNotIn(key.hex(),json.dumps(self.units()))

    def test_code_profile_matches_migration(self):
        data = json.loads(grading.seed(self.rid,os.urandom(32),'code').split(b'\n',1)[1])
        files = {Path(item['path']).name:item['content'] for item in data['write_files']}
        digest = sha256(files['verifier.py'].encode()).hexdigest()
        self.assertEqual(digest,json.loads(files['binding.json'])['program_sha256'])
        sql = (grading.ROOT/'apps/control-plane/workbench-store/095-code-verification.sql').read_text()
        self.assertIn(f"'{grading.CODE_REVISION}','{digest}'",sql)
        self.assertIn(grading.CODE_REVISION,files['verifier.py'])

    def test_judge_seed_matches_immutable_revision(self):
        data = json.loads(grading.seed(self.rid,os.urandom(32),'judge').split(b'\n',1)[1])
        files = {Path(item['path']).name:item['content'] for item in data['write_files']}
        digest = sha256(files['verifier.py'].encode()).hexdigest()
        self.assertEqual(digest,json.loads(files['binding.json'])['program_sha256'])
        sql = (grading.ROOT/'apps/control-plane/workbench-store/097-judge-verification.sql').read_text()
        self.assertIn(f"'{grading.JUDGE_REVISION}','{digest}'",sql)
        self.assertIn(grading.JUDGE_REVISION,files['verifier.py'])
        self.assertNotIn('--no-sandbox',files['verifier.py'])

    def test_browser_seed_matches_immutable_revision(self):
        data = json.loads(grading.seed(self.rid,os.urandom(32),'browser').split(b'\n',1)[1])
        files = {Path(item['path']).name:item['content'] for item in data['write_files']}
        digest = sha256(files['verifier.py'].encode()).hexdigest()
        self.assertEqual(digest,json.loads(files['binding.json'])['program_sha256'])
        sql = (grading.ROOT/'apps/control-plane/workbench-store/096-browser-verification.sql').read_text()
        self.assertIn(f"'{grading.BROWSER_REVISION}','{digest}'",sql)
        self.assertIn(grading.BROWSER_REVISION,files['verifier.py'])
        self.assertNotIn('--no-sandbox',files['verifier.py'])

    def test_units_match_template_and_reject_workspace_or_unsafe_paths(self):
        files=self.units()
        self.assertIn('RestartPreventExitStatus=73\n',files[grading.UNIT])
        self.assertEqual(len(files),3)
        for name in ('grade','console'):
            unit='harniqo-'+name+'-'+self.rid+'.socket'
            self.assertIn(unit,files[grading.UNIT])
            self.assertIn('FileDescriptorName='+name+'-'+self.rid+'\n',files[unit])
        template=self.spec['templates'][0]
        for field,value in [('channel','/run/grade/unsafe%h'),('resource_profile',grading.broker.LEGACY_PROFILE),
                            ('disk','/srv/design/images/other.raw')]:
            old=template[field]
            template[field]=value
            with self.assertRaises(ValueError):
                self.units()
            template[field]=old

    def test_broker_owned_cohort_stays_under_instances(self):
        root='/srv/design/images/vm/instances/grading-1'
        self.spec['images_root']=root
        for key,name in [('disk','active.raw'),('seed','seed.iso')]:
            self.spec['templates'][0][key]=root+'/'+self.rid+'/'+name
        self.assertEqual(len(self.units()),3)
        self.spec['images_root']='/srv/design'
        with self.assertRaises(ValueError):
            self.units()

    def test_inherited_sockets_can_receive_in_reverse_descriptor_order(self):
        script = """
import {listenForGuests} from './apps/runner/supervisor/grading-channel.mjs';
import {connect} from 'node:net';
import assert from 'node:assert/strict';
import {once} from 'node:events';
const [rid,consolePath,path]=process.argv.slice(1);
const slot={resource_id:rid};
const channels=await listenForGuests([slot],{LISTEN_PID:String(process.pid),LISTEN_FDS:'2',
  LISTEN_FDNAMES:'console-'+rid+':grade-'+rid});
const signal=AbortSignal.timeout(3000);
const armed=channels.arm(slot,signal);
const serial=connect(consolePath), grade=connect(path);
serial.write('console');
grade.write('private');
const socket=await armed.promise;
assert.ok(socket);
assert.equal((await once(socket,'data',{signal}))[0].toString(),'private');
channels.close();
serial.destroy();
grade.destroy();
"""
        bootstrap = """
import os,sys
a,b=[os.dup(int(x)) for x in sys.argv[1:3]]
os.dup2(a,3,inheritable=True)
os.dup2(b,4,inheritable=True)
os.execvp('node',['node','--input-type=module','-e',*sys.argv[3:]])
"""
        with tempfile.TemporaryDirectory(dir='/tmp') as root:
            with socket.socket(socket.AF_UNIX) as console, socket.socket(socket.AF_UNIX) as channel:
                for listener, name in [(console,'c'),(channel,'g')]:
                    listener.bind(root+'/'+name)
                    listener.listen(1)
                fds=(console.fileno(),channel.fileno())
                subprocess.run([sys.executable,'-B','-c',bootstrap,*map(str,fds),script,self.rid,root+'/c',root+'/g'],
                               pass_fds=fds,check=True,cwd=ROOT,timeout=8)


if __name__=='__main__':
    unittest.main()
