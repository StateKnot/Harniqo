#!/usr/bin/env python3
"""Render dedicated SaaS service units and assess declared capacity after a domain loss."""
import argparse
from ipaddress import IPv4Address, IPv4Network
import json
import os
from pathlib import Path
import re
import sys
import tempfile
from uuid import UUID

HERE=Path(__file__).resolve().parent
sys.path.insert(0,str(HERE))
sys.path.insert(0,str(HERE.parent/'private'))
import edge
from control import secure
from execution import validate as check_execution

DEPENDENCIES=('postgres','objects','identity','secret','runnerIngress','desktopIngress')
CLASSES=('interactive','trial','grading','flex')
ROOT='/opt/harniqo'


def need(ok,message):
    if not ok:
        raise ValueError(message)


def positive(value):
    return type(value) is int and 0<value<=2**31-1


def label(value):
    need(re.fullmatch(r'[a-z0-9][a-z0-9-]{0,47}',value),'invalid host or failure domain label')
    return value


def address(value,private=False):
    ip=IPv4Address(value)
    need(str(ip)==value and not (ip.is_unspecified or ip.is_reserved or ip.is_multicast or ip.is_link_local),
         'expected unicast IPv4')
    if private:
        need(any(ip in IPv4Network(net) for net in ('10.0.0.0/8','172.16.0.0/12','192.168.0.0/16')),
             'private management address required')
    return value


def addresses(values,private=False):
    need(isinstance(values,list) and 0<len(values)<=128,'address list required')
    result={address(v,private) for v in values}
    need(len(result)==len(values),'duplicate endpoint')
    return result


