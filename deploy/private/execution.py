#!/usr/bin/env python3
"""Stage a private workspace host. Never register a Runner or change libvirt/systemd."""
import argparse
from dataclasses import dataclass
from datetime import datetime, timezone
import fcntl
import stat
from hashlib import sha256
import grp
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit
from uuid import UUID
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT/'deploy/private'))
from apps.runner.resource_broker.workspace_network import SlotNetwork
from control import secure, write, require, FORMAT

HOST = Path('/var/lib/harniqo-execution')
ROLES = ('preparer', 'runner', 'gateway')
SCOPE = ('organizationId','projectId','executionTargetId','platformEpoch')
PINS = ('base_sha256','base_manifest_sha256','adapter_sha256','image_digest')


def reservations(plan):
    if 'slotReservations' not in plan:
        return {}
    limits=plan['slotReservations']
    require(isinstance(limits,dict) and set(limits)=={'interactive','trial'}
            and all(type(n) is int and n>=0 for n in limits.values())
            and sum(limits.values())<=len(plan['slots']), 'invalid workspace reservations')
    return {key+'_reserve':value for key,value in limits.items()}


def validate(plan):
    fields = {'accounts','platformOrigin','platformId','runnerId','recoveryGeneration',
              'imagesRoot','base','slots','routes',*SCOPE}
    require(set(plan)-{'mcpDirectory','slotReservations'}==fields and set(plan['accounts'])=={*ROLES,'readGroup'},
            'wrong execution plan fields')
    if 'mcpDirectory' in plan:
        folder=Path(plan['mcpDirectory'])
        require(folder.is_absolute() and str(folder)==plan['mcpDirectory'] and '..' not in folder.parts
                and folder.name=='mcp','invalid gateway MCP directory')
    for name in plan['accounts'].values():
        require(re.fullmatch('[a-z_][a-z0-9_-]{0,30}',name) and name!='root','invalid account')
    for name in ('platformId','runnerId',*SCOPE):
        require(str(UUID(plan[name]))==plan[name], 'invalid execution scope')
    require(type(plan['recoveryGeneration']) is int and 1<=plan['recoveryGeneration']<=9007199254740991,
            'invalid recovery generation')
    origin = plan['platformOrigin']
    require(re.fullmatch(r'https://[a-z0-9][a-z0-9.-]*:10[0-9]{3}',origin)
            and 10000<=urlsplit(origin).port<=10100 and urlsplit(origin).port!=10023,'invalid Runner API')
    path = Path(plan['imagesRoot'])
    require(path.is_absolute() and path.name=='images' and '..' not in path.parts
            and str(path)==plan['imagesRoot'], 'invalid images root')
    pins = plan['base']
    require(set(pins)==set(PINS) and all(re.fullmatch(('sha256:' if k=='image_digest' else '')+'[a-f0-9]{64}',v)
            for k,v in pins.items()),'invalid base pins')
    networks = [SlotNetwork(**item) for item in plan['slots']]
    require(1<=len(networks)<=50, 'expected 1 to 50 slots')
    reservations(plan)
    used = set()
    for net in networks:
        for item in (net.network_id, *net.names(net.network_id), net.guest_ip, net.gateway_ip,
                     net.connector_port, net.model_port):
            require(item not in used, 'duplicate slot, network, address or port')
            used.add(item)
    require(isinstance(plan['routes'], list) and plan['routes'], 'model routes required')
    for route in plan['routes']:
        require(set(route)=={'endpointRef','secretRef','providerBase','providerGrantFile'}, 'invalid route fields')
        pair = (route['endpointRef'],route['secretRef'])
        require(all(str(UUID(v))==v for v in pair) and pair not in used, 'invalid or duplicate model reference')
        used.add(pair)
        require(re.fullmatch(r'https://[a-z0-9][a-z0-9.-]*(?::[0-9]{1,5})?/(?:[a-zA-Z0-9_-]+/)*v1',
                             route['providerBase']) and urlsplit(route['providerBase']).port!=0,'invalid provider base')
        file = Path(route['providerGrantFile'])
        require(file.is_absolute() and '..' not in file.parts and str(file)==route['providerGrantFile'],
                'invalid binding path')
    return networks


