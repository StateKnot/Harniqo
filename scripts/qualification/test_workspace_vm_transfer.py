"""Exercise the real transfer and archive code with an in-process appliance boundary."""
from contextlib import nullcontext
import hashlib
import os
from pathlib import Path
import shutil
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.deploy import workspace_vm_transfer as vm
from scripts.deploy import workspace_pool as pool


class Appliance:
    def __init__(self, root):
        self.root = root
        self.ids = {}

    def local(self, name):
        return self.root / Path(name).relative_to(vm.DATA)

    def lstatns(self, name):
        st = self.local(name).lstat()
        uid, gid = self.ids.get(name, (10001, 10001))
        return dict(st_uid=uid, st_gid=gid, st_mode=st.st_mode, st_nlink=st.st_nlink,
                    st_mtime_sec=int(st.st_mtime), st_size=st.st_size)

    def mkdir(self, name):
        self.local(name).mkdir()

    def ls(self, name):
        return os.listdir(self.local(name))

    def chown(self, uid, gid, name):
        self.ids[name] = (uid, gid)

    def chmod(self, mode, name):
        self.local(name).chmod(mode)

    def utimens(self, name, a, an, m, mn):
        os.utime(self.local(name), (a, m))

    def download(self, name, path):
        shutil.copyfile(self.local(name), path)

    def upload(self, path, name):
        shutil.copyfile(path, self.local(name))

    def checksum(self, kind, name):
        return hashlib.new(kind, self.local(name).read_bytes()).hexdigest()


def uid():
    return str(uuid4())


