"""Filesystem checks with a reduced disk and simulated libvirt and broker."""
from contextlib import nullcontext
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

from scripts.deploy import workspace_recovery as recovery
from scripts.deploy.workspace_pool import Placement, SHA, slot_spec


def uid():
    return str(uuid4())


class Recovery(unittest.TestCase):
    def setUp(self):
        self.addCleanup(os.umask, os.umask(0o077))
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name).resolve()
        self.target = root/'new'
        self.workspace = uid()
        state = root/'state'
        issuer = root/'issuer'
        issuer.write_bytes(os.urandom(32))
        self.point = dict(id=uid(), platformEpoch=uid(), workspaces=[self.workspace])
        self.profile = dict(organizationId=uid(), projectId=uid(), executionTargetId=uid(), runnerId=uid(),
                            platformEpoch=self.point['platformEpoch'], kind='workspace-vm', stateRoot=str(state),
                            issuerKeyFile=str(issuer), imagesRoot=str(root/'images'), baseSha256='b'*64,
                            baseManifestSha256='a'*64, adapterSha256='d'*64, imageId='sha256:'+'e'*64,
                            slots=[dict(directory=str(root/'ipc'), networkId=uid())])
        scope = {k:self.profile[k] for k in ('organizationId', 'projectId', 'executionTargetId', 'platformEpoch')}
        binding = dict(**scope, workspaceId=self.workspace, runtimeInstanceId=uid(), principalId=uid(),
                       deploymentRevisionId=uid(), harnessReleaseId=uid())
        config = dict(configurationSha256='c'*64, deploymentId=uid(), adapterReleaseId=uid())
        guest = dict(resourceId=uid(), profile=dict(binding=binding, configurationProfile=config,
                     imageId=self.profile['imageId']), network=dict(guest_ip='10.24.0.2',gateway_ip='10.24.0.1',
                     connector_port=10070, model_port=10071))
        p = Placement(self.profile, dict(guest=guest, number=1, issuer=SHA(issuer.read_bytes())), '')
        p.source.mkdir(parents=True)
        p.disk.mkdir(parents=True)
        seed = p.source/'seed.iso'
        seed.write_bytes(os.urandom(256))
        for path, value in [(p.source/'guest.json', guest), (p.owner, p.identity),
                            (p.folder/'identity.json', p.identity),
                            (p.disk/'manifest.json', slot_spec(p.arguments(SHA(seed.read_bytes())))[1])]:
            path.write_text(json.dumps(value))
        self.disk = p.disk/'active.raw'
        self.disk.write_bytes(os.urandom(4096))
        self.core = Mock()
        self.core._locked.return_value = nullcontext()
        self.core._load.return_value = {'records':{}}
        for change in (patch.object(Placement, 'checked_core', return_value=self.core),
                       patch.object(recovery.vm, 'physical_idle'), patch.object(recovery.broker, 'WORKSPACE_DISK_BYTES', 4096)):
            change.start()
            self.addCleanup(change.stop)

    def capture(self):
        return recovery.capture(self.profile, self.point, self.target)

    def test_roundtrip_and_tamper(self):
        self.assertEqual(self.capture(), [self.workspace])
        folder = self.target/self.workspace
        self.assertEqual(set(p.name for p in folder.iterdir()), {'active.raw','manifest.json'})
        binding = recovery.read(folder/'manifest.json')['binding']
        restored = recovery.checked_disk(folder, self.point, binding)
        self.assertEqual(self.disk.read_bytes(), restored.read_bytes())
        for field in ('principal_id', 'runner_id', 'project_id', 'platform_epoch'):
            with self.assertRaisesRegex(ValueError, 'recovery_binding'):
                recovery.checked_disk(folder, self.point, {**binding,field:uid()})
        restored.write_bytes(os.urandom(4096))
        with self.assertRaisesRegex(ValueError, 'recovery_disk'):
            recovery.checked_disk(folder, self.point, binding)

    def test_offline_salvage(self):
        self.capture()
        folder = self.target/self.workspace
        binding = recovery.read(folder/'manifest.json')['binding']
        target = self.target.parent/'workspace.bin'

        def guest_data(_, tree, *, writing):
            self.assertFalse(writing)
            for directory in ('home', 'workspace'):
                (tree/directory).mkdir()
                (tree/directory/'entry').write_text(directory)

        with patch.object(recovery.vm, 'volume', return_value=nullcontext()) as volume, \
                patch.object(recovery.vm, 'copy_tree', side_effect=guest_data):
            report = recovery.salvage(folder, self.point, binding, target)
            volume.assert_called_once_with(folder/'active.raw', writing=False)
        restored = self.target.parent/'restored'
        recovery.archive.unpack(target, restored, report['sha256'], recovery.vm.CAPACITY)
        self.assertEqual({str(p.relative_to(restored)) for p in restored.rglob('*') if p.is_file()},
                         {'home/entry', 'workspace/entry'})
        self.assertEqual((restored/'home/entry').read_text(), 'home')

    def test_unconfirmed_stop(self):
        self.core._load.return_value = {'records':{'x':{'state':'stopped'}}}
        with self.assertRaisesRegex(ValueError, 'instance_busy'):
            self.capture()
        self.assertFalse(self.target.exists())

    def test_new_writer_before_publish(self):
        recovery.vm.physical_idle.side_effect = [None, ValueError('instance_busy')]
        with self.assertRaisesRegex(ValueError, 'instance_busy'):
            self.capture()
        self.assertFalse(self.target.exists())

    def test_missing_disk(self):
        self.disk.unlink()
        with self.assertRaises(OSError):
            self.capture()
        self.assertFalse(self.target.exists())

    def test_extra_disk(self):
        (self.disk.parent.parent/uid()).mkdir()
        with self.assertRaisesRegex(ValueError, 'unaccounted_workspace'):
            self.capture()
        self.assertFalse(self.target.exists())

    def test_other_epoch(self):
        self.point['platformEpoch'] = uid()
        with self.assertRaises(ValueError):
            self.capture()
        self.assertFalse(self.target.exists())


if __name__ == '__main__':
    unittest.main()
