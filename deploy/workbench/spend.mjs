import { isDeepStrictEqual } from 'node:util';

const id=value=>typeof value==='string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value);
const money=value=>typeof value==='string' && /^(?:0|[1-9][0-9]{0,23})(?:\.[0-9]{1,12})?$/u.test(value);
const exact=(spec,fields)=>spec && typeof spec==='object' && Object.keys(spec).length===fields.length &&
  fields.every(k=>Object.hasOwn(spec,k));
const scope=['organization_id','project_id','currency'];

// Called in a single migrator transaction. The operating account never needs
// write access to these tables. Publishing a new limit preserves earlier holds.
export async function manageSpend(client,action,spec) {
  if (!id(spec?.organization_id) || !id(spec.project_id) || typeof spec.currency!=='string'
    || !/^[A-Z]{3}$/u.test(spec.currency)) throw Error('INVALID_SPEND_SCOPE');
  if (action==='reconcile') {
    if (!exact(spec,scope)) throw Error('INVALID_SPEND_SCOPE');
    const query='SELECT harniqo.project_statement_summary($1,$2,$3) AS summary';
    const {rows}=await client.query(query,[spec.organization_id,spec.project_id,spec.currency]);
    if (!rows[0].summary) throw Error('UNKNOWN_SPEND_POLICY');
    return {report:{...spec,...rows[0].summary,source:'current_statements',decimal_places:12}};
  }
  if(action==='settle-storage'||action==='adjust-storage') return settleStorage(client,spec,action==='adjust-storage');
  if (action==='settle'||action==='adjust') return settle(client,spec,action==='adjust');
  if (action==='settle-verification'||action==='adjust-verification')
    return settleVerification(client,spec,action==='adjust-verification');
  const grading=Object.hasOwn(spec,'per_verification_hold');
  if (action!=='publish' || !exact(spec,[...scope,'budget_policy_id','revision_id','previous_revision_id','amount_limit','per_run_hold',...(grading?['per_verification_hold']:[])])
    || (grading && !money(spec.per_verification_hold))
    || !id(spec.budget_policy_id) || !id(spec.revision_id) || spec.revision_id===spec.previous_revision_id ||
    (spec.previous_revision_id!==null && !id(spec.previous_revision_id)) || !money(spec.amount_limit) || !money(spec.per_run_hold))
    throw Error('INVALID_SPEND_LIMIT');
  const keys=[spec.organization_id,spec.project_id];
  const budget=await client.query(`SELECT 1 FROM harniqo.workbench_project_budgets WHERE organization_id=$1
    AND project_id=$2 AND budget_policy_id=$3 FOR UPDATE`,[...keys,spec.budget_policy_id]);
  if (!budget.rowCount) throw Error('UNKNOWN_SPEND_POLICY');
  const current=(await client.query(`SELECT revision_id,currency FROM harniqo.project_spend_accounts
    WHERE organization_id=$1 AND project_id=$2 FOR UPDATE`,keys)).rows[0];
  const receipt={projectId:spec.project_id,revisionId:spec.revision_id};
  if (current?.revision_id===spec.revision_id) {
    const saved=await client.query(`SELECT 1 FROM harniqo.project_spend_revisions WHERE revision_id=$1 AND currency=$2
      AND previous_revision_id IS NOT DISTINCT FROM $3 AND amount_limit=$4 AND per_run_hold=$5 AND per_verification_hold IS NOT DISTINCT FROM $6`,
      [spec.revision_id,spec.currency,spec.previous_revision_id,spec.amount_limit,spec.per_run_hold,spec.per_verification_hold??null]);
    if (!saved.rowCount) throw Error('SPEND_REVISION_CONFLICT');
    return receipt;
  }
  if ((current?.revision_id??null)!==spec.previous_revision_id || (current && current.currency!==spec.currency))
    throw Error('SPEND_REVISION_CONFLICT');
  if (!current && (await client.query(`SELECT 1 FROM harniqo.workbench_budget_reservations
    WHERE organization_id=$1 AND project_id=$2 AND finalized_at IS NULL LIMIT 1`,keys)).rowCount)
    throw Error('DRAIN_BEFORE_FIRST_SPEND_POLICY');
  const added=await client.query(`INSERT INTO harniqo.project_spend_revisions
    (organization_id,project_id,currency,revision_id,previous_revision_id,budget_policy_id,amount_limit,per_run_hold,per_verification_hold)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
    [...keys,spec.currency,spec.revision_id,spec.previous_revision_id,spec.budget_policy_id,spec.amount_limit,spec.per_run_hold,spec.per_verification_hold??null]);
  if (!added.rowCount) throw Error('SPEND_REVISION_CONFLICT');
  await client.query(`INSERT INTO harniqo.project_spend_accounts (organization_id,project_id,currency,revision_id)
    VALUES ($1,$2,$3,$4) ON CONFLICT (organization_id,project_id) DO UPDATE SET revision_id=excluded.revision_id`,
    [...keys,spec.currency,spec.revision_id]);
  return receipt;
}

async function settle(client,spec,adjusting) {
  const previous=adjusting ? spec.previous_settlement_id : null;
  if ((adjusting && (!id(previous) || previous===spec.settlement_id)) ||
    !exact(spec,[...scope,'run_id','settlement_id','evidence_sha256','attempts',...(adjusting ? ['previous_settlement_id']:[])]) ||
    !id(spec.run_id) || !id(spec.settlement_id) || typeof spec.evidence_sha256!=='string' ||
    !/^[0-9a-f]{64}$/u.test(spec.evidence_sha256) || !Array.isArray(spec.attempts) || !spec.attempts.length ||
    !spec.attempts.every(a=>exact(a,['attempt_id','model','environment']) && id(a.attempt_id) && money(a.model) && money(a.environment)))
    throw Error('INVALID_SPEND_SETTLEMENT');
  const charges=spec.attempts.toSorted((a,b)=>a.attempt_id.localeCompare(b.attempt_id,'en'));
  const keys=[spec.organization_id,spec.project_id,spec.run_id,spec.currency];
  const hold=(await client.query(`SELECT h.state,h.settlement_id,v.per_run_hold FROM harniqo.run_spend_holds h
    JOIN harniqo.project_spend_revisions v USING(revision_id)
    WHERE v.organization_id=$1 AND v.project_id=$2 AND h.run_id=$3 AND v.currency=$4 FOR UPDATE OF h`,keys)).rows[0];
  const receipt={runId:spec.run_id,settlementId:spec.settlement_id};
  if (!hold || !['awaiting_bill','settled'].includes(hold.state)) throw Error('SPEND_NOT_FINAL');
  const saved=(await client.query(`SELECT previous_settlement_id,evidence_sha256,charges FROM harniqo.run_spend_statements
    WHERE run_id=$1 AND settlement_id=$2`,[spec.run_id,spec.settlement_id])).rows[0];
  if (saved) {
    if (saved.previous_settlement_id!==previous || saved.evidence_sha256!==spec.evidence_sha256 ||
      !isDeepStrictEqual(saved.charges,charges)) throw Error('SPEND_SETTLEMENT_CONFLICT');
    return receipt;
  }
  if (hold.settlement_id!==previous) throw Error('SPEND_SETTLEMENT_CONFLICT');
  const attempts=(await client.query(`SELECT attempt_id,released_at FROM harniqo.hermes_attempts
    WHERE organization_id=$1 AND project_id=$2 AND run_id=$3 ORDER BY attempt_id FOR SHARE`,keys.slice(0,3))).rows;
  if (attempts.length!==charges.length || attempts.some((a,i)=>!a.released_at || a.attempt_id!==charges[i].attempt_id))
    throw Error('SPEND_NOT_FINAL');
  // Record the entire confirmed amount even if it exceeds the original hold.
  // The next admission sees the overrun. Missing evidence never clears a hold.
  const inserted=await client.query(`INSERT INTO harniqo.run_spend_statements
      (run_id,settlement_id,previous_settlement_id,evidence_sha256,charges,amount)
    SELECT $1,$2,$3,$4,$5::jsonb,sum((item->>'model')::numeric+(item->>'environment')::numeric)
      FROM jsonb_array_elements($5::jsonb) item ON CONFLICT DO NOTHING RETURNING amount`,
    [spec.run_id,spec.settlement_id,previous,spec.evidence_sha256,JSON.stringify(charges)]);
  if (!inserted.rowCount) throw Error('SPEND_SETTLEMENT_CONFLICT');
  await client.query(`UPDATE harniqo.run_spend_holds SET state='settled',settlement_id=$2 WHERE run_id=$1`,
    [spec.run_id,spec.settlement_id]);
  // A lock wait can advance the hold to a settlement invisible to the
  // locking SELECT's snapshot. Read that immutable amount in this statement.
  const result=await client.query(`UPDATE harniqo.project_spend_accounts
    SET held=held-$3,settled=settled+$4-CASE WHEN $5::uuid IS NULL THEN 0 ELSE
      (SELECT amount FROM harniqo.run_spend_statements WHERE settlement_id=$5) END,
      awaiting_bills=awaiting_bills-$6 WHERE organization_id=$1 AND project_id=$2`,
    [...keys.slice(0,2),adjusting?'0':hold.per_run_hold,inserted.rows[0].amount,previous,adjusting?0:1]);
  if (result.rowCount!==1) throw Error('SPEND_SETTLEMENT_CONFLICT');
  return receipt;
}
async function settleVerification(client,spec,adjusting) {
  const previous=adjusting?spec.previous_settlement_id:null;
  const vid=spec.verification_id;
  if (!exact(spec,[...scope,'verification_id','settlement_id','evidence_sha256','model','environment',
      ...(adjusting?['previous_settlement_id']:[])]) || !id(vid) || !id(spec.settlement_id)
    || (adjusting && (!id(previous)||previous===spec.settlement_id)) || !money(spec.model) || !money(spec.environment)
    || typeof spec.evidence_sha256!=='string' || !/^[0-9a-f]{64}$/u.test(spec.evidence_sha256))
    throw Error('INVALID_SPEND_SETTLEMENT');
  const hold=(await client.query(`SELECT h.state,h.settlement_id,h.judge,v.per_verification_hold
    FROM harniqo.verification_spend_holds h JOIN harniqo.project_spend_revisions v USING(revision_id)
    JOIN harniqo.verification_archives a ON a.verification_attempt_id=h.verification_id
    WHERE h.verification_id=$1 AND v.organization_id=$2 AND v.project_id=$3 AND v.currency=$4 FOR UPDATE OF h`,
    [vid,spec.organization_id,spec.project_id,spec.currency])).rows[0];
  if (!hold || !['awaiting_bill','settled'].includes(hold.state)) throw Error('SPEND_NOT_FINAL');
  if (!hold.judge && !/^0(?:\.0+)?$/u.test(spec.model)) throw Error('INVALID_SPEND_SETTLEMENT');
  const receipt={verificationId:vid,settlementId:spec.settlement_id};
  const args=[vid,spec.settlement_id,previous,spec.evidence_sha256,spec.model,spec.environment];
  const saved=await client.query(`SELECT previous_settlement_id IS NOT DISTINCT FROM $3 AND evidence_sha256=$4
    AND model=$5 AND environment=$6 AS matches FROM harniqo.verification_spend_statements
    WHERE verification_id=$1 AND settlement_id=$2`,args);
  if (saved.rowCount) {
    if (!saved.rows[0].matches) throw Error('SPEND_SETTLEMENT_CONFLICT');
    return receipt;
  }
  if (hold.settlement_id!==previous) throw Error('SPEND_SETTLEMENT_CONFLICT');
  const inserted=await client.query(`INSERT INTO harniqo.verification_spend_statements
      (verification_id,settlement_id,previous_settlement_id,evidence_sha256,model,environment)
    VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING amount`,args);
  if (!inserted.rowCount) throw Error('SPEND_SETTLEMENT_CONFLICT');
  await client.query(`UPDATE harniqo.verification_spend_holds SET state='settled',settlement_id=$2
    WHERE verification_id=$1`,[vid,spec.settlement_id]);
  const result=await client.query(`UPDATE harniqo.project_spend_accounts SET held=held-$3,
    settled=settled+$4-coalesce((SELECT amount FROM harniqo.verification_spend_statements WHERE settlement_id=$5),0),
    awaiting_bills=awaiting_bills-$6 WHERE organization_id=$1 AND project_id=$2`,
    [spec.organization_id,spec.project_id,adjusting?'0':hold.per_verification_hold,
      inserted.rows[0].amount,previous,adjusting?0:1]);
  if (result.rowCount!==1) throw Error('SPEND_SETTLEMENT_CONFLICT');
  return receipt;
}

async function settleStorage(client,spec,adjusting) {
  const previous=adjusting?spec.previous_settlement_id:null;
  if (!exact(spec,[...scope,'month','amount','evidence_sha256','settlement_id',...(adjusting?['previous_settlement_id']:[])])
      || typeof spec.month!=='string'||!/^[1-9][0-9]{3}-(?:0[1-9]|1[012])$/u.test(spec.month)
      || !money(spec.amount)||!id(spec.settlement_id)||typeof spec.evidence_sha256!=='string'
      || !/^[a-f0-9]{64}$/u.test(spec.evidence_sha256)||(adjusting&&(!id(previous)||previous===spec.settlement_id)))
    throw Error('INVALID_SPEND_SETTLEMENT');
  const keys=[spec.organization_id,spec.project_id];
  const account=await client.query('SELECT 1 FROM harniqo.project_spend_accounts WHERE organization_id=$1 AND project_id=$2 AND currency=$3 FOR UPDATE',
    [...keys,spec.currency]);
  if(!account.rowCount) throw Error('UNKNOWN_SPEND_POLICY');
  const args=[...keys,spec.month+'-01',spec.settlement_id,previous,spec.amount,spec.evidence_sha256];
  const saved=await client.query(`SELECT previous_settlement_id IS NOT DISTINCT FROM $5 AND amount=$6 AND evidence_sha256=$7 AS matches
    FROM harniqo.storage_statements WHERE organization_id=$1 AND project_id=$2 AND period=$3 AND settlement_id=$4`,args);
  const receipt={projectId:spec.project_id,month:spec.month,settlementId:spec.settlement_id};
  if(saved.rows[0]?.matches) return receipt;
  const current=await client.query(`SELECT settlement_id,amount FROM harniqo.storage_statements s
    WHERE organization_id=$1 AND project_id=$2 AND period=$3
    AND NOT EXISTS(SELECT FROM harniqo.storage_statements n WHERE n.previous_settlement_id=s.settlement_id)`,args.slice(0,3));
  if(saved.rowCount||(current.rows[0]?.settlement_id??null)!==previous) throw Error('SPEND_SETTLEMENT_CONFLICT');
  const inserted=await client.query(`INSERT INTO harniqo.storage_statements
    (organization_id,project_id,period,settlement_id,previous_settlement_id,amount,evidence_sha256)
    VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,args);
  if(!inserted.rowCount) throw Error('SPEND_SETTLEMENT_CONFLICT');
  await client.query('UPDATE harniqo.project_spend_accounts SET settled=settled+$3-$4 WHERE organization_id=$1 AND project_id=$2',
    [...keys,spec.amount,current.rows[0]?.amount??'0']);
  return receipt;
}
