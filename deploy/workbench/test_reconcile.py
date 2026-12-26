"""Exercise operator reports and adjustments against a disposable migrated PostgreSQL 17."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from uuid import uuid4

sys.path.insert(0,str(Path(__file__).resolve().parent.parent/'private'))
from bundle import IMAGES,require
from control import ROOT
from test_recovery_authority import SEED,STARTED,execute
from test_recovery_plan import exercise


def check(config,server):
    def spend(action,data,denial=None):
        path=config/'spend.json'
        path.write_text(json.dumps(data))
        result=subprocess.run(['node',ROOT/'deploy/workbench/bootstrap.mjs',config,'spend-budget',action,path],
                              capture_output=True,timeout=15)
        if denial:
            require(result.returncode!=0 and json.loads(result.stderr)['code']==denial,'wrong rejection')
            return
        require(result.returncode==0,result.stderr.decode())
        return json.loads(result.stdout)

    profile=json.loads((config/'profile.json').read_text())
    scope=dict(organization_id=profile['organizationId'],project_id=profile['projectId'],currency='USD')

    def report():
        return spend('reconcile',scope)['report']

    execute(server,SEED)
    spend('reconcile',dict(scope,organization_id=str(uuid4())),'UNKNOWN_SPEND_POLICY')
    spend('reconcile',dict(scope,project_id=str(uuid4())),'UNKNOWN_SPEND_POLICY')
    spend('reconcile',dict(scope,currency='EUR'),'UNKNOWN_SPEND_POLICY')
    initial=report()
    require(initial['reserved']=='5' and initial['available']=='95' and not initial['alerts'],'initial hold')
    spend('publish',dict(scope,budget_policy_id=profile['budgetPolicyId'],amount_limit='10',
          per_run_hold='4',previous_revision_id=initial['revision_id'],revision_id=str(uuid4())))
    require(report()['available']=='5','policy changed existing hold')
    execute(server,STARTED)
    execute(server,"""
      UPDATE harniqo.hermes_attempts SET released_at=clock_timestamp();
      UPDATE harniqo.runs SET state='cancelled',ended_at=clock_timestamp();
      UPDATE harniqo.workbench_budget_reservations SET finalized_at=clock_timestamp();
    """)
    pending=report()
    require(pending['alerts']==['pending_bills'] and pending['pending_hold']=='5' and
            pending['reserved']=='0' and pending['held']=='5' and pending['awaiting_bills']==1 and
            pending['settled_count']=='0' and pending['billed']=='0','pending reconciliation')
    run,attempt=execute(server,"SELECT run_id||'|'||attempt_id FROM harniqo.hermes_attempts;").split('|')
    bill=dict(scope,run_id=run,settlement_id=str(uuid4()),evidence_sha256='a'*64,
              attempts=[dict(attempt_id=attempt,model='9.000000000001',environment='1')])
    spend('settle',bill)
    spend('settle',bill)
    settled=report()
    require(settled['available']=='-0.000000000001' and settled['alerts']==['over_limit']
            and settled['settled_count']=='1' and settled['held']=='0','overrun and duplicate')
    adjusted=dict(bill,settlement_id=str(uuid4()),previous_settlement_id=bill['settlement_id'],
                  attempts=[dict(attempt_id=attempt,model='0.123456789012',environment='0.4')])
    spend('adjust',adjusted)
    spend('adjust',adjusted)
    spend('settle',bill)
    current=report()
    require(current['model']=='0.123456789012' and current['environment']=='0.4'
            and current['settled']=='0.523456789012' and current['corrected_count']=='1'
            and current['retry_included']=='0' and current['grading']=='0' and not current['alerts'],'correction')
    require(current['storage'] is None,'unpriced storage reported as free')
    storage=dict(scope,month='2026-10',amount='0.7',settlement_id=str(uuid4()),evidence_sha256='b'*64)
    spend('settle-storage',storage)
    spend('settle-storage',storage)
    spend('settle-storage',dict(storage,settlement_id=str(uuid4())),'SPEND_SETTLEMENT_CONFLICT')
    spend('settle-storage',dict(storage,month='2026-13'),'INVALID_SPEND_SETTLEMENT')
    revised=dict(storage,previous_settlement_id=storage['settlement_id'],settlement_id=str(uuid4()),amount='0.01')
    spend('adjust-storage',revised)
    spend('adjust-storage',revised)
    spend('settle-storage',storage)
    spend('adjust-storage',dict(revised,settlement_id=str(uuid4())),'SPEND_SETTLEMENT_CONFLICT')
    spend('settle-storage',dict(storage,month='2026-11',settlement_id=str(uuid4()),amount='0.2'))
    paid=report()
    require(paid['storage']=='0.21' and paid['billed']=='0.733456789012'
            and paid['corrected_count']=='2' and not paid['alerts'],'storage ledger')
    print('Two monthly storage bills, missing price, duplicate and conflict, correction and previous receipt replay OK')
    execute(server,'UPDATE harniqo.project_spend_accounts SET held=held+1,settled=settled+2,awaiting_bills=1;')
    for _ in range(2):
        drift=report()
        require(drift['alerts']==['account_mismatch'] and drift['held_delta']=='1' and
                drift['settled_delta']=='2' and drift['count_delta']=='1' and
                drift['awaiting_bills']==1 and drift['pending_hold']=='0','drift missed or mutated')
    print('PG17 project and currency isolation, hold revisions, pending, duplicate, overrun, correction and read-only drift OK')


if __name__=='__main__':
    os.umask(0o077)
    with tempfile.TemporaryDirectory() as tmp:
        root=Path(tmp).resolve()
        exercise(root,IMAGES['postgres'],capture=True,coordinated=lambda server:check(root/'config',server))
