"""Filesystem checks with a reduced disk and simulated libvirt and broker."""
from contextlib import contextmanager, nullcontext
import io
import json
import socket
import threading
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

from scripts.deploy import workspace_recovery as recovery, workspace_snapshot as snapshot
from scripts.deploy.workspace_pool import Placement, SHA, slot_spec


def uid():
    return str(uuid4())


class Peer:
    """Use the real exporter and duplex byte stream without requiring SSH accounts."""
    def __init__(self, profile, version):
        self.version = version
        self.local, self.remote = socket.socketpair()
        self.local.settimeout(5)
        self.remote.settimeout(5)
        self.stdin = self.local.makefile('wb')
        self.stdout = self.local.makefile('rb')
        self.status = None
        self.thread = threading.Thread(target=self.run,args=(profile,),daemon=True)
        self.thread.start()

    def run(self, profile):
        try:
            with self.remote, self.remote.makefile('rb') as src, self.remote.makefile('wb') as dest:
                snapshot.serve(profile,src,dest,self.version)
            self.status = 0
        except (ValueError,OSError,RuntimeError):
            self.status = 1

    def poll(self):
        return self.status

    def kill(self):
        self.local.shutdown(socket.SHUT_RDWR)

    def wait(self,timeout=5):
        self.thread.join(timeout)
        if self.thread.is_alive():
            raise AssertionError('orphaned workspace lock')
        self.local.close()
        return self.status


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

    def members(self):
        profile = {**self.profile,'runnerId':uid(),'stateRoot':str(self.target.parent/'other-state'),
                   'imagesRoot':str(self.target.parent/'empty')}
        Path(profile['stateRoot']).mkdir(mode=0o700)
        profiles = {'host-a':self.profile, 'host-b':profile}
        peers = []
        def start(name,version=snapshot.VERSION):
            peers.append(Peer(profiles[name],version))
            return peers[-1]
        change = patch.object(snapshot,'connect',side_effect=start)
        change.start()
        self.addCleanup(change.stop)
        state = Path(self.profile['stateRoot'])
        _, binding = recovery.identify(self.profile,recovery.read(state/'slot-1.json'))
        aliases = {p['runnerId']:name for name,p in profiles.items()}
        return peers, aliases, {self.workspace:binding}

    def test_fleet_cut(self):
        peers, aliases, bindings = self.members()
        self.disk.write_bytes(bytes(2048)+os.urandom(2048))
        with patch.object(snapshot,'BLOCK',2048):
            with snapshot.fleet(aliases,self.point,bindings,self.target):
                self.assertEqual([p.status for p in peers],[None,None])
                for name in ('state','other-state'):
                    import fcntl
                    with (self.target.parent/name/'allocation.lock').open() as stream:
                        with self.assertRaises(BlockingIOError):
                            fcntl.flock(stream,fcntl.LOCK_EX|fcntl.LOCK_NB)
        self.assertEqual([p.status for p in peers],[0,0])
        path = recovery.checked_disk(self.target/self.workspace,self.point,bindings[self.workspace])
        self.assertEqual(path.read_bytes(),self.disk.read_bytes())

    def test_online_streams_original_after_writer_resumes(self):
        import fcntl
        peers, aliases, bindings = self.members()
        original = self.disk.read_bytes()
        self.core._load.return_value = {'records':{'job':{'state':'running'}}}
        def reflink(dst, op, src):
            self.assertEqual(op,0x40049409)
            os.pwrite(dst,os.pread(src,len(original),0),0)
        with patch.object(fcntl,'ioctl',side_effect=reflink):
            with snapshot.fleet(aliases,self.point,bindings,self.target,online=True):
                with (Path(self.profile['stateRoot'])/'allocation.lock').open() as stream:
                    fcntl.flock(stream,fcntl.LOCK_EX|fcntl.LOCK_NB)
                    self.disk.write_bytes(os.urandom(4096))
                self.assertFalse((self.target/self.workspace).exists())
        self.assertEqual([p.status for p in peers],[0,0])
        path = recovery.checked_disk(self.target/self.workspace,self.point,bindings[self.workspace])
        self.assertEqual(path.read_bytes(),original)

    def test_no_live_fallback(self):
        peers, aliases, bindings = self.members()
        with patch.object(snapshot.fcntl,'ioctl',side_effect=OSError('no reflink')):
            with self.assertRaises(ValueError):
                with snapshot.fleet(aliases,self.point,bindings,self.target,online=True):
                    self.fail('missing clone accepted')
        self.assertFalse((self.target/self.workspace).exists())
        self.assertTrue(all(not p.thread.is_alive() for p in peers))

    def test_fleet_mutation_after_copy(self):
        peers, aliases, bindings = self.members()
        with self.assertRaises(ValueError):
            with snapshot.fleet(aliases,self.point,bindings,self.target):
                self.disk.write_bytes(os.urandom(4096))
        self.assertIn(1,[p.status for p in peers])
        self.assertTrue(all(not p.thread.is_alive() for p in peers))

    def test_unavailable_host_aborts(self):
        peers, aliases, bindings = self.members()
        with self.assertRaises((OSError,ValueError)):
            with snapshot.fleet(aliases,self.point,bindings,self.target):
                peers[-1].kill()
        self.assertTrue(all(not p.thread.is_alive() for p in peers))

    def test_wrong_binding(self):
        peers, aliases, bindings = self.members()
        bindings[self.workspace]['principal_id']=uid()
        with self.assertRaisesRegex(ValueError,'foreign_workspace'):
            with snapshot.fleet(aliases,self.point,bindings,self.target):
                self.fail('foreign data accepted')
        self.assertFalse((self.target/self.workspace).exists())

    def test_bad_block_or_hash(self):
        _, _, bindings = self.members()
        source = io.BytesIO()
        snapshot.send(source,dict(binding=bindings[self.workspace],disk=recovery.read(self.disk.parent/'manifest.json')))
        with self.disk.open('rb') as disk:
            snapshot.export_disk(disk,source)
        raw = bytearray(source.getvalue())
        index = raw.index(b'\n')+1
        for name, damaged in [('truncated',raw[:index+12]),('changed',raw)]:
            damaged[index+1] ^= 1
            with self.assertRaises(ValueError):
                snapshot.import_disk(io.BytesIO(damaged),self.target.parent/name,self.point['id'],bindings[self.workspace],io.BytesIO())

    def test_transfer_failure_is_not_broker_corruption(self):
        @contextmanager
        def trap():
            try:
                yield
            except (ValueError,OSError):
                self.fail('ordinary busy state sent to broker emergency handler')
        self.core._locked.side_effect = trap
        recovery.vm.physical_idle.side_effect = ValueError('instance_busy')
        with self.assertRaisesRegex(ValueError,'instance_busy'):
            self.capture()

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
        self.assertEqual(report['bytes'],target.stat().st_size)
        self.assertEqual(report['diskSha256'],recovery.read(folder/'manifest.json')['sha256'])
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
