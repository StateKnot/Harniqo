"""Offline authorization handoff for an independently restored private control database."""
import argparse
from contextlib import contextmanager
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import tempfile
import time
from urllib.parse import urlsplit
from uuid import UUID, uuid4

from bundle import CONFIGS, IMAGES, digest, require, run, verify_image
from control import recovery_volumes, secure, validate, write
from database_backup import DATA, private
from vault import ROLES, inspect, read
from retention_checkpoint import INVENTORY, verified

HERE = Path(__file__).resolve().parent
HASH = r'[a-f0-9]{64}'
REPORT = """
SELECT jsonb_build_object('platform',s.platform,'prior',s.prior_epoch,'epoch',s.epoch,
    'generation',s.generation,'snapshot',s.snapshot,'issuer',s.issuer,'config',s.config_sha256,
    'activated',s.activated_at IS NOT NULL,'retention',s.evidence->'retention','preparedAt',s.prepared_at,
    'checks',coalesce((SELECT jsonb_object_agg(r.kind||'/'||r.reference,
        jsonb_build_object('writer',r.writer,'details',r.details,'proof',s.evidence->(r.kind||'/'||r.reference),
          'decisions',coalesce((SELECT jsonb_agg(jsonb_build_object('outcome',outcome,'evidence',evidence_sha256,
            'at',recorded_at) ORDER BY recorded_at) FROM harniqo_recovery.decisions d WHERE
              (d.generation,d.kind,d.reference)=(r.generation,r.kind,r.reference)),'[]'::jsonb)))
        FROM harniqo_recovery.review r WHERE r.generation=s.generation),'{}'::jsonb))
FROM harniqo_recovery.sites s ORDER BY generation DESC LIMIT 1
"""


def psql(server):
    return ['docker','exec','-i','-u','postgres',server,'psql','-XqAtw','-v','ON_ERROR_STOP=1',
            '-U','harniqo_admin','-d','harniqo']


def execute(server, sql, payload=None, *, rollback=False):
    # COPY's data stream carries public identifiers and evidence digests, never executable SQL.
    body = 'BEGIN;\nSET LOCAL search_path=pg_catalog,pg_temp;\n'
    if payload is not None:
        body += 'CREATE TEMP TABLE recovery_input(data jsonb) ON COMMIT DROP;\nCOPY recovery_input FROM STDIN;\n'
        body += json.dumps(payload, separators=(',', ':')).replace('\\','\\\\') + '\n\\.\n'
    body += sql + ('\nROLLBACK;\n' if rollback else '\nCOMMIT;\n')
    result = subprocess.run(psql(server), input=body.encode(), capture_output=True, timeout=300)
    if result.returncode:
        # Keep raw SQL parameters, server details and provider material off the console.
        message = result.stderr.decode(errors='replace').splitlines()
        raise ValueError(next((line for line in message if line.startswith('ERROR:')), 'recovery transaction failed')[:160])
    return result.stdout.decode().strip()


@contextmanager
def offline(volume, manifest, image):
    require(re.fullmatch(HASH,volume) and re.fullmatch(HASH,manifest), 'expected recovery identifiers')
    labels = json.loads(run('docker','volume','inspect','--format','{{json .Labels}}',volume))
    require(labels['harniqo.manifest']==manifest and labels['harniqo.cluster']=='database'
            and str(UUID(labels['harniqo.recovery']))==labels['harniqo.recovery']
            and not run('docker','ps','-aq','--filter','volume='+volume), 'not an unused control recovery volume')
    server = run('docker','run','-d','--pull=never','--network','none','--security-opt=no-new-privileges',
                 '-v',volume+':'+DATA,image,'postgres','-c','listen_addresses=','-c','log_statement=none')
    try:
        for _ in range(120):
            if not subprocess.run(['docker','exec',server,'pg_isready','-U','harniqo_admin','-d','harniqo'],
                                  stdout=subprocess.DEVNULL).returncode:
                break
            time.sleep(.5)
        require(run('docker','ps','--no-trunc','-q','--filter','volume='+volume)==server and
                execute(server,"SELECT current_setting('listen_addresses')='' AND NOT pg_is_in_recovery();")=='t',
                'not an isolated writable primary')
        yield server
    finally:
        run('docker','stop','-t','60',server)
        run('docker','rm','-v',server)


