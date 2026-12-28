#!/usr/bin/env python3
"""M0-05 / M2-02. Cold boot real Hermes and an isolated controller on Linux KVM."""
import argparse
import base64
import contextlib
import hashlib
import json
import os
from pathlib import Path
import pwd
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import uuid
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from scripts.deploy import workspace_vm_base as base

GUEST, PEER = '10.239.252.2', '10.239.252.1'
PORTS = (10081, 10082)


def run(folder, *args, timeout=60):
    return subprocess.run(args, cwd=folder, check=True, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout).stdout


def seed(folder, pins):
    def ids(names):
        return {key:str(uuid.uuid4()) for key in names.split()}
    binding = ids('organizationId projectId principalId workspaceId executionTargetId deploymentRevisionId '
                  'configurationRevisionId budgetPolicyId runtimeInstanceId harnessReleaseId platformEpoch')
    binding['instanceGeneration'] = 1
    profile = dict(binding=binding, imageId=pins['image_id'], runDeadlineMs=90000,
                   configurationProfile=dict(ids('deploymentId optionId endpointRef secretRef adapterReleaseId'),
                                             diskMiB=8192,maxOutputBytes=65536,
                                             toolPolicy=dict(read_inputs=True,write_output='disabled',clarify=False)))
    spec = dict(resourceId=str(uuid.uuid4()),model='qwen3.8-flash',modelPath='/compatible-mode/v1',
                network=dict(guest_ip=GUEST,gateway_ip=PEER,connector_port=10051,model_port=10052),
                adapterSha256=pins['adapter_sha256'],profile=profile)
    digest = run(ROOT,'node','--input-type=module','-e',"""
import {configurationDigest} from './apps/runner/hermes-connector/configuration.ts';
const {profile:p,model} = JSON.parse(process.argv[1]);
console.log(configurationDigest(p.configurationProfile,p.binding,p.imageId,model,1,1024,90));
""",json.dumps(spec)).decode().strip()
    profile['configurationProfile']['configurationSha256'] = base.sha(digest)
    (folder/'guest.json').write_text(json.dumps(spec))
    (folder/'model.key').write_bytes(os.urandom(32))
    run(folder,'openssl','req','-x509','-nodes','-newkey','rsa:2048','-days','1','-subj','/CN=pair-ca',
        '-addext','basicConstraints=critical,CA:TRUE','-addext','keyUsage=critical,keyCertSign,cRLSign',
        '-keyout','ca.key','-out','controller-ca.pem')
    shutil.copyfile(folder/'controller-ca.pem',folder/'gateway-ca.pem')
    for name, address in [('controller',None),('gateway',PEER),('guest',GUEST)]:
        run(folder,'openssl','req','-nodes','-newkey','rsa:2048','-subj','/CN='+name,
            '-keyout',name+'.key','-out',name+'.csr')
        (folder/'ext').write_text('basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\n'+
            ('subjectAltName=IP:'+address+'\nextendedKeyUsage=serverAuth\n' if address else 'extendedKeyUsage=clientAuth\n'))
        run(folder,'openssl','x509','-req','-in',name+'.csr','-CA','controller-ca.pem','-CAkey','ca.key',
            '-CAcreateserial','-days','1','-extfile','ext','-out',name+'.pem')
        # The tool meter uses Python's strict TLS defaults, even when model
        # discovery and the connector accept a less constrained chain.
        usage = ['-purpose','sslserver','-verify_ip',address] if address else ['-purpose','sslclient']
        run(folder,'openssl','verify','-x509_strict','-CAfile','controller-ca.pem',*usage,name+'.pem')
    run(ROOT,'node','deploy/runner/workspace-seed.mjs',str(folder))
    suffix = hashlib.sha256(uuid.UUID(spec['resourceId']).bytes).hexdigest()[:10]
    return '52:'+':'.join(suffix[i:i+2] for i in range(0,10,2))


def controller_seed(folder):
    files = []
    for name in ('guest.json','controller-ca.pem','controller.key','controller.pem','model.key','gateway.key','gateway.pem','peer.mjs'):
        path = Path(__file__).with_name('workspace-peer.mjs') if name=='peer.mjs' else folder/name
        files.append(dict(path='/run/check/'+name,permissions='0600',encoding='b64',
                          content=base64.b64encode(path.read_bytes()).decode()))
    cfg = dict(write_files=files, runcmd=[['systemd-run','--no-block','--unit=hqo-check',
        '--working-directory=/run/check','/opt/node/bin/node','peer.mjs']])
    (folder/'peer.config').write_text('#cloud-config\n'+json.dumps(cfg)+'\n')
    (folder/'peer.meta').write_text('instance-id: '+str(uuid.uuid4())+'\n')
    mac = '52:54:00:0b:26:01'
    (folder/'peer.net').write_text(json.dumps(dict(version=2,ethernets=dict(link={
        'match':{'macaddress':mac},'dhcp4':False,'dhcp6':False,'link-local':[],'accept-ra':False,
        'addresses':[PEER+'/30']}))))
    run(folder,'cloud-localds','--network-config=peer.net','peer.iso','peer.config','peer.meta')
    (folder/'report').write_bytes(bytes(65536))
    return mac