def check_resources(host):
    # The 5 GiB ceiling includes QEMU. Allow for background load, reserve at
    # least one quarter of physical capacity and keep the 50 GiB image floor.
    slots=host['slots']
    need(set(slots)==set(CLASSES) and all(type(n) is int and 0<=n<=50 for n in slots.values()),
         'invalid slot allocation')
    count=sum(slots.values())
    need(1<=count<=50 and positive(host['diskPerSlotGiB']) and host['diskPerSlotGiB']>=16,'invalid disk or slot count')
    for field,per_slot in [('cpu',2),('memoryMiB',5120),('diskGiB',host['diskPerSlotGiB'])]:
        need(isinstance(host[field],list) and len(host[field])==2,'invalid resource pair')
        total,free=host[field]
        need(positive(total) and positive(free) and free<=total,'invalid total or available resource')
        reserve=max((total+3)//4,50 if field=='diskGiB' else 0)
        need(count*per_slot+reserve<=free,host['name']+' insufficient '+field)


def surviving(site,edges,lost):
    def live(nodes):
        return [n for n in nodes if n['failureDomain']!=lost]
    controls,workers,execution=map(live,(site['controls'],site['workers'],site['execution']))
    org=site['edge']['organizationId']
    where=org+' without '+str(lost)
    need(live(edges) and controls and workers and execution,where+' loses a service')
    sse=min(sum(c['subscriptions'] for c in controls),len(live(edges))*site['edge']['connections'])
    need(sse>=site['subscriptions'],where+' lacks subscription capacity')
    slots={k:sum(node['slots'][k] for node in execution) for k in CLASSES}
    need(all(slots[k]>=site['minimumSlots'][k] for k in CLASSES),where+' lacks reserved execution capacity')
    # Every worker can observe at most four concurrent Harbor trials.
    need(len(workers)*4>=site['minimumSlots']['trial'],where+' lacks trial dispatch capacity')
    remaining={}
    for name,dep in site['dependencies'].items():
        capacity=sum(v for zone,v in dep['capacityPercent'].items() if zone!=lost)
        need(capacity>=100,where+' lacks '+name+' capacity')
        remaining[name]=capacity
    return dict(organizationId=org,lost=lost,subscriptions=sse,workerProcesses=len(workers),
                apiReplicas=len(controls),executionHosts=len(execution),slots=slots,capacityPercent=remaining)


def validate(plan):
    need(set(plan)=={'httpPort','httpsPort','edges','sites'} and plan['sites'],'invalid inventory')
    names,ips,domains=set(),set(),set()
    def node(host,extra):
        need(set(host)=={'name','address','failureDomain',*extra},'unexpected server fields')
        name=label(host['name'])
        ip=address(host['address'],True)
        need(name not in names and ip not in ips,'physical host or address reused')
        names.add(name)
        ips.add(ip)
        domains.add(label(host['failureDomain']))
    for h in plan['edges']:
        node(h,())
    public=dict(httpPort=plan['httpPort'],httpsPort=plan['httpsPort'],organizations=[])
    targets=dict.fromkeys(CLASSES,0)
    services=set()
    for site in plan['sites']:
        need(set(site)-{'mcp'}=={'edge','controls','execution','workers','runnerPort','runnerName','subscriptions',
                         'minimumSlots','dependencies','dns','modelIPs'},'invalid site fields')
        need(positive(site['runnerPort']) and 10000<=site['runnerPort']<=10100 and site['runnerPort']!=10023,
             'invalid Runner API port')
        need('replicas' not in site['edge'] and positive(site['subscriptions']),'invalid site edge')
        replicas=[]
        for h in site['controls']:
            node(h,('subscriptions','port'))
            need(positive(h['subscriptions']) and h['subscriptions']<=128 and h['port']!=site['runnerPort'],
                 'invalid API capacity or port conflict')
            replicas.append({k:h[k] for k in ('failureDomain','address','port')})
        public['organizations'].append(dict(**site['edge'],replicas=replicas))
        for name in (site['runnerName'],site['edge']['apiName'],site['edge']['host']):
            need(edge.hostname(name) not in services,'service hostname reused')
            services.add(name)
        for h in site['workers']:
            node(h,())
        for h in site['execution']:
            node(h,('slots','cpu','memoryMiB','diskGiB','diskPerSlotGiB'))
            check_resources(h)
        need(1<=len(site['execution'])<=64,'expected 1 to 64 distinct execution hosts')
        minimum=site['minimumSlots']
        need(set(minimum)==set(CLASSES) and all(type(x) is int and x>=0 for x in minimum.values())
             and all(minimum[k]>0 for k in ('interactive','trial','grading')),'invalid per-site reservations')
        for k in CLASSES:
            targets[k]+=minimum[k]
        addresses(site['dns'])
        if 'mcp' in site:
            mcp=site['mcp']
            need(set(mcp)=={'gatewayIPs','consentIPs','projections'},'invalid MCP configuration')
            addresses(mcp['gatewayIPs'])
            addresses(mcp['consentIPs'])
            refs=mcp['projections']
            need(isinstance(refs,list) and len(refs)==len(set(refs)) and len(refs)<=128
                 and all(re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.[1-9][0-9]*\.json',f)
                         for f in refs),'invalid MCP credential projection names')
        providers=addresses(site['modelIPs'])
        need(all(IPv4Address(ip).is_global or IPv4Address(ip) in IPv4Network('192.0.2.0/24')
                 for ip in providers),'use public model addresses or documentation TEST-NET-1 placeholders')
        need(set(site['dependencies'])==set(DEPENDENCIES),'missing HA dependency')
        for key,dep in site['dependencies'].items():
            need(set(dep)=={'addresses','capacityPercent'},'invalid dependency')
            addresses(dep['addresses'],key=='runnerIngress')
            for zone,capacity in dep['capacityPercent'].items():
                domains.add(label(zone))
                need(positive(capacity),'positive domain capacity required')
    protected={ip for site in plan['sites'] for k,dep in site['dependencies'].items()
               if k in ('postgres','objects','identity','secret') for ip in dep['addresses']}
    for site in plan['sites']:
        exposed=site['dns']+site['modelIPs']+site['dependencies']['runnerIngress']['addresses']
        if 'mcp' in site:
            exposed+=site['mcp']['gatewayIPs']
        need(protected.isdisjoint(exposed),'execution destination overlaps protected data service')
        for key in ('dns','modelIPs'):
            need(ips.isdisjoint(site[key]),'service address cannot be a resolver or model endpoint')
        if 'mcp' in site:
            need(ips.isdisjoint(site['mcp']['gatewayIPs']+site['mcp']['consentIPs']),'MCP overlaps fleet')
        for dep in site['dependencies'].values():
            need(ips.isdisjoint(dep['addresses']),'external dependency must be outside application hosts')
    need(sum(s['subscriptions'] for s in plan['sites'])>=100,'minimum 100 subscriptions')
    need(targets['interactive']>=2 and targets['trial']+targets['grading']>=2 and targets['flex']>=4,
         'reserve 2 interactive, 2 batch/grading and 4 flexible slots across the fleet')
    nginx=edge.render(public)
    report=[surviving(site,plan['edges'],lost) for site in plan['sites'] for lost in [None,*sorted(domains)]]
    return nginx,report


def network(allowed):
    return ['IPAddressDeny=any','IPAddressAllow='+' '.join(sorted(allowed)),
            'RestrictAddressFamilies=AF_UNIX AF_INET AF_NETLINK']


def service(role,node,site,edges):
    deps=site['dependencies']
    allowed=set(site['dns'])
    def permit(*keys):
        for key in keys:
            allowed.update(deps[key]['addresses'])
    permit('postgres','objects')
    env={'NODE_ENV':'production','HARNIQO_FLEET_NODE':node['name'],
         'HARNIQO_FLEET_RELEASE_FILE':'%d/release.json'}
    credentials=dict(HARNIQO_WORKBENCH_FILE='workbench.json',HARNIQO_ASSETS_FILE='assets.json',
                     NODE_EXTRA_CA_CERTS='trust.pem')
    extra=[]
    files=set()
    if role!='runner':
        credentials.update(HARNIQO_WORKBENCH_DATABASE_URL_FILE='control.database-url',
                           HARNIQO_DISCOVERY_FILE='discovery.json')
    if role=='dispatch':
        program='main-dispatch'
        extra.append('StateDirectory=harniqo-saas-dispatch')
        env.update(HARNIQO_HARBOR_PYTHON=ROOT+'/harbor/bin/python',
                   HARNIQO_HARBOR_SCRATCH='/var/lib/harniqo-saas-dispatch')
    elif role=='api':
        program='main'
        allowed.update(h['address'] for h in edges)
        permit('identity')
        if 'mcp' in site:
            permit('secret')
            allowed.update(site['mcp']['consentIPs'])
            files.update(['openbao.json',*site['mcp']['projections']])
            env['HARNIQO_MCP_CONSENT_DIRECTORY']='%d'
        credentials.update(HARNIQO_TLS_CERT_FILE='api.pem',HARNIQO_TLS_KEY_FILE='api.key')
        env.update(HARNIQO_CONTROL_HOST=node['address'],HARNIQO_CONTROL_PORT=node['port'],
                   HARNIQO_CONTROL_PROTOCOL='https')
    else:
        program='main-runner-api'
        permit('runnerIngress')
        credentials.update(HARNIQO_RUNNER_API_DB_FILE='runner_api.database-url',HARNIQO_TLS_CERT_FILE='runner.pem',
            HARNIQO_TLS_KEY_FILE='runner.key',HARNIQO_RUNNER_CA_FILE='runner-issuer.pem',
            HARNIQO_RUNNER_CA_KEY_FILE='runner-issuer.key',HARNIQO_VM_BROKER_KEYS_FILE='broker.keys')
        env.update(HARNIQO_RUNNER_API_HOST=node['address'],HARNIQO_RUNNER_API_PORT=site['runnerPort'])
        for host in site['execution']:
            if sum(host['slots'][k] for k in CLASSES if k!='grading'):
                files.add('execution.'+host['name']+'.key')
            if host['slots']['grading']:
                files.add('grading.'+host['name']+'.key')
    keys=sorted(files) if role=='runner' else []
    files.update(credentials.values())
    env.update({key:'%d/'+file for key,file in credentials.items()})
    lines=['[Unit]','Description=Harniqo SaaS '+role,'Wants=network-online.target','After=network-online.target',
           '[Service]','Type=exec','DynamicUser=yes','UMask=0077','PrivateTmp=yes','ProtectSystem=strict',
           'ProtectHome=yes','NoNewPrivileges=yes','CapabilityBoundingSet=','Restart=on-failure','RestartSec=5',
           'TimeoutStopSec=150','WorkingDirectory='+ROOT,'ExecStart='+ROOT+'/node/bin/node '+ROOT+
           '/apps/control-plane/'+program+'.ts',*network(allowed),*extra]
    lines.append('LoadCredential=release.json:'+ROOT+'/release.json')
    lines.extend('LoadCredential='+f+':/etc/harniqo-saas/'+role+'/'+f for f in sorted(files))
    lines.extend('Environment='+k+'='+str(v) for k,v in env.items())
    return '\n'.join(lines+['[Install]','WantedBy=multi-user.target','']),keys


def json_file(path,data):
    with path.open('x') as stream:
        json.dump(data,stream,indent=2)
        stream.write('\n')


def execution_network(path,site,host,plan,platform,used,blocked):
    needs=host['slots']
    count=sum(needs[k] for k in CLASSES if k!='grading')
    destinations=set(site['dns'])|set(site['dependencies']['runnerIngress']['addresses'])
    def restrict(name,allowed):
        folder=path/(name+'.service.d')
        folder.mkdir()
        (folder/'50-network.conf').write_text('\n'.join(['[Service]',*network(allowed),'']))
    if needs['grading']:
        restrict('harniqo-grading',destinations)
    if not count:
        return
    slots=check_execution(plan)
    need(plan.get('slotReservations',{'interactive':0,'trial':0})=={k:needs[k] for k in ('interactive','trial')},
         'workspace reservations do not match the fleet')
    need(('mcpDirectory' in plan)==('mcp' in site),'MCP gateway and site settings disagree')
    # Install under the dedicated preparation user's manager. Its child
    # Broker services are launched through systemctl --user.
    (path/'preparer-manager.conf').write_text('\n'.join(['[Service]',*network({'127.0.0.1'}),'']))
    need(len(slots)==count and plan['platformId']==platform['platform_id']
         and plan['platformEpoch']==platform['platform_epoch'] and plan['organizationId']==site['edge']['organizationId']
         and plan['platformOrigin']=='https://'+site['runnerName']+':'+str(site['runnerPort']),
         'execution plan does not match site capacity or identity')
    for key in (plan['runnerId'],plan['executionTargetId']):
        need(key not in used,'each managed host needs an independent Runner and target')
        used.add(key)
    for i,slot in enumerate(slots,1):
        subnet=IPv4Network(slot.guest_ip+'/30',strict=False)
        need(not any(ip in subnet for ip in blocked),'slot overlaps a service network address')
        restrict('harniqo-model-'+str(i),{slot.guest_ip,'127.0.0.1',*site['modelIPs'],*site['dns'],
                                         *site.get('mcp',{}).get('gatewayIPs',[])})
    restrict('harniqo-private-runner',destinations|{s.guest_ip for s in slots})


def execution_hosts(site,folder,root,platform,used,blocked):
    # Initial deployment and upgrades must use the same checked set of hosts.
    def read(name):
        return json.loads(secure(folder/name,maximum=4*1024*1024))
    need((folder/'grading.json').is_file(),'expected grading.json for each organization')
    grading=read('grading.json')
    expected={h['name'] for h in site['execution'] if h['slots']['grading']}
    need(isinstance(grading,dict) and set(grading)==expected,'wrong grading hosts')
    runners={}
    for host in site['execution']:
        name,slots=host['name'],host['slots']
        count=sum(slots[k] for k in CLASSES if k!='grading')
        plan=read(name+'.json') if count else None
        path=root/name
        path.mkdir(parents=True)
        execution_network(path,site,host,plan,platform,used,blocked)
        if count:
            runners[plan['runnerId']]=dict(kind='workspace',slots=count,project=plan['projectId'],
                target=plan['executionTargetId'],pins=dict(plan['base'],recovery_generation=plan['recoveryGeneration'],
                interactive_reserve=slots['interactive'],trial_reserve=slots['trial']))
        if slots['grading']:
            runner=grading[name]
            need(isinstance(runner,str) and str(UUID(runner))==runner and runner not in used,
                 'invalid or reused grading identity')
            used.add(runner)
            runners[runner]=dict(kind='grading',slots=slots['grading'])
    return runners


def generate(plan,inputs,destination,controls_only=False):
    nginx,report=validate(plan)
    need(destination.is_absolute() and destination.resolve()==destination and not os.path.lexists(destination),
         'expected a new absolute physical output path')
    used=set()
    audiences=set()
    registrations={}
    blocked=set()
    for site in plan['sites']:
        blocked.update(site['dns'])
        if 'mcp' in site:
            blocked.update(site['mcp']['gatewayIPs']+site['mcp']['consentIPs'])
        for dep in site['dependencies'].values():
            blocked.update(dep['addresses'])
        for kind in ('workers','controls','execution'):
            blocked.update(n['address'] for n in site[kind])
    blocked.update(e['address'] for e in plan['edges'])
    blocked={IPv4Address(ip) for ip in blocked}
    with tempfile.TemporaryDirectory(dir=destination.parent) as temp:
        root=Path(temp)/'release'
        root.mkdir(mode=0o700)
        (root/'nginx.conf').write_text(nginx)
        json_file(root/'capacity.json',report)
        for site in plan['sites']:
            org=site['edge']['organizationId']
            config=json.loads((inputs/org/'workbench.json').read_text())
            need(set(config)=={'access','platform'} and config['access']['organizationId']==org,
                 'wrong workbench organization')
            need(set(config['access'])-{'admission'}=={'organizationId','issuer','jwksUri','audience',
                'desktopClientId','accessTokenProfile','algorithm'} and all(isinstance(v,str) for v in config['access'].values())
                and config['access'].get('admission','saas')=='saas','invalid public access configuration')
            audience=(config['access']['issuer'],config['access']['audience'])
            need(audience not in audiences,'organizations sharing an issuer need distinct token audiences')
            audiences.add(audience)
            config['access']['admission']='saas'
            platform=config['platform']
            need(set(platform)=={'platform_id','platform_epoch','build_id','software_version',
                'selected_contract_version','supported_contract_versions','minimum_component_versions','feature_flags'},
                'unexpected platform configuration')
            for key in ('platform_id','platform_epoch'):
                value=platform[key]
                need(str(UUID(value))==value and value not in used,'invalid or reused platform scope')
                used.add(value)
            # A node receives only its own files. No password, signing key or
            # enrollment ticket is read by the renderer.
            if not controls_only:
                registrations[org]=execution_hosts(site,inputs/org,root/org,platform,used,blocked)
            for kind in ('controls','workers'):
                for host in site[kind]:
                    path=root/org/host['name']
                    path.mkdir(parents=True)
                    for role in (('api','runner') if kind=='controls' else ('dispatch',)):
                        unit,keys=service(role,host,site,plan['edges'])
                        name='harniqo-saas-'+role+'.service'
                        (path/name).write_text(unit)
                        credentials=path/role
                        credentials.mkdir()
                        json_file(credentials/'workbench.json',config)
                        if role!='runner':
                            json_file(credentials/'discovery.json',dict(issuer=config['access']['issuer'],
                                client_id=config['access']['desktopClientId'],required_scopes=['openid','profile'],
                                authorization_code_pkce_required=True))
                        if keys:
                            json_file(credentials/'broker.keys',['/run/credentials/'+name+'/'+k for k in keys])
        root.rename(destination)
    return registrations


if __name__=='__main__':
    os.umask(0o077)
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('inventory',type=Path)
    parser.add_argument('--inputs',type=Path)
    parser.add_argument('--controls-only',action='store_true',help='stage control services before enrollment')
    parser.add_argument('--output',type=Path)
    args=parser.parse_args()
    try:
        data=json.loads(args.inventory.read_text())
        if args.output and args.inputs:
            generate(data,args.inputs,args.output,args.controls_only)
        elif not args.output and not args.inputs and not args.controls_only:
            print(json.dumps(validate(data)[1],indent=2))
        else:
            parser.error('supply --inputs and --output together')
    except (ValueError,OSError,TypeError,KeyError,AttributeError) as error:
        parser.error(str(error) if type(error) is ValueError else 'invalid inventory or input file')
