"""M2-02 release and image admission checks. No VM or provider invocation."""
import hashlib
import json
import os
import sys
from types import SimpleNamespace
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import Mock
import xml.etree.ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.deploy import workspace_vm_base as base, workspace_vm_slot as slot


class WorkspacePair(unittest.TestCase):
    def test_disposable_pair_is_connected_only_to_its_peer(self):
        from scripts.qualification import workspace_pair as pair
        for role, ports in [('guest',pair.PORTS),('peer',pair.PORTS[::-1])]:
            root = ET.fromstring(pair.xml(Path('/fixture'),role,'52:54:00:00:11:22'))
            devices = root.find('devices')
            self.assertEqual(set(d.tag for d in devices),{'interface','disk'})
            [nic] = devices.findall('interface')
            self.assertEqual(nic.get('type'),'udp')
            for path, port in zip(['source/local','source'],ports):
                self.assertEqual(nic.find(path).attrib,dict(address='127.0.0.1',port=str(port)))
            mounts = {d.find('target').get('dev'):(Path(d.find('source').get('file')).name,
                      d.find('readonly') is not None) for d in devices.findall('disk')}
            self.assertEqual(mounts,{'vda':('workspace.raw',False),'sda':('seed.iso',True)}
                             if role=='guest' else {'vda':('peer.raw',False),'sda':('peer.iso',True),'vdb':('report',False)})

    def test_qualification_rejects_a_reply_without_the_expected_execution_and_stop(self):
        from scripts.qualification.workspace_pair import validate_result
        expected = dict(finished=True,passed=True,toolRead=True,foreignDenied=True,receiptRecovered=True,
                        replyMatched=True,writerExited=True,phase='done',status='completed',requests=2,steps=1,
                        foreignInputDenied=True,conflictingReplayDenied=True,resumedAt=17)
        validate_result(expected)
        validate_result(dict(expected,deniedDiscovery=11))
        for key in expected:
            with self.subTest(missing=key), self.assertRaises(ValueError):
                validate_result({k:v for k,v in expected.items() if k!=key})
        for change in [dict(resumedAt=0),dict(resumedAt=17.0),dict(foreignInputDenied=False),
                       dict(conflictingReplayDenied=False),dict(steps=True),dict(requests=3),dict(requests=2.0),dict(status='failed'),
                       dict(providerFailure='request'),dict(rejected={'post_other':1}),
                       dict(deniedDiscovery=12),dict(deniedDiscovery=-1),dict(deniedDiscovery=True)]:
            with self.assertRaises(ValueError):
                validate_result(dict(expected,**change))


