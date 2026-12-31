import { isDeepStrictEqual } from 'node:util';
import { sql, type Kysely } from 'kysely';
import type { ComparisonAnalysis, ComparisonProgress, ComparisonReview, ComparisonReviewDraft } from '@harniqo/client/runtime';
import { checkMembership, inScope, RunStoreError, type ProjectPrincipal } from './index.ts';

const fields=sql`id,comparison_id,author_id,review,
  to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at`;

export function comparisonAnalysis(db:Kysely<unknown>,scope:ProjectPrincipal,id:string,cursor:string|null,limit:number) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,false);
    const {organizationId:org,projectId:pid,principalId:actor}=scope;
    const result=await sql<Omit<ComparisonAnalysis,'items'|'next_cursor'>>`
      SELECT c.id AS comparison_id,c.plan->>'snapshot_sha256' AS snapshot_sha256,m.can_submit AS can_review,
        to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS measured_at,
        harniqo.comparison_metrics(c.project_id,c.id) AS metrics
      FROM harniqo.comparisons c JOIN harniqo.project_memberships m USING(organization_id,project_id)
      WHERE (c.organization_id,c.project_id,c.id,m.principal_id)=(${org},${pid},${id},${actor}) AND m.can_read`.execute(tx);
    const info=result.rows[0];
    if(!info?.metrics) throw new RunStoreError('NOT_FOUND');
    const {rows}=await sql<ComparisonReview>`SELECT ${fields} FROM harniqo.comparison_reviews
      WHERE (organization_id,project_id,comparison_id)=(${org},${pid},${id})
        AND (${cursor}::uuid IS NULL OR (created_at,id)<(SELECT created_at,id FROM harniqo.comparison_reviews
           WHERE comparison_id=${id} AND id=${cursor}))
      ORDER BY created_at DESC,id DESC LIMIT ${limit+1}`.execute(tx);
    return {...info,items:rows.slice(0,limit),next_cursor:rows.length>limit?rows[limit-1]!.id:null};
  });
}

export function reviewComparison(db:Kysely<unknown>,scope:ProjectPrincipal,id:string,key:string,review:ComparisonReviewDraft) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,true);
    const {organizationId:org,projectId:pid,principalId:actor}=scope;
    if(!review.reason.trim() || !review.task_scope.trim() || (review.reason+review.task_scope).includes('\0'))
      throw new RunStoreError('VALIDATION_FAILED');
    const replay=async()=>{
      const row=(await sql<ComparisonReview>`SELECT ${fields} FROM harniqo.comparison_reviews
        WHERE (organization_id,project_id,author_id,request_key)=(${org},${pid},${actor},${key})`.execute(tx)).rows[0];
      if(row && (row.comparison_id!==id || !isDeepStrictEqual(row.review,review)))
        throw new RunStoreError('IDEMPOTENCY_CONFLICT');
      return row;
    };
    const prior=await replay();
    if(prior) return prior;
    const progress=(await sql<{v:ComparisonProgress|null}>`SELECT harniqo.comparison_execution(${pid},${id}) AS v`.execute(tx)).rows[0]?.v;
    if(!progress) throw new RunStoreError('NOT_FOUND');
    const job=progress.items.find(item=>item.root_id===review.root_id);
    if(!job || job.run_id!==review.run_id || progress.snapshot_sha256!==review.snapshot_sha256
      || (review.kind==='choice' && (!job.run_id || !['succeeded','failed','cancelled'].includes(job.state))))
      throw new RunStoreError('REVISION_CONFLICT');
    const inserted=await sql<ComparisonReview>`INSERT INTO harniqo.comparison_reviews
      (organization_id,project_id,author_id,request_key,comparison_id,review)
      VALUES(${org},${pid},${actor},${key},${id},${JSON.stringify(review)}::jsonb)
      ON CONFLICT DO NOTHING RETURNING ${fields}`.execute(tx);
    const saved=inserted.rows[0]??await replay();
    if(!saved) throw new RunStoreError('REVISION_CONFLICT');
    return saved;
  });
}