def identities(accounts):
    users = {role:pwd.getpwnam(accounts[role]) for role in ROLES}
    group = grp.getgrnam(accounts['readGroup'])
    require(group.gr_gid>0 and len({u.pw_uid for u in users.values()})==3 and all(
            u.pw_uid>0 and u.pw_gid>0 and group.gr_gid in os.getgrouplist(u.pw_name,u.pw_gid)
            for u in users.values()),'three distinct non-root accounts in the slot group required')
    members = set(group.gr_mem) | {u.pw_name for u in pwd.getpwall() if u.pw_gid==group.gr_gid}
    require(members=={u.pw_name for u in users.values()}, 'slot group must contain only the three accounts')
    return users, group.gr_gid


def tls_pair(tmp, name, ip=None):
    def openssl(*args):
        subprocess.run(['openssl',*args],check=True,cwd=tmp,stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=20)
    controller = ip is None
    extensions = ['basicConstraints=critical,CA:FALSE','keyUsage=critical,digitalSignature',
                  'extendedKeyUsage='+('clientAuth' if controller else 'serverAuth')]
    if ip:
        extensions.append('subjectAltName=IP:'+ip)
    (tmp/'leaf.ext').write_text('\n'.join(extensions)+'\n')
    options = ['-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes','-sha256']
    openssl('req','-x509',*options,'-days','370','-subj','/CN=harniqo-'+name+'-ca',
            '-addext','basicConstraints=critical,CA:TRUE','-addext','keyUsage=critical,keyCertSign,cRLSign',
            '-keyout','ca.key','-out','ca.pem')
    openssl('req','-new',*options,'-subj','/CN=harniqo-'+name,'-keyout','leaf.key','-out','leaf.csr')
    openssl('x509','-req','-in','leaf.csr','-CA','ca.pem','-CAkey','ca.key','-set_serial','0x'+secrets.token_hex(16),
            '-days','365','-sha256','-extfile','leaf.ext','-out','leaf.pem')
    openssl('verify','-CAfile','ca.pem','-purpose','sslclient' if controller else 'sslserver',
            *([] if controller else ['-verify_ip',ip]),'leaf.pem')
    return tuple((tmp/n).read_bytes() for n in ('leaf.key','leaf.pem','ca.pem'))


def unit(name, account, program, env, writable=None, *, root=ROOT):
    lines = ['[Unit]', 'Description=Harniqo private '+name,'After=network-online.target harniqo-private-link.service',
             '[Service]','Type=exec','UMask=0077','NoNewPrivileges=yes','Restart=on-failure','RestartSec=5',
             'TimeoutStopSec=60','WorkingDirectory='+str(root), 'ExecStart='+str(root/'node/bin/node')+' '+program]
    if account:
        lines.extend(['User='+account,'ProtectSystem=strict','ProtectHome=read-only','PrivateTmp=yes',
                      'CapabilityBoundingSet=', 'ReadWritePaths='+str(writable)])
    if name=='runner':
        lines.append('RestartPreventExitStatus=73')
    lines.extend('Environment='+k+'='+str(v) for k,v in env.items())
    lines.extend(['[Install]', 'WantedBy='+('multi-user.target' if account else 'default.target')])
    return ('\n'.join(lines)+'\n').encode()


def service_units(plan, users, dest, *, root=ROOT, installed=False):
    prep, runner, gateway = (dest/name for name in ROLES)
    units = {}
    for i in range(1,len(plan['slots'])+1):
        stem = 'slot-'+str(i)
        units['harniqo-model-'+str(i)+'.service'] = unit(stem,users['gateway'].pw_name,
            'apps/control-plane/main-workspace-model.ts',dict(HARNIQO_WORKSPACE_MODEL_FILE=gateway/(stem+'.json')),
            dest/('status-'+str(i)),root=root)
    units['harniqo-private-preparer.service'] = unit('preparer',None,'apps/control-plane/main-preparer.ts',dict(
        HARNIQO_PREPARATION_HOST_FILE=prep/'config.json',HARNIQO_PREPARATION_DATABASE_URL_FILE=prep/'database-url',
        HARNIQO_PLATFORM_EPOCH=plan['platformEpoch']),root=root)
    units['harniqo-private-runner.service'] = unit('runner',users['runner'].pw_name,
        'apps/runner/supervisor/service.mjs '+str(runner/'config.json')+(' --installed' if installed else ''),
        {},runner/'state',root=root)
    return units


class EnrollmentError(ValueError):
    # Only fixed messages and known field names, never the ticket contents.
    pass