class Transfer(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.data = self.folder('old')
        self.g = Appliance(self.data)
        (self.data / 'home').mkdir()
        (self.data / 'workspace').mkdir()
        (self.data / 'home/state.db').write_bytes(b'private')
        (self.data / 'workspace/script').write_bytes(b'content')
        (self.data / 'workspace/script').chmod(0o700)

    def folder(self, name):
        path = self.root / name
        path.mkdir(mode=0o700)
        return path

    def test_offline_export_and_new_guest_readback(self):
        stage = self.folder('stage')
        vm.copy_tree(self.g, stage, writing=False)
        target = Appliance(self.folder('new'))
        vm.copy_tree(target, stage, writing=True)
        self.assertEqual((target.root / 'workspace/script').read_bytes(), b'content')
        self.assertEqual((target.root / 'workspace/script').stat().st_mode & 0o777, 0o700)
        self.assertEqual(target.ids[vm.DATA + '/home/state.db'], (10001, 10001))
        with self.assertRaises(FileExistsError):
            vm.copy_tree(target, stage, writing=True)
        corrupt = Appliance(self.folder('bad'))
        corrupt.checksum = Mock(return_value='0' * 64)
        with self.assertRaises(ValueError):
            vm.copy_tree(corrupt, stage, writing=True)
        self.assertEqual((self.data / 'home/state.db').read_bytes(), b'private')

    def test_links_credentials_and_other_owners_are_rejected(self):
        link = self.data / 'workspace/link'
        link.symlink_to(self.data / 'home/state.db')
        with self.assertRaises(ValueError):
            vm.copy_tree(self.g, self.folder('link'), writing=False)
        link.unlink()
        secret = self.data / 'home/.env'
        secret.touch()
        with self.assertRaises(ValueError):
            vm.copy_tree(self.g, self.folder('secret'), writing=False)
        secret.unlink()
        self.g.ids[vm.DATA + '/home/state.db'] = (0, 0)
        with self.assertRaises(ValueError):
            vm.copy_tree(self.g, self.folder('owner'), writing=False)

    def placement(self):
        state = self.folder('state')
        (state / 'allocation.lock').touch()
        issuer = state / 'issuer'
        pool.freeze(issuer, b'i' * 32)
        profile = dict(imagesRoot=str(self.folder('images')), runnerId=uid(), stateRoot=str(state),
                       baseSha256='a'*64, baseManifestSha256='b'*64, issuerKeyFile=str(issuer),
                       imageId='sha256:'+'e'*64, adapterSha256='f'*64, organizationId=uid(),
                       projectId=uid(), executionTargetId=uid(), platformEpoch=uid(),
                       slots=[dict(networkId=uid(), directory=str(self.folder('ipc')))])
        binding = {k: profile[k] for k in ('organizationId','projectId','executionTargetId','platformEpoch')}
        binding.update(deploymentRevisionId=uid(), workspaceId=uid(), runtimeInstanceId=uid(),
                       harnessReleaseId=uid(), principalId=uid())
        meta = dict(deploymentId=uid(), configurationSha256='d'*64, adapterReleaseId=uid())
        guest = dict(resourceId=uid(), profile=dict(binding=binding, configurationProfile=meta,
                     imageId=profile['imageId']), network=dict(guest_ip='10.4.5.2', gateway_ip='10.4.5.1',
                                                            connector_port=10051, model_port=10052))
        p = pool.Placement(profile, dict(guest=guest, number=1, issuer=pool.SHA(b'i'*32)), '')
        p.ipc.chmod(0o750)
        p.folder.mkdir(mode=0o700)
        p.source.mkdir(mode=0o700)
        p.disk.mkdir(mode=0o700, parents=True)
        for path, value in [(p.owner, p.identity), (p.folder/'identity.json', p.identity),
                            (p.source/'guest.json', guest),
                            (p.disk/'manifest.json', pool.slot_spec(p.arguments(pool.SHA(b'seed')))[1])]:
            pool.freeze(path, pool.broker._json(value))
        pool.freeze(p.source/'seed.iso', b'seed')
        release = dict(profile='workspace_vm', harness_release_id=binding['harnessReleaseId'],
                       adapter_release_id=meta['adapterReleaseId'], image_digest=profile['imageId'])
        subject = dict(releases=dict(source=release), job_id=uid(), organization_id=profile['organizationId'],
                       project_id=profile['projectId'], platform_epoch=profile['platformEpoch'],
                       source_id=binding['deploymentRevisionId'], deployment_id=meta['deploymentId'],
                       source_sha256=meta['configurationSha256'])
        row = dict(workspace_id=p.workspace, principal_id=binding['principalId'], preparation_id=p.resource,
                   runtime_instance_id=binding['runtimeInstanceId'], session_id=uid(), input_snapshot_id=uid())
        return p, dict(subject=subject, sessions=[row, dict(row, session_id=uid())])

    @patch.object(vm, 'physical_idle')
    def test_plan_ownership_stopped_receipts_and_commit_last(self, idle):
        p, plan = self.placement()
        def export(name):
            return vm.export(p.p, plan, self.root / name, 'a'*64)
        with self.assertRaises(ValueError):
            vm.resolve(p.p, plan['subject'], dict(plan['sessions'][0], principal_id=uid()))
        core = Mock()
        core._locked.return_value = nullcontext()
        record = dict(state='running')
        core._load.return_value = dict(records={'a': record})
        with patch.object(pool.Placement, 'checked_core', return_value=core), \
             patch.object(vm, 'volume', side_effect=lambda *a, **kw: nullcontext(self.g)), \
             patch.object(shutil, 'disk_usage', return_value=SimpleNamespace(free=100*1024**3)):
            with self.assertRaisesRegex(ValueError, 'instance_busy'):
                export('busy')
            record.update(state='stopped')
            with self.assertRaisesRegex(ValueError, 'instance_busy'):
                export('missing')
            record.update(stop_evidence='receipt')
            idle.side_effect = [None, ValueError('instance_busy')]
            with self.assertRaisesRegex(ValueError, 'instance_busy'):
                export('race')
            self.assertFalse((self.root/'race/export.json').exists())
            idle.side_effect = None
            receipt = export('success')
            self.assertEqual(receipt['workspaces'], 1)
            output = self.root / 'success/export.json'
            self.assertEqual(receipt['export_sha256'], pool.SHA(output.read_bytes()))
            self.assertEqual(pool.read(output)['consistency'], 'filesystem')
            self.assertEqual(pool.read(output)['files'][0]['workspace_id'], p.workspace)

    def test_slot_manifest_pins_transfer_and_rejects_a_different_retry(self):
        p, plan = self.placement()
        spec = dict(job_id=plan['subject']['job_id'], workspace_id=p.workspace)
        p.installation = spec
        self.assertEqual(pool.slot_spec(p.arguments('1'*64))[1]['installation_sha256'], pool.SHA(pool.broker._json(spec)))
        with self.assertRaises(ValueError):
            p.apply('prepare')
        pool.freeze(p.folder/'installation.json', pool.broker._json(spec))
        p.installation = dict(spec, job_id=uid())
        with self.assertRaises(ValueError):
            p.apply('prepare')
        p.installation = None
        with self.assertRaises(ValueError):
            p.apply('prepare')


if __name__ == '__main__':
    unittest.main()
