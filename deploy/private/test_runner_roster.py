"""PostgreSQL cutover transaction with a synthetic registration and heartbeat."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile

from bundle import IMAGES, require, run
from control import ROOT, write
from test_recovery_authority import ENROLL
from test_recovery_plan import exercise


def check(root, server):
    config = root/'config'
    platform = json.loads((config/'workbench.json').read_bytes())['platform']
    epoch = platform['platform_epoch']
    cmd = ['node', ROOT/'deploy/workbench/bootstrap.mjs', config]

    def sql(query):
        return run('docker','exec','-u','postgres',server,'psql','-XqAtw','-U','harniqo_admin',
                   '-d','harniqo','-v','ON_ERROR_STOP=1','-c',query)

    def step(action, failure=None):
        args = [*cmd,'runner-cutover',action,revision]
        if action != 'inventory':
            args.append(root/'roster.json')
        result = subprocess.run(args, capture_output=True, timeout=25)
        if failure:
            require(result.returncode!=0 and json.loads(result.stderr)['code']==failure, result.stderr.decode())
            require(json.loads(run(*cmd,'intake','status'))['mode']=='sealed','admission leaked')
        else:
            require(result.returncode==0,result.stderr.decode())
            return json.loads(result.stdout)

    revision = json.loads(run(*cmd,'intake','status'))['revision']
    for action in ('drain','seal'):
        revision = json.loads(run(*cmd,'intake',action,revision))['revision']
    sql(ENROLL % ("'"+epoch+"'") + """
      UPDATE harniqo.runner_registrations SET fingerprint=repeat('1',64), certificate_pem='fixture',
        certificate_expires_at=clock_timestamp()+interval '1 hour', last_request=gen_random_uuid(),
        last_csr_hash=repeat('2',64);
      INSERT INTO harniqo.vm_preparation_hosts
        SELECT runner_id,organization_id,project_id,execution_target_id,platform_epoch,1,'{}'
          FROM harniqo.runner_registrations;""")
    roster = step('inventory')['roster']
    require(len(roster['hosts'])==1, 'missing runner fixture')
    write(root/'roster.json',roster)
    step('resume','RUNNER_UPGRADE_PENDING')
    fields = [platform['platform_id'],epoch,platform['build_id'],platform['software_version'],
              platform['selected_contract_version'],platform['minimum_component_versions']['runner']]
    policy = hashlib.sha256(json.dumps(fields,separators=(',',':')).encode()).hexdigest()
    def beat(build, pin, ttl):
        sql(f"""UPDATE harniqo.runner_registrations SET build_id='{build}',policy_hash='{pin}',
              heartbeat_until=clock_timestamp()+interval '{ttl} seconds'""")
    beat('old',policy,30)
    step('resume','RUNNER_UPGRADE_PENDING')
    beat(platform['build_id'],'0'*64,30)
    step('resume','RUNNER_UPGRADE_PENDING')
    beat(platform['build_id'],policy,-1)
    step('resume','RUNNER_UPGRADE_PENDING')
    beat(platform['build_id'],policy,30)
    require(step('ready')['ready']==1,'unexpected heartbeat')
    sql('UPDATE harniqo.runner_registrations SET revoked_at=clock_timestamp()')
    step('resume','RUNNER_INVENTORY_CHANGED')
    sql('UPDATE harniqo.runner_registrations SET revoked_at=NULL')
    require(step('resume')['mode']=='accepting','promotion failed')
    print('Runner cohort: missing / old build / wrong policy / expired heartbeat / revoked after ready all sealed; exact cohort resumed')


if __name__=='__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp).resolve()
        exercise(root,IMAGES['postgres'],capture=True,coordinated=lambda server:check(root,server))