@dataclass(frozen=True, repr=False)
class Credentials:
    issuer: bytes
    trust: bytes
    token: bytes
    expires: datetime | None


def read_plan(source, build, expected_digest):
    plan=json.loads(secure(source/'plan.json'))
    issuer=secure(source/'broker.key')
    trust=secure(source/'trust.pem')
    path=source/'enrollment.json'
    legacy=source/'enrollment.token'
    expires=None
    if expected_digest is None and not os.path.lexists(path):
        token=secure(legacy)
    else:
        if not expected_digest or os.path.lexists(legacy) or not os.path.lexists(path):
            raise EnrollmentError('provide enrollment.json and --enrollment-sha256 without enrollment.token')
        raw=secure(path)
        if sha256(raw).hexdigest()!=expected_digest:
            raise EnrollmentError('enrollment digest differs from control receipt')
        data=json.loads(raw)
        fields=('platformId','platformOrigin','runnerId',*SCOPE)
        if (set(data)!={*fields,'format','buildId','capacity','brokerSha256','trustSha256','expiresAt','token'}
                or data['format']!='harniqo.private.enrollment.v1'):
            raise EnrollmentError('unexpected private enrollment format')
        if data['buildId']!=build:
            raise EnrollmentError('control and execution releases differ')
        if type(data['capacity']) is not int or data['capacity']!=len(plan['slots']):
            raise EnrollmentError('enrolled capacity differs from slot count')
        for key in fields:
            if key in plan and plan[key]!=data[key]:
                raise EnrollmentError('enrollment differs from plan: '+key)
            plan[key]=data[key]
        if data['brokerSha256']!=sha256(issuer).hexdigest() or data['trustSha256']!=sha256(trust).hexdigest():
            raise EnrollmentError('broker key or Runner trust bundle differs from control site')
        expires=datetime.fromisoformat(data['expiresAt'])
        if expires.tzinfo is None or expires<=datetime.now(timezone.utc):
            raise EnrollmentError('enrollment ticket expired')
        token=(data['token']+'\n').encode()
    require(len(issuer)==32,'invalid issuer')
    require(re.fullmatch(rb'[a-zA-Z0-9_-]{43}',token.strip()),'invalid enrollment ticket')
    validate(plan)
    return plan,Credentials(issuer,trust,token,expires)