def setup(source, target, epoch):
    private(target.parent)
    require(not os.path.lexists(target) and source.parent not in target.parents, 'use a fresh private target')
    workbench = read(source/'workbench.json')
    profile = read(source/'profile.json')
    require(profile['platformEpoch']==workbench['platform']['platform_epoch'], 'wrong source epoch')
    workbench['platform']['platform_epoch'] = profile['platformEpoch'] = epoch
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        folder = Path(tmp)
        # Do not reuse consent tickets, previous grant files or the prior runner signing key.
        for name in ('site.json','discovery.json','seed.json','initial-grant.json',
                     'api.pem','api.key','runner.pem','runner.key','trust.pem','assets.json','maintenance.json','broker.keys',
                     'identity.key','identity.pem','identity-db.password','realm.json','s3.json',
                     'bao.key','bao.pem','bao.json'):
            path = source/name
            if path.is_file():
                copy = shutil.copy2(path,folder/name)
                if name in ('identity-db.password','realm.json') and os.geteuid()==0:
                    os.chown(copy,1000,-1)
        if 'openbao' in read(source/'site.json'):
            (folder/'mcp').mkdir(mode=0o700)
        deployment = read(source/'deployment.json')
        require(deployment['revision']==workbench['platform']['build_id'] and deployment['site']==read(source/'site.json'),
                'wrong source deployment')
        write(folder/'deployment.json', dict(deployment, recovery=None))
        write(folder/'workbench.json', workbench)
        write(folder/'profile.json', profile)
        write(folder/'broker.key', secrets.token_bytes(32))
        subprocess.run(['openssl','req','-x509','-newkey','rsa:3072','-noenc','-days','365',
                        '-subj','/CN=Harniqo-Runner-'+epoch,'-addext','basicConstraints=critical,CA:TRUE',
                        '-addext','keyUsage=critical,keyCertSign,cRLSign',
                        '-keyout',folder/'runner-issuer.key','-out',folder/'runner-issuer.pem'],
                       check=True,stderr=subprocess.DEVNULL)
        for role in ROLES:
            url = urlsplit(secure(source/(role+'.database-url')).decode().strip())
            require(url.username=='harniqo_'+role and url.hostname=='127.0.0.1' and url.path=='/harniqo'
                    and url.scheme=='postgresql' and url.port and not url.query and not url.fragment,
                    'invalid control role URL')
            password = secrets.token_hex(32)
            location = f'postgresql://{url.username}:{password}@127.0.0.1:{url.port}/harniqo\n'
            write(folder/(role+'.database-url'),location.encode())
            if role in ('admin','migrator','control','worker'):
                write(folder/(role+'.password'),(password+'\n').encode())
        folder.rename(target)


def authorization_files(target):
    private(target)
    names = ['workbench.json','profile.json','runner-issuer.key','runner-issuer.pem','broker.key',
             'broker.keys','site.json','seed.json','trust.pem','runner.pem','runner.key','api.pem','api.key']
    names.extend(role+'.database-url' for role in ROLES)
    names.extend(role+'.password' for role in ROLES[:4])
    files = {name:secure(target/name) for name in names}
    hashes = {name:sha256(content).hexdigest() for name,content in files.items()}
    return sha256(json.dumps(hashes,sort_keys=True).encode()).hexdigest(), files


def archive_plans(root, receipt, directory):
    if directory is None:
        return {}
    private(directory)
    bindings = read(root/'config/workspace-bindings.json')
    plans = {}
    for path in directory.iterdir():
        raw = secure(path)
        item = json.loads(raw)
        workspace = item['workspace']
        require(set(item)=={'point','workspace','diskSha256','bytes','sha256'}
                and path.name==workspace+'.json' and workspace in bindings and str(UUID(workspace))==workspace
                and item['point']==receipt['point'] and type(item['bytes']) is int and 0<item['bytes']<=8192*1048576
                and re.fullmatch(HASH,item['sha256']) and item['sha256']!='0'*64, 'invalid workspace receipt')
        meta = read(root/'workspaces'/workspace/'manifest.json')
        binding = bindings[workspace]
        require(meta['binding']==binding and item['diskSha256']==meta['sha256']
                and binding['workspace_id']==workspace and binding['platform_epoch']==receipt['epoch'],
                'wrong source disk')
        plans[workspace] = dict(job_id=receipt['point'],procedure='restore',moves=[],
            source_revision_id=binding['source_id'],target_sha256=binding['source_sha256'],
            principal_id=binding['principal_id'],backup_sha256=receipt['content'],report_sha256=sha256(raw).hexdigest(),
            archive=dict(workspace_id=workspace,sha256=item['sha256'],bytes=item['bytes']))
    return plans


