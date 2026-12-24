"""Exercise the workspace profile at the libvirt command boundary without a real VM."""
from dataclasses import asdict, replace
import hashlib
import json
from pathlib import Path
import sys
from unittest.mock import patch
import xml.etree.ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_broker_service import ServiceFixture
from apps.runner import resource_broker as broker
from apps.runner.resource_broker import service, workspace_client
from apps.runner.resource_broker.workspace_network import WorkspaceNetwork


class WorkspaceVmTests(ServiceFixture):
    def setUp(self):
        super().setUp()
        self.network = WorkspaceNetwork('10.23.0.2', '10.23.0.1', 10076, 10078)
        self.template = replace(self.templates[0], resource_profile=broker.resources.WORKSPACE_PROFILE,
                                network=self.network, channel=None, console=None)
        self.templates = [self.template]
        with self.template.disk.open('r+b') as output:
            output.truncate(broker.WORKSPACE_DISK_BYTES)
        self.journal = self.root / 'journal.key'
        self.journal.write_bytes(b'j' * 32)
        self.journal.chmod(0o600)
        self.value['templates'] = [{k: str(v) if isinstance(v, Path) else v for k, v in asdict(self.template).items()}]
        self.value['journal_key_file'] = str(self.journal)
        self.value['state_dir'] = str(self.root / 'workspace-state')
        self.value['peers'][0]['resources'] = self.value['peers'][0]['resources'][:1]
        data = json.dumps(self.value).encode()
        self.path.write_bytes(data)
        self.config = service.load_configuration(self.path, expected_sha256=hashlib.sha256(data).hexdigest())
        self.core = service._broker(self.config, initialize_state=True)
        self.limit = patch.object(broker, '_read_resource_limits', return_value={})
        self.limit.start()
        self.addCleanup(self.limit.stop)
        self.network_xml = self.network.network(self.template.resource_id)
        self.policy = self.network.filter(self.template.resource_id)
        def virsh(*args):
            if args[0] == 'net-dumpxml':
                return ET.tostring(self.network_xml, encoding='unicode')
            if args[0] == 'nwfilter-dumpxml':
                return ET.tostring(self.policy, encoding='unicode')
            return self.libvirt(*args)
        self.native_patch.stop()
        self.commands = patch.object(broker, '_virsh', side_effect=virsh)
        self.commands.start()
        self.addCleanup(self.commands.stop)

    def test_boot_renew_restart_revoke_and_reuse(self):
        start = self.assignment()
        request = {'operation':'ensure','envelope':asdict(start)}
        self.assertEqual(workspace_client.call(self.core, request)['observation']['state'], 'running')
        self.assertEqual(self.core.renew(broker.sign_grant(self.key, **self.claims(generation=2))).generation, 2)
        restored = service._broker(self.config, initialize_state=False)
        stop = {'operation':'revoke','envelope':asdict(start),'cause':'stop_intent'}
        receipt = workspace_client.call(restored, stop)['observation']['signed_stop']
        self.assertEqual(receipt, workspace_client.call(restored, stop)['observation']['signed_stop'])
        signature = receipt.pop('signature')
        self.assertEqual(signature, broker._signature(self.key, 'stopped', receipt))
        self.assertEqual(receipt['generation'], 2)
        self.assertEqual(receipt['method'], 'libvirt_destroy_then_absent')
        later = self.assignment(generation=3, attempt_id='next')
        self.assertEqual(restored.ensure(later).state, 'running')
        with self.assertRaisesRegex(broker.BrokerError, 'assignment_conflict'):
            workspace_client.call(restored, stop)
        self.assertEqual(self.libvirt.destroys, 1)
        self.assertEqual(restored.workspace_observation(later).state, 'running')

    def test_expired_unclaimed_attempt_fences_late_start(self):
        expired = self.assignment(issued_at=800,expires_at=900)
        stopped = self.core.workspace_observation(expired, stop_cause='cancelled')
        self.assertEqual(stopped.signed_stop['method'], 'libvirt_absent_without_dispatch')
        with self.assertRaisesRegex(broker.BrokerError, 'generation_stale'):
            self.core.ensure(self.assignment())
        self.assertEqual(self.libvirt.creates, 0)

    def test_changed_egress_is_rejected_before_launch(self):
        ET.SubElement(self.network_xml, 'forward', mode='nat')
        start = self.assignment()
        self.assertEqual(self.core.ensure(start).state,'stopped')
        self.assertEqual(self.libvirt.creates, 0)
        self.assertEqual(self.core.workspace_observation(start).signed_stop['method'],'libvirt_absent_without_dispatch')