def render(source, stage, dest, plan, users, build, credentials):
    networks = validate(plan)
    for folder in (*ROLES, 'operator','preparer/state','runner/state'):
        (stage/folder).mkdir(mode=0o700)
    prep, runner, gateway = (stage/name for name in ROLES)
    final_p, final_r, final_g = (dest/name for name in ROLES)
    operator = stage/'operator'
    issuer=credentials.issuer
    write(prep/'broker.key',issuer)
    for role, folder in [('provisioner',prep), ('model_gateway',gateway)]:
        value = secure(source/(role+'.database-url'))
        require(urlsplit(value.decode().strip()).username=='harniqo_'+role, 'wrong database role')
        write(folder/'database-url',value)
    write(runner/'trust.pem',credentials.trust)
    write(runner/'enrollment.token',credentials.token)
    pins = plan['base']
    write(operator/'registration.json',dict(**pins,**reservations(plan),runner_id=plan['runnerId'],slots=len(networks),
          issuer_id=sha256(issuer).hexdigest(),recovery_generation=plan['recoveryGeneration']))
    common = {k:plan[k] for k in SCOPE}
    host = dict(**common,kind='workspace-vm',runnerId=plan['runnerId'],stateRoot=str(final_p/'state'),
                imagesRoot=plan['imagesRoot'],supervisorUid=users['runner'].pw_uid,supervisorGid=users['runner'].pw_gid,
                imageId=pins['image_digest'],baseSha256=pins['base_sha256'],baseManifestSha256=pins['base_manifest_sha256'],
                adapterSha256=pins['adapter_sha256'],issuerKeyFile=str(final_p/'broker.key'),
                controllerCertFile=str(final_p/'controller.pem'),controllerCaFile=str(final_p/'controller-ca.pem'),
                slots=[],routes=[dict(endpointRef=r['endpointRef'],secretRef=r['secretRef'],
                    modelPath=urlsplit(r['providerBase']).path) for r in plan['routes']])
    managed = dict(runnerId=plan['runnerId'],capacity=len(networks),slots=[],brokerUid=users['preparer'].pw_uid,
                   brokerGid=users['preparer'].pw_gid,gatewayUid=users['gateway'].pw_uid,
                   certFile=str(final_r/'controller.pem'),keyFile=str(final_r/'controller.key'))
    supervisor = dict(**common,platformOrigin=plan['platformOrigin'],platformId=plan['platformId'],buildId=build,
                      stateDirectory=str(final_r/'state'),platformCaFile=str(final_r/'trust.pem'),
                      tokenFile=str(final_r/'enrollment.token'),targets=[],managedWorkspaces=managed)
    with tempfile.TemporaryDirectory(dir=stage) as private:
        tmp = Path(private)
        key, cert, ca = tls_pair(tmp,'controller')
        write(runner/'controller.key',key)
        write(runner/'controller.pem',cert)
        write(prep/'controller.pem',cert)
        write(prep/'controller-ca.pem',ca)
        for i, net in enumerate(networks,1):
            ipc, status = 'ipc-'+str(i), 'status-'+str(i)
            (stage/ipc).mkdir()
            (stage/status).mkdir()
            slot = dict(networkId=net.network_id,directory=str(dest/ipc),guestIp=net.guest_ip,connectorPort=net.connector_port)
            status_file = str(dest/status/'ready')
            master = secrets.token_bytes(32)
            stem = 'slot-'+str(i)
            key, cert, ca = tls_pair(tmp,stem,net.gateway_ip)
            for folder in [prep,gateway]:
                write(folder/(stem+'.master'),master)
                write(folder/(stem+'.ca'),ca)
            write(gateway/(stem+'.key'),key)
            write(gateway/(stem+'.pem'),cert)
            managed['slots'].append(dict(**slot,statusFile=status_file))
            host['slots'].append(dict(**slot,gatewayIp=net.gateway_ip,modelPort=net.model_port,
                    gatewayCaFile=str(final_p/(stem+'.ca')),modelKeyFile=str(final_p/(stem+'.master'))))
            model = dict(kind='workspace-vm',runnerId=plan['runnerId'],brokerUid=managed['brokerUid'],
                     networkId=net.network_id,directory=slot['directory'],statusFile=status_file,
                     host=net.gateway_ip,guest=net.guest_ip,port=net.model_port,routes=plan['routes'],
                     certFile=str(final_g/(stem+'.pem')),keyFile=str(final_g/(stem+'.key')),
                     caFile=str(final_g/(stem+'.ca')),databaseFile=str(final_g/'database-url'),
                     modelKeyFile=str(final_g/(stem+'.master')))
            if 'mcpDirectory' in plan:
                model['mcpDirectory']=plan['mcpDirectory']
            write(gateway/(stem+'.json'),model)
            for name, method in [('network',net.network),('nwfilter',net.filter)]:
                write(operator/(stem+'.'+name+'.xml'),ET.tostring(method(net.network_id)))
    write(runner/'config.json',supervisor)
    write(prep/'config.json',host)
    for name,content in service_units(plan,users,dest).items():
        write(operator/name,content)
    write(operator/'plan.json',plan)
    # Retain the first-install file set outside the writable service directories.
    fingerprints={}
    for role in ROLES:
        fingerprints[role]={p.name:sha256(secure(p)).hexdigest()
                            for p in (stage/role).iterdir() if p.is_file()}
    write(operator/'fingerprints.json',fingerprints)


def protected(folder):
    require(folder.is_absolute() and folder.resolve(strict=True)==folder and folder.is_dir(),
            'expected absolute physical directory')
    for path in [folder,*folder.parents]:
        require(path.stat().st_uid==0 and not path.stat().st_mode & 0o022, 'directory must be administrator-owned')


def shared(plan, users):
    for i in range(1,len(plan['slots'])+1):
        yield 'ipc-'+str(i), users['preparer'].pw_uid
        yield 'status-'+str(i), users['gateway'].pw_uid


def no_acl(path):
    require(not {'system.posix_acl_access','system.posix_acl_default'}.intersection(os.listxattr(path)),
            'additional ACLs on slot directory')