def isolate(server, root, receipt, target, generation, archives=None):
    require(dict(inspect(root,receipt['platform']),snapshot=receipt['snapshot']) == receipt,
            'independent receipt mismatch')
    require(type(generation) is int and 1 <= generation <= 9007199254740991, 'invalid recovery generation')
    plans = archive_plans(root,receipt,archives)
    epoch = str(uuid4())
    setup(root/'config',target,epoch)
    payload = dict(archives=plans,platform=receipt['platform'],prior=receipt['epoch'],epoch=epoch,generation=generation,
                   config=authorization_files(target)[0],priorIssuer=digest(root/'config'/'broker.key'),
                   issuer=digest(target/'broker.key'),snapshot=receipt['snapshot'],started=receipt['started'])
    execute(server,(HERE/'isolate.sql').read_text(),payload)


def report(server):
    return json.loads(execute(server,REPORT+';'))


def check_target(target, status):
    fingerprint, files = authorization_files(target)
    require(fingerprint==status['config'], 'authority configuration changed')
    site = json.loads(files['workbench.json'])['platform']
    require(site['platform_id']==status['platform'] and site['platform_epoch']==status['epoch']
            and json.loads(files['profile.json'])['platformEpoch']==status['epoch']
            and sha256(files['broker.key']).hexdigest()==status['issuer'], 'wrong authority directory')
    return files


def bind(server, target, receipt, volumes):
    status = report(server)
    require(status['activated'] and status['retention'] and status['snapshot']==receipt['snapshot'] and status['platform']==receipt['platform']
            and status['prior']==receipt['epoch'], 'inactive or unrelated recovery')
    files = check_target(target,status)
    site = json.loads(files['site.json'])
    validate(site,receipt['identity'])
    platform = json.loads(files['workbench.json'])['platform']
    deployment = json.loads(secure(target/'deployment.json'))
    require(deployment['revision']==receipt['revision']==platform['build_id'] and deployment['site']==site,
            'wrong deployment')
    binding = dict(platform=status['platform'],epoch=status['epoch'],generation=status['generation'],
                   snapshot=status['snapshot'],database=receipt['database'],volumes=volumes)
    recovery_volumes(site,binding,platform)
    for name, volume in volumes.items():
        users = run('docker','ps','-aq','--no-trunc','--filter','volume='+volume)
        require(users==(server if name=='database' else ''), 'volume attached elsewhere')
    require(deployment['recovery'] in (None,binding),'already bound to different volumes')
    with tempfile.TemporaryDirectory(dir=target) as tmp:
        pending = Path(tmp)/'deployment.json'
        write(pending,dict(deployment,recovery=binding))
        pending.replace(target/'deployment.json')


def activation_sql():
    return INVENTORY+'\n'+(HERE/'activate.sql').read_text()+'\n'+(HERE/'retention-replay.sql').read_text()


