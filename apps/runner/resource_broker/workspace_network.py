"""A dedicated /30 with exactly one guest connector and one host model gateway."""
from dataclasses import dataclass
import hashlib
import ipaddress
import uuid
import xml.etree.ElementTree as ET


@dataclass(frozen=True)
class WorkspaceNetwork:
    guest_ip: str
    gateway_ip: str
    connector_port: int
    model_port: int

    def __post_init__(self):
        guest = ipaddress.IPv4Interface(self.guest_ip + '/30')
        gateway = ipaddress.IPv4Address(self.gateway_ip)
        private = ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16')
        if (not any(guest.network.subnet_of(ipaddress.IPv4Network(net)) for net in private)
                or {guest.ip, gateway} != set(guest.network.hosts())
                or any(type(port) is not int or not 10000 <= port <= 10100 or port == 10023 for port in
                       (self.connector_port, self.model_port))):
            raise ValueError('invalid_workspace_network')

    def names(self, resource_id):
        identity = uuid.UUID(resource_id)
        name = 'hqo-' + str(identity)
        bridge = 'hq' + identity.hex[:12]
        # Do not derive both MACs from a single short UUID prefix.
        digest = hashlib.sha256(identity.bytes).hexdigest()
        return name, bridge, *(':'.join([prefix] + [digest[i:i+2] for i in range(0, 10, 2)])
                               for prefix in ('52', '56'))

    def network(self, resource_id):
        name, bridge, _, host_mac = self.names(resource_id)
        root = ET.Element('network')
        ET.SubElement(root, 'name').text = name
        ET.SubElement(root, 'uuid').text = resource_id
        ET.SubElement(root, 'bridge', name=bridge, stp='off', delay='0')
        ET.SubElement(root, 'mac', address=host_mac)
        ET.SubElement(root, 'dns', enable='no')
        ET.SubElement(root, 'ip', family='ipv4', address=self.gateway_ip, prefix='30')
        return root

    def filter(self, resource_id):
        name, _, guest_mac, host_mac = self.names(resource_id)
        root = ET.Element('filter', name=name, chain='root')
        ET.SubElement(root, 'uuid').text = resource_id
        def rule(action, side, priority, protocol=None, **fields):
            node = ET.SubElement(root, 'rule', action=action, direction=side, priority=str(priority))
            if protocol:
                ET.SubElement(node, protocol, **fields)

        # Use the same Ethernet and IP rule ordering as the qualified KVM NIC.
        rule('drop', 'out', 100, 'mac', match='no', srcmacaddr=guest_mac)
        for opcode in ('Request', 'Reply'):
            rule('accept', 'out', 200, 'arp', opcode=opcode, srcmacaddr=guest_mac, arpsrcmacaddr=guest_mac,
                 arpsrcipaddr=self.guest_ip, arpdstipaddr=self.gateway_ip)
            rule('accept', 'in', 200, 'arp', opcode=opcode, arpsrcmacaddr=host_mac,
                 arpsrcipaddr=self.gateway_ip, arpdstipaddr=self.guest_ip)
        rule('accept', 'inout', 300, 'mac', protocolid='ipv4')
        for direction, own, peer, dest, source in [
            ('out', self.guest_ip, self.gateway_ip, self.model_port, self.connector_port),
            ('in', self.gateway_ip, self.guest_ip, self.connector_port, self.model_port),
        ]:
            common = dict(srcipaddr=own, dstipaddr=peer)
            if direction == 'out':
                common['srcmacaddr'] = guest_mac
            rule('accept', direction, 500, 'tcp', **common, dstportstart=str(dest), dstportend=str(dest),
                 state='NEW,ESTABLISHED')
            rule('accept', direction, 510, 'tcp', **common, srcportstart=str(source), srcportend=str(source),
                 state='ESTABLISHED')
        rule('drop', 'inout', 900, 'all')
        rule('drop', 'inout', 1000)
        return root

    def interface(self, devices, resource_id):
        name, _, mac, _ = self.names(resource_id)
        nic = ET.SubElement(devices, 'interface', type='network')
        ET.SubElement(nic, 'mac', address=mac)
        ET.SubElement(nic, 'source', network=name)
        ET.SubElement(nic, 'model', type='virtio')
        ET.SubElement(nic, 'filterref', filter=name)

    def matches_interface(self, nic, resource_id):
        name, _, mac, _ = self.names(resource_id)
        return (nic.get('type') == 'network' and nic.find('mac').get('address') == mac
                and nic.find('source').get('network') == name and nic.find('model').get('type') == 'virtio'
                and nic.find('filterref').attrib == {'filter': name} and not list(nic.find('filterref')))

    def check_installed(self, resource_id, virsh):
        name, _, _, _ = self.names(resource_id)
        live = ET.fromstring(virsh('net-dumpxml', name))
        policy = ET.fromstring(virsh('nwfilter-dumpxml', name))
        # libvirt includes a transient connection count on a live network and
        # normalizes filter numeric fields. No forwarding, route, portgroup,
        # second address or nested filter is allowed.
        if int(live.attrib.pop('connections', '0')) > 1:
            raise ValueError('workspace_network_shared')
        def canonical(node):
            attrs = dict(node.attrib)
            if attrs.get('match') == 'yes':
                del attrs['match']
            if node.tag == 'ip' and attrs.get('netmask') == '255.255.255.252' and 'prefix' not in attrs:
                del attrs['netmask']
                attrs['prefix'] = '30'
            if node.tag == 'ip' and attrs.get('family') == 'ipv4':
                del attrs['family']
            if node.tag == 'mac' and attrs.get('protocolid') in ('0x800', '0x0800'):
                attrs['protocolid'] = 'ipv4'
            if node.tag == 'arp' and 'opcode' in attrs:
                attrs['opcode'] = {'1':'Request', '2':'Reply'}.get(attrs['opcode'], attrs['opcode'])
            if node.tag == 'tcp' and 'state' in attrs:
                attrs['state'] = ','.join(sorted(attrs['state'].upper().split(',')))
            if node.tag == 'rule' and attrs.get('statematch') == 'true':
                del attrs['statematch']
            if node.tag == 'filter' and attrs.get('priority') == '0':
                del attrs['priority']
            children = [canonical(child) for child in node]
            if node.tag in ('network', 'filter'):
                # libvirt reorders top-level elements. Rule order here is defined
                # by explicit priority; equal priorities have disjoint directions.
                children.sort(key=repr)
            return (node.tag, sorted(attrs.items()), (node.text or '').strip(), children)
        if canonical(live) != canonical(self.network(resource_id)) or canonical(policy) != canonical(self.filter(resource_id)):
            raise ValueError('workspace_network_changed')


@dataclass(frozen=True)
class SlotNetwork(WorkspaceNetwork):
    """A preinstalled, single-occupant network. Domain and lease UUIDs stay per workspace."""
    network_id: str

    def __post_init__(self):
        super().__post_init__()
        if not isinstance(self.network_id, str) or str(uuid.UUID(self.network_id)) != self.network_id:
            raise ValueError('invalid_network_id')

    def names(self, resource_id):
        return super().names(self.network_id)

    def network(self, resource_id):
        return super().network(self.network_id)

    def filter(self, resource_id):
        return super().filter(self.network_id)
