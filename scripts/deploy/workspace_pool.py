"""Lifecycle of an operator-reserved Linux slot, invoked by the private preparation host."""
from argparse import Namespace
import fcntl
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
import shutil
import ssl
import stat
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET

from apps.runner import resource_broker as broker
from apps.runner.resource_broker import service
from apps.runner.resource_broker.workspace_network import SlotNetwork
from scripts.deploy.workspace_vm_slot import provision, slot_spec

ROOT = Path(__file__).resolve().parents[2]
SHA = lambda data: hashlib.sha256(data).hexdigest()
FENCE = 'resource_conflict'


def require(condition, code=FENCE):
    if not condition:
        raise ValueError(code)


def read(path):
    return json.loads(broker._read_private(path,limit=65536))


def certificate_hash(path):
    pem=broker._read_private(path,limit=32768).decode('ascii').strip()
    require(pem.count('-----BEGIN CERTIFICATE-----')==1,'configuration_unavailable')
    return SHA(ssl.PEM_cert_to_DER_cert(pem))


def freeze(path, data):
    if path.exists():
        require(broker._read_private(path,limit=65536)==data)
    else:
        broker._atomic_private(path,data)


def command(args,timeout=45):
    return subprocess.run(args,check=True,timeout=timeout,stdin=subprocess.DEVNULL,
                          cwd=ROOT,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL).stdout.decode().strip()


def publish(directory, record):
    # The IPC group can read only this projection and the public guest leaf.
    # All host paths, key material and broker state stay in private storage.
    target=directory/'target.json'
    data=broker._json(record)
    if target.exists():
        file_id(target)
        st=target.stat()
        require(st.st_uid==os.geteuid() and st.st_gid==directory.stat().st_gid
                and stat.S_IMODE(st.st_mode)==0o640 and target.read_bytes()==data)
        return
    with tempfile.NamedTemporaryFile(dir=directory,delete=False) as pending:
        pending.write(data)
        pending.flush()
        os.fchown(pending.fileno(),-1,directory.stat().st_gid)
        os.fchmod(pending.fileno(),0o640)
        os.fsync(pending.fileno())
    os.replace(pending.name,target)
    broker._fsync_directory(directory)


def unit(role, config, digest):
    require(role in ('watch','serve'))
    def quote(value):
        require(not any(c in str(value) for c in '\n\r\x00'))
        return '"'+str(value).replace('\\','\\\\').replace('"','\\"').replace('%','%%')+'"'
    require(not any(c in str(ROOT) for c in '\n\r\x00'))
    return f"""[Unit]
Description=Harniqo workspace {role}
[Service]
Type=exec
WorkingDirectory={str(ROOT).replace('%','%%')}
ExecStart=:/usr/bin/python3 -B -E -s -m apps.runner.resource_broker.service {role} --config {quote(config)} --sha256 {digest}
Restart=on-failure
RestartSec=2
UMask=0077
NoNewPrivileges=true
[Install]
WantedBy=default.target
""".encode()


def systemctl(*args):
    return command(['/usr/bin/systemctl','--user',*args],timeout=90)


def fragment(path):
    value=systemctl('show','-p','FragmentPath','--value',path.name)
    return Path(value).resolve(strict=True) if value else None


def physical_idle(network, resource):
    network.check_installed(resource,broker._virsh)
    name=network.names(resource)[0]
    xml=ET.fromstring(broker._virsh('net-dumpxml',name))
    require(int(xml.get('connections','0'))==0,'instance_busy')
    ids={broker._uuid(v.strip()) for v in broker._virsh('list','--all','--uuid').splitlines() if v.strip()}
    require(resource not in ids,'instance_busy')