def activate(server, target, evidence, inventory=None, *, preview=False):
    status = report(server)
    require(not status['activated'], 'already activated')
    identity = {k:status[k] for k in ('epoch','prior','platform','snapshot','generation','issuer','config')}
    expected = {name for name,check in status['checks'].items() if check['writer']}
    require(isinstance(evidence,dict) and set(evidence)-{'retention'}=={'epoch','proofs'}
            and evidence['epoch']==status['epoch'] and isinstance(evidence['proofs'],dict)
            and set(evidence['proofs'])==expected and all(isinstance(v,str) and re.fullmatch(HASH,v) and v!='0'*64
                for v in evidence['proofs'].values()), 'incomplete stop evidence')
    files = check_target(target,status)
    require(inventory and 'retention' in evidence,'independent removal inventory required')
    payload = dict(**identity,proofs=evidence['proofs'],approval=evidence['retention'],
                   inventory=verified(inventory,status,evidence['retention']))
    if preview:
        return json.loads(execute(server,activation_sql(),payload,rollback=True))
    # psql hashes each replacement password locally. A crash leaves worker logins
    # disabled and this step can be retried with the same prepared configuration.
    for role in ROLES:
        url = urlsplit(files[role+'.database-url'].decode().strip())
        require(url.username=='harniqo_'+role and re.fullmatch(HASH,url.password), 'invalid replacement login')
        secret = (url.password+'\n').encode()
        if role in ('admin','migrator','control','worker'):
            require(files[role+'.password']==secret, 'inconsistent service password')
        subprocess.run([*psql(server),'-c','\\password harniqo_'+role],input=secret*2,
                       stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,check=True,timeout=30)
    enable = ''.join('ALTER ROLE harniqo_'+role+' LOGIN;\n' for role in ROLES if role!='admin')
    execute(server,activation_sql()+'\n'+enable,payload)


def record(server, data):
    require(set(data)=={'epoch','reference','outcome','evidence'} and re.fullmatch(HASH,data['evidence'])
            and data['evidence']!='0'*64 and data['outcome'] in ('confirmed','unused','disputed'), 'invalid decision')
    result = execute(server, """
      INSERT INTO harniqo_recovery.decisions(generation,kind,reference,evidence_sha256,outcome)
      SELECT r.generation,r.kind,r.reference,data->>'evidence',data->>'outcome'
        FROM harniqo_recovery.sites s JOIN harniqo_recovery.review r USING(generation),recovery_input
        WHERE NOT r.writer AND s.epoch=(data->>'epoch')::uuid AND (r.kind||'/'||r.reference)=data->>'reference'
      ON CONFLICT DO NOTHING;
      SELECT count(*) FROM harniqo_recovery.decisions d JOIN harniqo_recovery.sites s USING(generation),recovery_input
        WHERE s.epoch=(data->>'epoch')::uuid AND (d.kind||'/'||d.reference)=data->>'reference'
          AND d.evidence_sha256=data->>'evidence' AND d.outcome=data->>'outcome';
    """,data)
    require(result=='1','unknown review item or conflicting decision')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('isolate','report','preview','activate','record','bind'))
    parser.add_argument('--volume', required=True)
    parser.add_argument('--receipt', required=True, type=Path)
    parser.add_argument('--point', type=Path)
    parser.add_argument('--archives', type=Path)
    parser.add_argument('--target', type=Path)
    parser.add_argument('--generation', type=int)
    parser.add_argument('--evidence', type=Path)
    parser.add_argument('--volumes', type=Path)
    parser.add_argument('--retention', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    receipt = read(args.receipt)
    require(re.fullmatch(HASH,receipt['snapshot']), 'pinned snapshot required')
    image = verify_image(dict(source=IMAGES['postgres'],config=CONFIGS['postgres']))
    with offline(args.volume,receipt['database'],image) as server:
        if args.action=='isolate':
            require(args.point and args.target and args.generation,'supply --point, --target and --generation')
            isolate(server,args.point,receipt,args.target,args.generation,args.archives)
        else:
            status = report(server)
            require(status['snapshot']==receipt['snapshot'] and status['platform']==receipt['platform'],
                    'wrong recovery receipt')
            if args.action in ('preview','activate'):
                require(args.target and args.evidence and args.retention, 'supply --target, --evidence and --retention')
                result=activate(server,args.target,read(args.evidence),args.retention,preview=args.action=='preview')
                if result is not None:
                    print(json.dumps(dict(preview=result,activated=False)))
                    raise SystemExit(0)
            elif args.action=='bind':
                require(args.target and args.volumes, 'supply --target and --volumes')
                bind(server,args.target,receipt,read(args.volumes))
            elif args.action=='record':
                require(args.evidence, 'supply --evidence')
                record(server,read(args.evidence))
        print(json.dumps(report(server)))
