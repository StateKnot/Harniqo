import {createHash} from 'node:crypto';
import {sql,type Kysely} from 'kysely';
import type {TrialReview,TrialReviewDraft,TrialReviewEvidence} from '@harniqo/client/runtime';
import {contractValidator} from '@harniqo/contracts/validation';
import {manifestHash} from './execution-manifest.ts';
import {inScope,RunStoreError,type ProjectPrincipal} from './index.ts';

const validEvidence=contractValidator<TrialReviewEvidence>('TrialReviewEvidence');
const fields=sql`id,author_id,ordinal,revision,decision,reason,evidence_sha256,
  to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at`;

export function trialReviews(db:Kysely<unknown>,scope:ProjectPrincipal,id:string,ordinal:number,
  action:{before:number}|{key:string;body:TrialReviewDraft}) {
  return inScope(db,scope,async tx=>{
    const {organizationId:org,projectId:pid,principalId:actor}=scope;
    const append='body' in action;
    if(append) {
      const {reason}=action.body;
      if(!reason.isWellFormed() || !reason.trim() || reason.trim()!==reason || /[\x00-\x08\x0b-\x1f\x7f]/u.test(reason))
        throw new RunStoreError('VALIDATION_FAILED');
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${id}::text||':'||${ordinal}::text,98))`.execute(tx);
    }
    // Recheck even on replay. A viewer can read experiment totals, never grading material.
    const grant=await sql`SELECT FROM harniqo.project_memberships WHERE
      (organization_id,project_id,principal_id)=(${org},${pid},${actor}) AND can_read AND can_manage_deployments`.execute(tx);
    if(!grant.rows.length) throw new RunStoreError('FORBIDDEN');
    const evidence=(await sql<{value:unknown}>`SELECT harniqo.trial_review_evidence(
      ${pid},${id},${ordinal}) AS value`.execute(tx)).rows[0]?.value;
    if(!evidence) throw new RunStoreError('NOT_FOUND');
    if(!validEvidence(evidence) || createHash('sha256').update(evidence.output).digest('hex')!==evidence.output_sha256)
      throw new RunStoreError('CONFIGURATION_UNAVAILABLE');
    const digest=manifestHash(evidence);
    const sample=sql`(organization_id,project_id,experiment_id,ordinal)=(${org},${pid},${id},${ordinal})`;
    const revision=(await sql<{n:number}>`SELECT coalesce(max(revision),0) AS n FROM harniqo.trial_reviews WHERE ${sample}`.execute(tx)).rows[0]!.n;
    if(!append) {
      const before=action.before||revision+1;
      if(before>revision+1) throw new RunStoreError('VALIDATION_FAILED');
      const records=(await sql<TrialReview>`SELECT ${fields} FROM harniqo.trial_reviews WHERE ${sample}
        AND revision<${before} ORDER BY revision DESC LIMIT 10`.execute(tx)).rows;
      if(records.some(r=>r.evidence_sha256!==digest)) throw new RunStoreError('REVISION_CONFLICT');
      const last=records.at(-1)?.revision;
      return {evidence,evidence_sha256:digest,revision,records,next_before:last && last>1?last:null};
    }
    const {body,key}=action;
    const prior=(await sql<TrialReview>`SELECT ${fields} FROM harniqo.trial_reviews
      WHERE ${sample} AND author_id=${actor} AND request_key=${key}`.execute(tx)).rows[0];
    if(prior) {
      if(prior.revision!==body.revision+1 || prior.decision!==body.decision || prior.reason!==body.reason ||
        prior.evidence_sha256!==body.evidence_sha256) throw new RunStoreError('IDEMPOTENCY_CONFLICT');
      return prior;
    }
    if(body.revision!==revision || body.evidence_sha256!==digest) throw new RunStoreError('REVISION_CONFLICT');
    const saved=(await sql<TrialReview>`INSERT INTO harniqo.trial_reviews
      (organization_id,project_id,experiment_id,ordinal,trial_id,verification_id,evidence_sha256,author_id,request_key,revision,decision,reason)
      VALUES(${org},${pid},${id},${ordinal},${evidence.trial_id},${evidence.verification.id},${digest},${actor},${key},
        ${revision+1},${body.decision},${body.reason}) ON CONFLICT DO NOTHING RETURNING ${fields}`.execute(tx)).rows[0];
    if(!saved) throw new RunStoreError('IDEMPOTENCY_CONFLICT');
    return saved;
  });
}