class Placement:
    def __init__(self,profile,plan,node,installation=None):
        self.installation=installation
        self.p,self.plan,self.node=profile,plan,node
        self.guest=plan['guest']
        self.binding=self.guest['profile']['binding']
        self.slot=profile['slots'][plan['number']-1]
        self.resource=broker._uuid(self.guest['resourceId'])
        self.workspace=broker._uuid(self.binding['workspaceId'])
        self.net=SlotNetwork(**self.guest['network'],network_id=self.slot['networkId'])
        self.root=Path(profile['stateRoot'])
        self.images=Path(profile['imagesRoot'])
        self.instances=self.images/'vm/instances'
        self.disk=self.instances/self.workspace
        self.ipc=Path(self.slot['directory'])
        self.owner=self.root/('slot-'+str(plan['number'])+'.json')
        self.folder=self.root/self.resource
        self.source=self.folder/'source'
        self.config=self.folder/'broker.json'
        self.target=self.ipc/'target.json'
        self.retired=self.folder/'retired.json'
        self.identity={'resource':self.resource,'workspace':self.workspace,
                       'plan':SHA(broker._json([plan,self.slot,profile['imagesRoot'],profile['runnerId'],
                                               profile['baseSha256'],profile['baseManifestSha256']]))}

    def inputs(self):
        if not self.source.exists():
            with tempfile.TemporaryDirectory(dir=self.folder,prefix='.seed-') as tmp:
                source=Path(tmp)/'source'
                source.mkdir(mode=0o700)
                broker._atomic_private(source/'guest.json',broker._json(self.guest))
                for name,path in [('controller.pem',self.p['controllerCertFile']),
                                  ('controller-ca.pem',self.p['controllerCaFile']),
                                  ('gateway-ca.pem',self.slot['gatewayCaFile'])]:
                    broker._atomic_private(source/name,broker._read_private(Path(path),limit=32768))
                master=broker._read_private(Path(self.slot['modelKeyFile']),limit=32,exact=32)
                key=hmac.digest(master,b'harniqo-workspace-v1\0'+self.resource.encode(),'sha256')
                broker._atomic_private(source/'model.key',key)
                command(['/usr/bin/openssl','req','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1',
                         '-x509','-nodes','-sha256','-days','365','-subj','/CN='+self.resource,
                         '-addext','basicConstraints=critical,CA:FALSE','-addext','extendedKeyUsage=serverAuth',
                         '-addext','subjectAltName=IP:'+self.net.guest_ip,
                         '-keyout',str(source/'guest.key'),'-out',str(source/'guest.pem')])
                for name in ('guest.key','guest.pem'):
                    (source/name).chmod(0o600)
                digest=command([self.node,'deploy/runner/workspace-seed.mjs',str(source),self.net.network_id])
                require(digest==SHA(broker._read_private(source/'seed.iso',limit=16*1024**2)))
                for f in source.iterdir():
                    with f.open('rb') as stream:
                        os.fsync(stream.fileno())
                broker._fsync_directory(source)
                os.rename(source,self.source)
                broker._fsync_directory(self.folder)
        broker._directory(self.source,private=True)
        require(read(self.source/'guest.json')==self.guest)
        return SHA(broker._read_private(self.source/'seed.iso',limit=16*1024**2))

    def arguments(self,seed_sha):
        return Namespace(installation=self.installation,images_root=self.images,base_sha256=self.p['baseSha256'],
            base_manifest_sha256=self.p['baseManifestSha256'],image_id=self.p['imageId'],
            adapter_sha256=self.p['adapterSha256'],seed=self.source/'seed.iso',seed_sha256=seed_sha,
            organization_id=self.binding['organizationId'],workspace_id=self.workspace,resource_id=self.resource,
            template_id='managed-'+self.resource,**vars(self.net))

    def configure(self,result):
        issuer=Path(self.p['issuerKeyFile'])
        require(SHA(broker._read_private(issuer,limit=32,exact=32))==self.plan['issuer'],'configuration_unavailable')
        journal=self.folder/'journal.key'
        if not journal.exists():
            require(not self.config.exists())
            broker._atomic_private(journal,secrets.token_bytes(32))
        state=self.folder/'ledger'
        spec=dict(schema_version=1,broker_identity=dict(uid=os.getuid(),gid=os.getgid()),
            state_dir=str(state),channel_root=str(self.folder),images_root=str(self.instances),
            ipc_directory=str(self.ipc),issuer_key_file=str(issuer),journal_key_file=str(journal),
            lease=dict(max_seconds=120,max_clock_skew_seconds=5),templates=[result['template']],
            peers=[dict(uid=self.p['supervisorUid'],gid=self.p['supervisorGid'],resources=[
                dict(resource_id=self.resource,organization_id=self.binding['organizationId'],
                     workspace_id=self.workspace,operations=['ensure','observe','renew','revoke'])])])
        data=broker._json(spec)
        freeze(self.config,data)
        digest=SHA(data)
        config=service.load_configuration(self.config,expected_sha256=digest)
        if not state.exists() or not any(state.iterdir()):
            require(not (self.folder/'initialized').exists())
            service.initialize(config)
        service._check(config)
        service._broker(config)
        freeze(self.folder/'initialized',digest.encode())
        return digest

    def unit_file(self,role):
        return self.folder/f'harniqo-workspace-{role}-{self.resource}.service'

    def start(self,digest):
        for role in ('watch','serve'):
            path=self.unit_file(role)
            freeze(path,unit(role,self.config,digest))
            systemctl('enable','--now',str(path))
            require(fragment(path)==path,'host_unavailable')
        for _ in range(80):
            if (self.ipc/'broker.sock').is_socket():
                for role in ('watch','serve'):
                    require(systemctl('is-active',self.unit_file(role).name)=='active','host_unavailable')
                return
            time.sleep(.1)
        raise ValueError('host_unavailable')

    def prepare(self):
        require(not self.retired.exists() and not (self.folder/'retiring.json').exists())
        if not self.owner.exists():
            require(not self.disk.exists() and not self.config.exists() and not self.target.exists()
                    and not self.source.exists() and not (self.folder/'receipt.json').exists())
        freeze(self.owner,broker._json(self.identity))
        if not self.disk.exists():
            require(not self.config.exists() and not (self.folder/'receipt.json').exists())
            physical_idle(self.net,self.resource)
            require(shutil.disk_usage(self.images).free>=broker.WORKSPACE_DISK_BYTES+50*1024**3,'capacity_unavailable')
        if self.target.exists():
            file_id(self.target)
            require(json.loads(self.target.read_bytes())['resourceId']==self.resource)
        seed=self.inputs()
        args=self.arguments(seed)
        if self.installation is None:
            result=provision(args)
        else:
            from scripts.deploy.workspace_vm_transfer import install_disk
            result=provision(args,install=lambda disk: install_disk(self,disk))
        receipt=result['managed_receipt']
        freeze(self.folder/'receipt.json',broker._json(receipt))
        digest=self.configure(result)
        self.start(digest)
        meta=self.guest['profile']['configurationProfile']
        record={k:self.binding[k] for k in ('organizationId','projectId','executionTargetId','platformEpoch','workspaceId','runtimeInstanceId')}
        record.update(runnerId=self.p['runnerId'],resourceId=self.resource,networkId=self.net.network_id,
            templateId=receipt['template_id'],configurationSha256=meta['configurationSha256'],
            brokerConfigurationSha256=receipt['configuration_sha256'],endpointRef=meta['endpointRef'],
            secretRef=meta['secretRef'],modelPath=self.guest['modelPath'],network=self.guest['network'],
            controllerSha256=certificate_hash(self.source/'controller.pem'),
            gatewayCaSha256=certificate_hash(self.source/'gateway-ca.pem'),
            guestCertificate=broker._read_private(self.source/'guest.pem',limit=16384).decode(),
            modelKeySha256=SHA(broker._read_private(self.source/'model.key',limit=32,exact=32)))
        publish(self.ipc,record)
        return receipt if self.installation is None else dict(receipt,installation=self.installation)

    def stop(self,role):
        path=self.unit_file(role)
        if not path.exists():
            return
        digest=broker._read_private(self.folder/'initialized',limit=64,exact=64).decode()
        require(broker._read_private(path,limit=4096)==unit(role,self.config,digest))
        active=fragment(path)
        if active:
            require(active==path)
            systemctl('disable','--now',path.name)
        require(systemctl('show','-p','ActiveState','--value',path.name) in ('inactive','failed'),'instance_busy')

    def checked_core(self):
        digest=broker._read_private(self.folder/'initialized',limit=64,exact=64).decode()
        config=service.load_configuration(self.config,expected_sha256=digest)
        expected=read(self.folder/'receipt.json')['configuration_sha256']
        template=config.templates[0]
        require(template.disk==self.disk/'active.raw' and template.resource_id==self.resource
                and SHA(broker._json(broker._template_description(template)))==expected)
        return service._broker(config)

    def idle(self):
        physical_idle(self.net,self.resource)
        marker=self.folder/'initialized'
        if marker.exists():
            core=self.checked_core()
            with core._locked():
                records=core._load()['records']
            require(all(r['state']=='stopped' and r.get('stop_evidence') for r in records.values()),'instance_busy')
        else:
            require(not any(self.unit_file(role).exists() for role in ('serve','watch')))

    def release_disk(self):
        # Never delete an unverified path. Persist the directory and file identities
        # before the rename so a retry can resume even after a partial unlink.
        released=self.folder/'released.json'
        moved=self.instances/('.retire-'+self.resource)
        if not released.exists():
            require(not moved.exists())
            if not self.disk.exists():
                require(not self.config.exists() and not (self.folder/'receipt.json').exists())
                return
            self.idle()
            self.stop('serve')
            self.idle()
            self.stop('watch')
            broker._directory(self.instances)
            broker._directory(self.disk)
            seed=SHA(broker._read_private(self.source/'seed.iso',limit=16*1024**2))
            require(read(self.disk/'manifest.json')==slot_spec(self.arguments(seed))[1])
            files={'active.raw','seed.iso','network.xml','nwfilter.xml','manifest.json'}
            require({f.name for f in self.disk.iterdir()}==files)
            record={'dir':directory_id(self.disk),'files':{name:file_id(self.disk/name) for name in files}}
            freeze(released,broker._json(record))
        record=read(released)
        broker._directory(self.instances)
        if self.disk.exists():
            require(not moved.exists() and directory_id(self.disk)==record['dir'])
            os.rename(self.disk,moved)
            broker._fsync_directory(self.instances)
        if moved.exists():
            require(directory_id(moved)==record['dir'])
            erase(moved,record['files'])
        broker._fsync_directory(self.instances)

    def cleanup(self):
        data=broker._json(self.identity)
        if not self.retired.exists():
            freeze(self.folder/'retiring.json',data)
            if self.owner.exists():
                freeze(self.owner,data)
                if self.target.exists():
                    file_id(self.target)
                    record=json.loads(self.target.read_bytes())
                    require(record['resourceId']==self.resource and record['workspaceId']==self.workspace)
                    self.target.unlink()
                broker._fsync_directory(self.ipc)
                self.release_disk()
                if self.source.exists():
                    broker._directory(self.source,private=True)
                    erase(self.source,dict.fromkeys(('guest.json','controller.pem','controller-ca.pem',
                          'gateway-ca.pem','model.key','guest.key','guest.pem','seed.iso')))
                    broker._fsync_directory(self.folder)
            else:
                require(not self.disk.exists() and not self.config.exists() and not self.source.exists()
                        and not (self.folder/'receipt.json').exists())
        freeze(self.retired,data)
        if self.owner.exists() and read(self.owner)==self.identity:
            self.owner.unlink()
            broker._fsync_directory(self.root)

    def apply(self,action):
        require(action in ('prepare','cleanup'))
        broker._directory(self.root,private=True)
        broker._directory(self.ipc)
        info=self.ipc.stat()
        require(stat.S_IMODE(info.st_mode)==0o750 and info.st_gid in {os.getgid(),*os.getgroups()})
        # The dispatcher holds a lock on root. This lock still covers the Python
        # child if its parent is killed after handing off a command.
        fd=os.open(self.root/'allocation.lock',os.O_CREAT|os.O_RDWR|os.O_NOFOLLOW,0o600)
        try:
            fcntl.flock(fd,fcntl.LOCK_EX)
            broker._directory(self.folder,create=True,private=True)
            broker._fsync_directory(self.root)
            freeze(self.folder/'identity.json',broker._json(self.identity))
            marker=self.folder/'installation.json'
            if action=='cleanup':
                self.installation=read(marker) if marker.exists() else None
                return self.cleanup()
            if self.installation is not None:
                require(isinstance(self.installation,dict) and (marker.exists() or not self.disk.exists()))
                freeze(marker,broker._json(self.installation))
            else:
                require(not marker.exists())
            return self.prepare()
        finally:
            os.close(fd)