def prepare(source, build, expected_digest=None):
    protected(source)
    require(not source.stat().st_mode & 0o077, 'input must be private')
    require(not os.path.lexists(HOST), 'execution directory already exists')
    plan,credentials=read_plan(source,build,expected_digest)
    users,gid=identities(plan['accounts'])
    with tempfile.TemporaryDirectory(dir=HOST.parent) as tmp:
        stage=Path(tmp)/'layout'
        stage.mkdir(mode=0o700)
        no_acl(stage)
        render(source,stage,HOST,plan,users,build,credentials)
        # A root-only temporary parent keeps every path inaccessible until publication.
        for name,uid in shared(plan,users):
            path=stage/name
            no_acl(path)
            os.chown(path,uid,gid)
            path.chmod(0o750)
        for name,u in users.items():
            directory=stage/name
            for path in [*directory.rglob('*'),directory]:
                os.chown(path,u.pw_uid,u.pw_gid)
                path.chmod(0o700 if path.is_dir() else 0o600)
        stage.chmod(0o711)
        expires=credentials.expires
        if expires is not None and expires<=datetime.now(timezone.utc):
            raise EnrollmentError('enrollment ticket expired while preparing the host')
        stage.rename(HOST)


def check(*, upgrade=False):
    protected(HOST/'operator')
    plan=json.loads(secure(HOST/'operator/plan.json'))
    networks=validate(plan)
    users,gid=identities(plan['accounts'])
    for name,uid in shared(plan,users):
        path=HOST/name
        st=path.lstat()
        require(stat.S_ISDIR(st.st_mode) and (st.st_uid,st.st_gid,stat.S_IMODE(st.st_mode))==(uid,gid,0o750),
                'slot ownership or mode changed')
        no_acl(path)

    fingerprints=json.loads(secure(HOST/'operator/fingerprints.json'))

    if upgrade:
        # A consumed enrollment ticket may have been removed. Never require it
        # or rewrite the fingerprint ledger for an already registered host.
        fingerprints['runner'].pop('enrollment.token',None)

    def run(role,*args,expected=None):
        u=users[role]
        print('Checking',role,Path(args[1]).name,flush=True)
        subprocess.run(args,check=True,user=u.pw_uid,group=u.pw_gid,extra_groups=os.getgrouplist(u.pw_name,u.pw_gid),
                       cwd=ROOT,env={'PATH':'/usr/bin:/bin','HOME':u.pw_dir},input=json.dumps(expected).encode(),
                       stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=600)

    node=ROOT/'node/bin/node'
    for role in ROLES:
        run(role,node,'deploy/private/check-execution.mjs',role,HOST/role,str(len(networks)),
            plan['organizationId'],plan['projectId'],plan['runnerId'],'upgrade' if upgrade else 'install',expected=fingerprints[role])
    pins=plan['base']
    run('preparer','/usr/bin/python3','-I','-B','scripts/deploy/workspace_vm_base.py','verify',
        '--images-root',plan['imagesRoot'],'--image-id',pins['image_digest'],'--base-sha256',pins['base_sha256'],
        '--base-manifest-sha256',pins['base_manifest_sha256'],'--adapter-sha256',pins['adapter_sha256'])


def main():
    os.umask(0o077)
    parser=argparse.ArgumentParser(description=__doc__)
    actions=parser.add_subparsers(dest='action',required=True)
    setup=actions.add_parser('prepare')
    setup.add_argument('--input',type=Path,required=True)
    setup.add_argument('--enrollment-sha256',help='digest from runner-enroll-private receipt')
    actions.add_parser('check')
    args=parser.parse_args()
    require(sys.platform=='linux' and os.getuid()==0 and ROOT.is_relative_to('/opt')
            and re.fullmatch('/[a-zA-Z0-9_./-]+',str(ROOT)), 'run installed release as Linux administrator')
    protected(ROOT)
    protected(HOST.parent)
    release=json.loads((ROOT/'release.json').read_text())
    require(release['identity']=='runner' and release['format']==FORMAT and
            re.fullmatch('[a-f0-9]{40}',release['revision']), 'expected installed runner package')
    with open('/run/harniqo-private-execution.lock','a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        if args.action=='prepare':
            prepare(args.input,release['revision'],args.enrollment_sha256)
        else:
            check()


if __name__=='__main__':
    try:
        main()
    except EnrollmentError as error:
        sys.exit('Execution setup failed: '+str(error))
    except (OSError,ValueError,KeyError,TypeError,subprocess.SubprocessError) as error:
        sys.exit('Execution setup failed: '+type(error).__name__)