def xml(folder, role, mac):
    domain = ET.fromstring(base.builder_xml(folder))
    domain.find('name').text = 'harniqo-check-'+role+'-'+uuid.uuid4().hex
    devices = domain.find('devices')
    disks = devices.findall('disk')
    devices.remove(disks[2])
    if role=='peer':
        disks[0].find('source').set('file',str(folder/'peer.raw'))
        disks[1].find('source').set('file',str(folder/'report'))
        disks[1].remove(disks[1].find('readonly'))
        disks[3].find('source').set('file',str(folder/'peer.iso'))
    else:
        devices.remove(disks[1])
    local, remote = PORTS if role=='guest' else PORTS[::-1]
    nic = ET.SubElement(devices,'interface',type='udp')
    ET.SubElement(nic,'mac',address=mac)
    source = ET.SubElement(nic,'source',address='127.0.0.1',port=str(remote))
    ET.SubElement(source,'local',address='127.0.0.1',port=str(local))
    ET.SubElement(nic,'model',type='virtio')
    return ET.tostring(domain,encoding='unicode')


def release(conn, vm):
    name = vm.name()
    vm.destroy()
    if any(v.name()==name for v in conn.listAllDomains()):
        raise ValueError('domain_not_released')
    print('released',name,flush=True)


def validate_result(report):
    required = ('finished','passed','toolRead','foreignDenied','receiptRecovered','replyMatched','writerExited',
                'foreignInputDenied','conflictingReplayDenied')
    if (not isinstance(report,dict) or any(report.get(key) is not True for key in required)
            or type(report.get('resumedAt')) is not int or report['resumedAt']!=17
            or report.get('phase')!='done' or report.get('status')!='completed'
            or type(report.get('requests')) is not int or report['requests']!=2 or type(report.get('steps')) is not int or report['steps']!=1
            or 'providerFailure' in report or 'failure' in report or 'rejected' in report
            or type(report.get('deniedDiscovery',0)) is not int or not 0<=report.get('deniedDiscovery',0)<=11):
        raise ValueError('workspace_check_failed')


def execute(folder, disks, domains):
    import libvirt
    qemu = pwd.getpwnam('libvirt-qemu').pw_uid
    if qemu in (0,os.geteuid()):
        raise ValueError('separate_qemu_identity_required')
    for path in disks:
        run(folder,'setfacl','-m',f'u:{qemu}:rw-',path)
    for path in ('seed.iso','peer.iso'):
        run(folder,'setfacl','-m',f'u:{qemu}:r--',path)
    run(folder,'setfacl','-m',f'u:{qemu}:--x','.')
    with contextlib.closing(libvirt.open('qemu:///system')) as conn:
        for port in PORTS:
            with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as sock:
                sock.bind(('127.0.0.1',port))
        with contextlib.ExitStack() as cleanup:
            for desc in domains:
                vm = conn.createXML(desc,libvirt.VIR_DOMAIN_START_VALIDATE | libvirt.VIR_DOMAIN_START_AUTODESTROY)
                cleanup.callback(release,conn,vm)
                print('started',vm.name(),flush=True)
            until = time.monotonic()+260
            while time.monotonic()<until:
                raw = (folder/'report').read_bytes().rstrip(b'\0')
                if raw:
                    try:
                        report = json.loads(raw)
                    except ValueError:
                        time.sleep(1)
                        continue
                    if report.get('finished'):
                        return report
                time.sleep(1)
            raise ValueError('pair_timeout')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--images-root',type=Path,required=True)
    parser.add_argument('--receipt',type=Path,required=True)
    args = parser.parse_args()
    os.umask(0o077)
    if os.geteuid()==0:
        raise ValueError('non_root_required')
    pins = json.loads(args.receipt.read_bytes())
    root = args.images_root
    disk = base.resolve(root,pins['sha256'],pins['manifest_sha256'],pins['image_id'],pins['adapter_sha256'])
    if shutil.disk_usage(root/'vm').free < 90*base.GIB:
        raise ValueError('insufficient_capacity')
    with tempfile.TemporaryDirectory(prefix='.pair-', dir=root/'vm') as temp:
        folder = Path(temp)
        mac = seed(folder,pins)
        peer = controller_seed(folder)
        for name in ('workspace.raw','peer.raw'):
            run(folder,'cp','--sparse=always','--reflink=auto','--',str(disk),name,timeout=180)
            (folder/name).chmod(0o600)
            if base.digest(folder/name)!=pins['sha256']:
                raise ValueError('copy_mismatch')
        result = execute(folder,['workspace.raw','peer.raw','report'],[xml(folder,'guest',mac),xml(folder,'peer',peer)])
    print(json.dumps(dict(result,base_sha256=pins['sha256'],provider='scripted'),sort_keys=True),flush=True)
    validate_result(result)


if __name__=='__main__':
    main()
