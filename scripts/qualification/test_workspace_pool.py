"""M2-04 exercise actual placement, fencing and retirement without a hypervisor."""
from pathlib import Path
import json
import os
import sys
import tempfile
import unittest
from uuid import uuid4
from unittest.mock import patch
from xml.etree import ElementTree as ET

sys.path.insert(0,str(Path(__file__).resolve().parents[2]))
from apps.runner import resource_broker as broker
from apps.runner.resource_broker import service
from apps.runner.resource_broker.workspace_network import WorkspaceNetwork, SlotNetwork
from scripts.deploy import workspace_pool as pool


class SlotTest(unittest.TestCase):
    def test_network_is_stable_and_private_across_distinct_guests(self):
        original = WorkspaceNetwork('10.4.5.2','10.4.5.1',10051,10052)
        a,b,network = (str(uuid4()) for _ in range(3))
        reserved = SlotNetwork(**vars(original),network_id=network)
        self.assertNotEqual(original.names(a),original.names(b))
        self.assertEqual(reserved.names(a),original.names(network))
        self.assertEqual(reserved.names(a),reserved.names(b))
        self.assertEqual(reserved.network(a).findtext('uuid'),network)
        self.assertEqual(reserved.filter(b).findtext('uuid'),network)
        def xml(op,name):
            return ET.tostring((reserved.network if op=='net-dumpxml' else reserved.filter)(a),encoding='unicode')
        reserved.check_installed(b,xml)
        with self.assertRaises(ValueError):
            original.check_installed(b,xml)
        with self.assertRaises(ValueError):
            SlotNetwork(**vars(original),network_id='not a UUID')

    def setUp(self):
        root=tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.base=Path(root.name).resolve()
        ipc=self.base/'ipc'
        ipc.mkdir()
        ipc.chmod(0o750)
        (self.base/'vm/instances').mkdir(parents=True)
        self.profile=dict(imagesRoot=str(self.base),runnerId=str(uuid4()),stateRoot=str(self.base),
            baseSha256='a'*64,baseManifestSha256='b'*64,imageId='sha256:'+'e'*64,adapterSha256='f'*64,
            slots=[dict(networkId=str(uuid4()),directory=str(ipc))])
        self.placement=self.new()

    def new(self):
        binding={k:str(uuid4()) for k in ('workspaceId','runtimeInstanceId','organizationId',
                                          'projectId','platformEpoch','executionTargetId')}
        meta=dict(configurationSha256='1'*64,endpointRef=str(uuid4()),secretRef=str(uuid4()))
        spec=dict(resourceId=str(uuid4()),profile=dict(binding=binding,configurationProfile=meta),
            modelPath='/v1',network=dict(guest_ip='10.4.5.2',gateway_ip='10.4.5.1',connector_port=10051,model_port=10052))
        return pool.Placement(self.profile,dict(guest=spec,number=1,issuer='0'*64),'/node')

    def staged(self,p):
        def inputs():
            if not p.source.exists():
                p.source.mkdir(mode=0o700)
                for name,data in [('guest.pem',b'leaf'),('model.key',b'x'*32),('seed.iso',b'seed')]:
                    broker._atomic_private(p.source/name,data)
            return pool.SHA(b'seed')
        def provision(args):
            if not p.disk.exists():
                p.disk.mkdir(mode=0o700)
                broker._atomic_private(p.disk/'manifest.json',broker._json(pool.slot_spec(args)[1]))
                for file in ('network.xml','nwfilter.xml','seed.iso','active.raw'):
                    (p.disk/file).touch()
            return {'managed_receipt':{'template_id':args.template_id,'configuration_sha256':'2'*64}}
        with patch.object(pool,'certificate_hash',return_value='f'*64), \
                patch.object(p,'inputs',inputs),patch.object(pool,'provision',provision), \
                patch.object(p,'start'),patch.object(p,'configure',return_value='0'*64), \
                patch.object(pool,'physical_idle'),patch.object(pool.shutil,'disk_usage') as usage:
            usage.return_value.free=1024**4
            return p.apply('prepare')

    @patch.object(pool,'physical_idle')
    def test_prepare_retry_busy_release_crash_and_late_cleanup(self,idle):
        p=self.placement
        first=self.staged(p)
        disk=p.disk.stat().st_ino
        self.assertEqual(first,self.staged(p))
        self.assertEqual(p.disk.stat().st_ino,disk)
        self.assertEqual(json.loads(p.target.read_bytes())['workspaceId'],p.workspace)
        next_slot=self.new()
        with self.assertRaisesRegex(ValueError,'resource_conflict'):
            self.staged(next_slot)
        idle.side_effect=ValueError('instance_busy')
        with self.assertRaisesRegex(ValueError,'instance_busy'):
            p.apply('cleanup')
        self.assertTrue(p.disk.exists() and p.owner.exists())
        self.assertFalse(p.target.exists())
        with self.assertRaisesRegex(ValueError,'resource_conflict'):
            self.staged(p)
        idle.side_effect=None
        with patch.object(pool,'erase',side_effect=OSError('crash after rename')),self.assertRaises(OSError):
            p.apply('cleanup')
        self.assertTrue(p.owner.exists())
        self.assertFalse(p.disk.exists())
        p.apply('cleanup')
        self.assertFalse(p.source.exists() or p.owner.exists() or list(p.instances.iterdir()))
        self.staged(next_slot)
        p.apply('cleanup')
        self.assertEqual(pool.read(p.owner),next_slot.identity)
        self.assertTrue(next_slot.disk.exists() and p.target.exists())

    @patch.object(pool,'physical_idle')
    def test_cleanup_fails_closed_on_unrelated_disk_or_link(self,idle):
        p=self.placement
        self.staged(p)
        manifest=p.disk/'manifest.json'
        data=manifest.read_bytes()
        broker._atomic_private(manifest,b'{}')
        with self.assertRaisesRegex(ValueError,'resource_conflict'):
            p.apply('cleanup')
        broker._atomic_private(manifest,data)
        os.link(p.disk/'active.raw',self.base/'other')
        with self.assertRaisesRegex(ValueError,'resource_conflict'):
            p.apply('cleanup')
        self.assertTrue(p.disk.exists() and p.owner.exists())

    def test_release_before_prepare_is_final(self):
        p=self.placement
        p.apply('cleanup')
        with self.assertRaisesRegex(ValueError,'resource_conflict'):
            self.staged(p)

    def test_broker_parses_scoped_catalog_and_new_network(self):
        p=self.placement
        p.folder.mkdir(mode=0o700)
        issuer=self.base/'issuer.key'
        broker._atomic_private(issuer,b'x'*32)
        p.plan['issuer']=pool.SHA(b'x'*32)
        p.p.update(issuerKeyFile=str(issuer),supervisorUid=1234,supervisorGid=1234)
        template=dict(template_id='managed-'+p.resource,resource_id=p.resource,name='harniqo-'+p.resource,
            disk=str(p.disk/'active.raw'),seed=str(p.disk/'seed.iso'),network=vars(p.net),
            channel=None,console=None,resource_profile=broker.resources.WORKSPACE_PROFILE,source_base_sha256='7'*64)
        def parse(path,expected_sha256):
            data=path.read_bytes()
            self.assertEqual(pool.SHA(data),expected_sha256)
            return service.parse_configuration(data)
        with patch.object(service,'initialize'),patch.object(service,'_check'),patch.object(service,'_broker'), \
                patch.object(service,'load_configuration',side_effect=parse), \
                patch.object(pool.os,'getuid',return_value=os.getuid() or 1111):
            digest=p.configure({'template':template})
        config=parse(p.config,digest)
        self.assertEqual(config.templates[0].network,p.net)
        self.assertEqual(len(config.peers[0].resources),1)
        self.assertEqual(config.peers[0].resources[0].workspace_id,p.workspace)
