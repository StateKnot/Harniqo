"""Disposable PostgreSQL cluster and real Harbor worker. No live service or model credentials."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from uuid import uuid4

ROOT=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT/'deploy/private'))
from control import settings, write, require


def command(*args, **kwargs):
    return subprocess.run(args,cwd=ROOT,capture_output=True,text=True,timeout=40,**kwargs)


def run(directory,python,port,image):
    command(sys.executable,'-I','deploy/workbench/prepare.py','--directory',directory,
                   '--database-image',image,'--database-port',str(port),check=True)
    site=json.loads((ROOT/'deploy/private/site.example.json').read_text())
    site['identity']=json.loads((ROOT/'deploy/private/external.example.json').read_text())
    settings(directory,site,{'revision':'a'*40})
    workbench=directory/'workbench.json'
    config=json.loads(workbench.read_text())
    config['access']['admission']='saas'
    workbench.write_text(json.dumps(config))
    org=config['access']['organizationId']
    platform=config['platform']['platform_id']
    epoch=config['platform']['platform_epoch']
    write(directory/'assets.json',dict(endpoint='https://s3.example.invalid',bucket='test-tenant',
        region='test',accessKeyId='temporary',secretAccessKey='temporary'))
    env={'PATH':os.environ['PATH'],'HARNIQO_ASSETS_FILE':str(directory/'assets.json'),
         'HARNIQO_DISCOVERY_FILE':str(directory/'discovery.json'),'HARNIQO_WORKBENCH_FILE':str(workbench),
         'HARNIQO_WORKBENCH_DATABASE_URL_FILE':str(directory/'control.database-url'),
         'HARNIQO_HARBOR_SCRATCH':str(directory),'HARNIQO_HARBOR_PYTHON':str(python)}
    pg=command('docker','run','--rm','--pull=never','-d','--tmpfs','/var/lib/postgresql/data:rw,size=256m',
        '-p',f'127.0.0.1:{port}:5432','-e','POSTGRES_PASSWORD','-e','POSTGRES_USER=harniqo_admin',
        '-e','POSTGRES_DB=harniqo',image,check=True,
        env={**os.environ,'POSTGRES_PASSWORD':(directory/'admin.password').read_text().strip()}).stdout.strip()
    children=[]
    def start():
        child=subprocess.Popen(['node','apps/control-plane/main-dispatch.ts'],env=env,cwd=ROOT)
        children.append(child)
        return child
    def sql(query,ok=True):
        result=command('docker','exec',pg,'psql','-v','ON_ERROR_STOP=1','-U','harniqo_admin','-d','harniqo','-Atqc',query)
        require((result.returncode==0)==ok,'unexpected database operation result')
        return result.stdout.strip()
    def wait(count):
        for _ in range(50):
            if sql("SELECT count(*) FROM harniqo.dispatch_workers WHERE expires_at>now()")==str(count):
                return
            require(all(c.poll() is None for c in children),'worker exited early')
            time.sleep(.2)
        raise RuntimeError('worker count did not converge')
    def bootstrap(*args,ok=True):
        result=command('node','deploy/workbench/bootstrap.mjs',directory,*args)
        require((result.returncode==0)==ok,'unexpected bootstrap result '+result.stderr[:180])
        if ok: return json.loads(result.stdout)
    def api(expect):
        script='''
import {readFileSync} from 'node:fs';
import {loadWorkbench} from './apps/control-plane/workbench-runtime.ts';
import {workerAvailable} from './apps/control-plane/workbench-worker/dispatch.ts';
const [discovery,config,db,assets]=process.argv.slice(1);
try {
  const api=await loadWorkbench(JSON.parse(readFileSync(discovery,'utf8')),config,db,assets);
  try {console.log(await workerAvailable(api.db));} finally {await api.close();}
} catch (error) {
  if(error.message!=='saas_site_required') throw error;
  console.log('rejected');
}
'''
        result=command('node','--input-type=module','-e',script,directory/'discovery.json',workbench,
                       directory/'control.database-url',directory/'assets.json',env={'PATH':env['PATH']},check=True)
        require(result.stdout.strip()==expect,'unexpected workbench readiness')
    def stop(child):
        child.terminate()
        require(child.wait(timeout=20)==0,'worker shutdown failed')
        children.remove(child)
    try:
        for _ in range(50):
            if not command('docker','exec',pg,'pg_isready','-h','127.0.0.1','-U','harniqo_admin').returncode: break
            time.sleep(.2)
        result=bootstrap(directory/'seed.json')
        require('104-saas-site.sql' in result['migrations'],'migration not applied')
        print('Applied migrations',len(result['migrations']),sql('SHOW server_version'))
        bootstrap('organization',org,'register','0','test-register','600','50')
        bootstrap('organization',org,'bind',platform,epoch)
        bootstrap('organization',org,'bind',platform,epoch)
        bootstrap('organization',org,'bind',str(uuid4()),epoch,ok=False)
        bootstrap('organization',org,'activate','1','test-activate')
        sql("INSERT INTO harniqo.external_identities VALUES('test','other',gen_random_uuid(),gen_random_uuid(),true)",False)
        sql("SET ROLE harniqo_control; DELETE FROM harniqo.saas_site",False)
        print('Wrong site, second organization and runtime site mutation denied')
        del config['access']['admission']
        workbench.write_text(json.dumps(config))
        api('rejected')
        config['access']['admission']='saas'
        config['platform']['platform_epoch']=str(uuid4())
        workbench.write_text(json.dumps(config))
        require(command('node','apps/control-plane/main-dispatch.ts',env=env).returncode!=0,'wrong epoch accepted')
        config['platform']['platform_epoch']=epoch
        workbench.write_text(json.dumps(config))
        api('false')
        a,b=start(),start()
        wait(2)
        time.sleep(2)
        require(all(c.poll() is None for c in children),'initial queue poll failed')
        stop(a)
        wait(1)
        api('true')
        stop(b)
        wait(0)
        sql("INSERT INTO harniqo.dispatch_workers VALUES(gen_random_uuid(),clock_timestamp()-interval '5 seconds')")
        api('false')
        print('API rejected private configuration and expired Worker, accepted surviving replica')
        print('Two worker processes registered, then drained independently to one and zero')
    finally:
        for child in children:
            if child.poll() is None:
                child.terminate()
                try: child.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
        command('docker','stop','-t','5',pg,check=True)


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--python',required=True,type=Path)
    parser.add_argument('--image',required=True)
    parser.add_argument('--port',default=10096,type=int)
    args=parser.parse_args()
    require(10000<=args.port<=10100 and args.port!=10023,'invalid port')
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as tmp:
        run(Path(tmp).resolve()/'site',args.python.absolute(),args.port,args.image)