class WorkspaceBase(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.images = self.root / 'images'
        self.images.mkdir(mode=0o700)

    def test_release_runs_the_actual_guest_modules_outside_the_checkout(self):
        path = self.root / 'release.tar'
        receipt = base.release(path)
        with tarfile.open(path) as archive:
            names = [item.name for item in archive if item.isfile()]
            self.assertTrue(all(item.isfile() for item in archive))
            self.assertFalse(any('/.private/' in name or 'node_modules' in name or '.test.' in name for name in names))
            self.assertIn('apps/runner/hermes-connector/deadline-main.ts', names)
            self.assertIn('deploy/qualification/hermes/entrypoint.py', names)
            archive.extractall(self.root, filter='data')
        self.assertRegex(receipt['source_commit'], '^[a-f0-9]{40}$')
        self.assertEqual(receipt['sha256'], hashlib.sha256(path.read_bytes()).hexdigest())
        self.assertEqual(receipt['adapter_sha256'], hashlib.sha256(
            (self.root / 'packages/adapters/hermes/adapter.ts').read_bytes()).hexdigest())
        subprocess.run(['node', '--input-type=module', '-e',
                        "import './deploy/runner/workspace-guest.mjs';"
                        "import './apps/runner/hermes-connector/index.ts';"
                        "import './apps/runner/hermes-connector/persistent.ts';"],
                       cwd=self.root, check=True, timeout=12)

        # Exercise module resolution in the actual service entrypoint too.
        # An empty guest must reach config validation before refusing startup.
        result = subprocess.run(['node', 'apps/runner/hermes-connector/main.ts'], cwd=self.root,
                                env={'PATH': os.environ['PATH']},
                                capture_output=True, text=True, timeout=12)
        self.assertEqual(result.returncode, 1)
        self.assertIn('Harniqo connector startup failed.', result.stderr)

    def test_no_publication_on_incomplete_shutdown_or_a_different_loaded_image(self):
        expected = {'image_id':'sha256:'+'1'*64, 'docker_version':'29.9.0','payload_sha256':'3'*64}
        receipt = self.root / 'result'
        receipt.write_bytes(bytes(512))
        with self.assertRaises(ValueError):
            base.read_receipt(receipt, expected)
        known = dict(expected, status='sealed', node='v24.22.1', kernel='6.8.0-100-generic',
                     data_bytes=8589934592, packages_sha256='2'*64, profile='workspace-raw16g-q35-v1')
        for change in ({'status':'install'}, {'image_id':'sha256:'+'8'*64}, {'data_bytes':10737418240},
                       {'payload_sha256':'4'*64}, {'docker_version':'unverified'}, {'node':'v23.4.0'}):
            receipt.write_bytes(json.dumps(dict(known,**change)).encode()+bytes(512))
            with self.assertRaises(ValueError):
                base.read_receipt(receipt, expected)
        receipt.write_bytes(json.dumps(known).encode()+bytes(512))
        self.assertEqual(base.read_receipt(receipt,expected),known)

    def test_offline_payload_rejects_drift_and_excludes_unrelated_files(self):
        engine = self.root / 'engine'
        engine.write_bytes(b'engine')
        companion = self.root / 'private'
        companion.write_bytes(b'private')
        target = self.root / 'payload'
        inputs = {'engine.tgz':(engine, hashlib.sha256(b'engine').hexdigest(), 1024)}
        record = base.payload(target, inputs)
        self.assertEqual(record, hashlib.sha256(target.read_bytes()).hexdigest())
        with tarfile.open(target) as archive:
            self.assertEqual(archive.getnames(),['engine.tgz'])
            self.assertEqual(archive.extractfile('engine.tgz').read(),b'engine')
        engine.write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'digest'):
            base.payload(self.root / 'corrupt', inputs)
        engine.unlink()
        engine.symlink_to(companion)
        with self.assertRaises(base.broker.BrokerError):
            base.payload(self.root / 'link', inputs)

    def test_offline_installer_requires_a_guest_seal_bound_to_the_exact_payload(self):
        expected = {'image_id':'sha256:'+'1'*64, 'docker_version':'29.9.0','payload_sha256':'3'*64}
        commands = []
        def invoke(argv, *, cwd, timeout):
            commands.append(argv)
            if argv[0]=='cloud-localds':
                config = json.loads((cwd/'user-data').read_text().split('\n',1)[1])
                self.assertEqual(config['users'],[])
                self.assertEqual(config['ssh_keys'],{})
                self.assertFalse(config['allow_public_ssh_keys'])
                self.assertNotIn('ssh_genkeytypes',config)
                network = cwd/argv[argv.index('--network-config')+1]
                self.assertEqual(json.loads(network.read_text()),{'version':2,'ethernets':{}})
                self.assertIn(expected['payload_sha256'],json.dumps(config))
            else:
                self.assertEqual(argv[0],'qemu-system-x86_64')
                self.assertIn('q35,accel=kvm',argv)
                self.assertEqual(argv[argv.index('-nic')+1],'none')
                self.assertFalse(any('hostfwd' in item for item in argv))
                self.assertTrue(any('payload.tar' in item and 'readonly=on' in item for item in argv))
                self.assertFalse(any('sudo' in item for item in argv))
                # A successful child exit alone is insufficient.
            return b''
        with self.assertRaises(ValueError):
            base.boot(self.root,expected,invoke=invoke)
        self.assertEqual(len(commands),2)
        script = json.loads((self.root/'user-data').read_text().split('\n',1)[1])['write_files'][0]['content']
        subprocess.run(['bash','-n'],input=script,text=True,check=True)

    def test_libvirt_installer_exposes_only_temporary_build_devices(self):
        stage = self.root/'stage & test'
        stage.mkdir(mode=0o700)
        xml = ET.fromstring(base.builder_xml(stage))
        self.assertEqual(xml.get('type'), 'kvm')
        self.assertEqual(xml.find('os/type').get('machine'), 'q35')
        self.assertEqual(xml.findtext('on_reboot'), 'destroy')
        self.assertTrue(xml.findtext('name').startswith('harniqo-build-'))
        self.assertNotEqual(xml.findtext('name'), ET.fromstring(base.builder_xml(stage)).findtext('name'))
        devices = list(xml.find('devices'))
        self.assertEqual([d.tag for d in devices], ['disk']*4)
        self.assertEqual([(d.find('target').get('dev'), d.find('source').get('file'),
                           d.find('readonly') is not None) for d in devices], [
            ('vda',str(stage/'workspace.raw'),False), ('vdb',str(stage/'payload.tar'),True),
            ('vdc',str(stage/'result'),False), ('sda',str(stage/'seed.iso'),True)])

    def test_libvirt_installer_does_not_retain_a_guest_on_timeout(self):
        api = Mock(libvirtError=RuntimeError, VIR_DOMAIN_START_AUTODESTROY=2, VIR_DOMAIN_START_VALIDATE=16)
        connection = api.open.return_value
        domain = connection.createXML.return_value
        domain.isActive.return_value = True
        with self.assertRaisesRegex(ValueError, 'builder_timeout'):
            base.run_transient(self.root, api, timeout=0)
        api.open.assert_called_once_with('qemu:///system')
        self.assertEqual(connection.createXML.call_args.args[1],18)
        domain.destroy.assert_called_once_with()
        connection.close.assert_called_once_with()

    def test_slot_refuses_an_unpinned_base_before_allocating_any_workspace(self):
        folder = base.base_dir(self.images, create=True)
        (folder/('1'*64+'.provenance.json')).write_text('{}')
        args = SimpleNamespace(images_root=self.images,base_sha256='1'*64,
                               base_manifest_sha256='2'*64,image_id='sha256:'+'3'*64,
                               adapter_sha256='4'*64)
        with self.assertRaisesRegex(ValueError,'manifest_digest_mismatch'):
            slot.provision(args)
        self.assertFalse((self.images/'vm/instances').exists())

    def test_base_directory_rejects_shared_writes(self):
        self.images.chmod(0o777)
        with self.assertRaises(base.broker.BrokerError):
            base.base_dir(self.images,create=True)
        self.assertFalse((self.images/'vm').exists())

    def test_publisher_keeps_prior_images_and_admission_requires_the_pinned_release(self):
        old = {'kind':'other','relative_path':'other.bin'}
        index = self.images/'manifest.local.json'
        index.write_text(json.dumps({'schema_version':1,'images':[old]}))
        index.chmod(0o600)
        image_id = 'sha256:'+'2'*64
        receipt = dict(status='sealed',profile='workspace-raw16g-q35-v1',kernel='6.8.0-100-generic',
                       node='v24.22.1',data_bytes=8589934592,packages_sha256='9'*64,
                       docker_version='29.9.0',image_id=image_id,payload_sha256='a'*64)
        # A sparse, all-zero disk exercises the real 16 GiB size and hashing
        # boundary on a private temporary volume. It is not a bootable image.
        disk = self.root/'workspace.raw'
        with disk.open('wb') as f:
            f.truncate(16*1024**3)
        release = base.release(self.root/'package.tar')
        engine = self.images/'docker.tgz'
        engine.write_bytes(b'test')
        meta = engine.with_suffix('.tgz.provenance.json')
        meta.write_text('{}')
        with self.assertRaisesRegex(ValueError,'engine_provenance_mismatch'):
            base.engine_record(self.images,engine,'29.9.0','e'*64)
        meta.write_text(json.dumps(base.workspace_engine.metadata('29.9.0','docker.tgz',4,'e'*64)))
        toolchain = base.engine_record(self.images,engine,'29.9.0','e'*64)
        entry = base.publish(self.images, disk, release, receipt, {
            'ubuntu_sha256':'d'*64, 'docker_sha256':'e'*64, 'hermes_sha256':'f'*64,
            'node_sha256':base.NODE_SHA, 'installer_sha256':'a'*64, 'builder_sha256':'b'*64},toolchain)
        self.assertEqual(json.loads(index.read_text())['images'],[old,toolchain,entry])
        self.assertEqual(entry['bytes'],17179869184)
        sealed = self.images/entry['relative_path']
        self.assertEqual(sealed.stat().st_mode & 0o777,0o400)
        args = (self.images,entry['sha256'],entry['manifest_sha256'],image_id,release['adapter_sha256'])
        self.assertEqual(base.resolve(*args),sealed)
        for i,changed in [(2,'b'*64),(3,'sha256:'+'3'*64),(4,'c'*64)]:
            altered = list(args)
            altered[i] = changed
            with self.assertRaises(ValueError):
                base.resolve(*altered)
        # An approved, correctly pinned older image can share the adapter
        # and filenames while lacking the Runner's command handshake.
        sidecar = sealed.with_suffix('.provenance.json')
        previous = sidecar.read_bytes()
        record = json.loads(previous)
        record['source_commit'] = record['release']['source_commit'] = '1'*40
        def resolve_repin():
            data = base.broker._json(record)
            sidecar.chmod(0o600)
            sidecar.write_bytes(data)
            sidecar.chmod(0o400)
            return base.resolve(self.images,entry['sha256'],hashlib.sha256(data).hexdigest(),
                                image_id,release['adapter_sha256'])
        self.assertEqual(resolve_repin(),sealed)  # unrelated commits are compatible
        for module in ['apps/runner/hermes-connector/index.ts','deploy/qualification/hermes/entrypoint.py']:
            record['release']['files'][module] = 'a'*64
            with self.subTest(module=module), self.assertRaisesRegex(ValueError,'guest_runtime_mismatch'):
                resolve_repin()
            record = json.loads(previous)
        del record['release']['files']['deploy/qualification/hermes/entrypoint.py']
        with self.assertRaisesRegex(ValueError,'guest_release_mismatch'):
            resolve_repin()
        record = json.loads(previous)
        self.assertEqual(resolve_repin(),sealed)
        sealed.chmod(0o600)
        with self.assertRaises(ValueError):
            base.resolve(*args)

    def test_preparation_requires_signed_noble_and_a_standalone_cloud_disk(self):
        folder = self.images/'vm/base/ubuntu/noble/amd64'
        folder.mkdir(parents=True)
        cloud = b'fixture disk'
        checksum = hashlib.sha256(cloud).hexdigest()
        (folder/(checksum+'.qcow2')).write_bytes(cloud)
        (folder/(checksum+'.SHA256SUMS')).write_text(checksum+' *noble-server-cloudimg-amd64.img\n')
        (folder/(checksum+'.SHA256SUMS.gpg')).write_bytes(b'signature fixture')
        (folder/(checksum+'.SHA256SUMS')).chmod(0o664)
        stage = self.root / 'stage'
        stage.mkdir()
        issuer = '[GNUPG:] VALIDSIG '+base.SIGNER+' 2026-10-01'
        calls = []
        def host(argv, *, cwd, timeout):
            calls.append(argv[0:2])
            if argv[0]=='gpgv':
                return issuer.encode()
            if argv[1]=='info':
                return b'{"format":"qcow2","virtual-size":4294967296,"backing-filename":"other"}'
            self.fail('untrusted source must not enter conversion')
        with self.assertRaisesRegex(ValueError,'standalone'):
            base.prepare_disk(self.images,stage,checksum,invoke=host)
        self.assertEqual([i[0] for i in calls],['gpgv','qemu-img'])
        issuer='[GNUPG:] VALIDSIG OTHER 2026-10-01'
        other = self.root / 'wrong-signer'
        other.mkdir()
        with self.assertRaisesRegex(ValueError,'signature'):
            base.prepare_disk(self.images,other,checksum,invoke=host)

    def test_installed_engine_bundle_is_repeatable_and_never_archives_other_files(self):
        from scripts.deploy.workspace_engine import pack
        binary = self.root/'docker'
        binary.write_bytes(b'controlled executable')
        binary.chmod(0o755)
        (self.root/'unrelated').write_bytes(b'not part of the runtime')
        first,second = self.root/'a.tgz',self.root/'b.tgz'
        pins = {binary:hashlib.sha256(binary.read_bytes()).hexdigest()}
        pack(first,pins)
        pack(second,pins)
        self.assertEqual(first.read_bytes(),second.read_bytes())
        with tarfile.open(first) as archive:
            self.assertEqual(archive.getnames(),['docker/docker'])
            self.assertEqual(archive.getmember('docker/docker').mode,0o755)
        binary.write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError,'digest'):
            pack(self.root/'bad.tgz',pins)