def directory_id(path):
    broker._directory(path)
    info=path.lstat()
    return [info.st_dev,info.st_ino]


def file_id(path):
    info=path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink==1)
    return [info.st_dev,info.st_ino]


def erase(directory,allowed):
    files=list(directory.iterdir())
    for path in files:
        identity=file_id(path)
        require(path.name in allowed and allowed[path.name] in (None,identity))
    for path in files:
        path.unlink()
    directory.rmdir()


def main():
    os.umask(0o077)
    try:
        require(sys.platform=='linux' and os.geteuid()!=0,'host_unavailable')
        raw=sys.stdin.buffer.read(131073)
        require(len(raw)<=131072,'configuration_unavailable')
        args=json.loads(raw)
        action=sys.argv[1]
        if action in ('network','nwfilter'):
            network=SlotNetwork(**args)
            xml=(network.network if action=='network' else network.filter)(network.network_id)
            print(ET.tostring(xml,encoding='unicode'))
            return
        receipt=Placement(**args).apply(action)
        print(json.dumps(dict(ok=True,receipt=receipt)))
    except Exception as error:
        code=str(error) if isinstance(error,ValueError) else None
        if code not in {FENCE,'instance_busy','capacity_unavailable','configuration_unavailable'}:
            code='host_unavailable'
        print(json.dumps(dict(ok=False,code=code)))
        sys.exit(1)


if __name__=='__main__':
    main()
