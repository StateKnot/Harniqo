import assert from 'node:assert/strict';
import {verificationDocument,type VerificationArchive} from '@harniqo/client/runtime';
import {randomUUID} from 'node:crypto';
import {sql,type Kysely} from 'kysely';
import type {ExperimentProgress,TrialReviewPage,TrialReview} from '@harniqo/client/runtime';

export async function verifyTrialReviews(db:Kysely<unknown>,path:string,project:string,actor:string,token:string,outsider:string,
  http:(path:string,token?:string,input?:unknown,key?:string)=>Promise<Response>) {
  const scope=sql`project_id=${project}::uuid AND principal_id=${actor}::uuid`;
  const {experiment_id:id,ordinal,verification_id}=(await sql<{experiment_id:string;ordinal:number;verification_id:string}>`
    SELECT v.experiment_id,v.ordinal,v.id AS verification_id FROM harniqo.verification_attempts v
    JOIN harniqo.score_results s ON s.verification_attempt_id=v.id WHERE ${scope} ORDER BY v.requested_at DESC LIMIT 1`.execute(db)).rows[0]!;
  const original=(await sql<{can_manage_deployments:boolean}>`SELECT can_manage_deployments FROM harniqo.project_memberships
    WHERE ${scope}`.execute(db)).rows[0]!.can_manage_deployments;
  const manage=(value:boolean)=>sql`UPDATE harniqo.project_memberships SET can_manage_deployments=${value} WHERE ${scope}`.execute(db);
  const base=path+'/experiments/'+id;
  const url=base+'/reviews';
  const query=url+'?ordinal='+ordinal;
  const read=async<T>(p:Promise<Response>)=>{
    const res=await p;
    assert.equal(res.status,200,await res.clone().text());
    return await res.json() as T;
  };
  const status=()=>read<ExperimentProgress>(http(base+'/execution',token));
  try {
    await manage(true);
    assert.equal((await http(query,outsider)).status,403);
    assert.equal((await http(query.replace(project,randomUUID()),token)).status,403);
    assert.equal((await http(url+'?ordinal=0',token)).status,400);
    assert.equal((await http(url+'?ordinal=2',token)).status,404);
    const archiveUrl=base+'/evidence/'+verification_id;
    const archive=await read<VerificationArchive>(http(archiveUrl,token));
    assert.equal((await http(archiveUrl,outsider)).status,403);
    assert.equal((await http(archiveUrl.replace(project,randomUUID()),token)).status,403);
    assert.equal((await http(archiveUrl.replace(id,randomUUID()),token)).status,404);
    assert.equal((await http(archiveUrl.replace(verification_id,randomUUID()),token)).status,404);
    assert.doesNotMatch(archive.document,/"(?:output|reasoning|policy|object_key|signature|workspace_id|prompt|expected|runner_id|resource_id)"/);
    const file=verificationDocument(archive.document);
    assert.equal(file?.experiment_id,id);
    const first=await read<TrialReviewPage>(http(query,token));
    assert.equal(first.revision,0);
    assert.equal(file?.output_sha256,first.evidence.output_sha256);
    assert.deepEqual(file?.verification,first.evidence.verification);
    assert.equal(first.evidence.verification.id,verification_id);
    assert.equal(first.evidence.verification.state,'passed');
    assert.ok(first.evidence.output.length);
    assert.doesNotMatch(JSON.stringify(first),/"expected"|object_key|secret_ref/);
    assert.equal((await status()).can_review,true);
    const body={ordinal,evidence_sha256:first.evidence_sha256,revision:0,decision:'fail',reason:'Manual discrepancy'};
    const key=randomUUID();
    const submit=(data:object=body,k:string=key)=>http(url,token,data,k);
    assert.equal((await submit({...body,evidence_sha256:'a'.repeat(64)})).status,409);
    assert.equal((await submit({...body,author_id:actor})).status,400);
    assert.equal((await submit({...body,reason:'  '})).status,400);
    const saved=await Promise.all([read<TrialReview>(submit()),read<TrialReview>(submit())]);
    assert.deepEqual(saved[0],saved[1]);
    assert.equal(saved[0].author_id,actor);
    assert.equal(saved[0].revision,1);
    assert.equal((await submit({...body,reason:'altered'})).status,409);
    assert.equal((await submit(body,randomUUID())).status,409);
    for(let revision=1;revision<=10;revision++)
      await read<TrialReview>(submit({...body,decision:'uncertain',revision},randomUUID()));
    const current=await read<TrialReviewPage>(http(query,token));
    assert.equal(current.revision,11);
    assert.equal(current.records.length,10);
    assert.equal(current.next_before,2);
    assert.deepEqual(current.evidence,first.evidence);
    const prior=await read<TrialReviewPage>(http(query+'&before=2',token));
    assert.deepEqual(prior.records,[saved[0]]);
    assert.equal(prior.next_before,null);
    await manage(false);
    assert.equal((await submit()).status,403);
    assert.equal((await http(query,token)).status,403);
    const summary=await status();
    assert.equal(summary.can_review,false);
    assert.deepEqual(await read<VerificationArchive>(http(archiveUrl,token)),archive);
    const roles=(await sql<{can_submit:boolean;can_approve:boolean}>`SELECT can_submit,can_approve FROM harniqo.project_memberships WHERE ${scope}`.execute(db)).rows[0]!;
    await sql`UPDATE harniqo.project_memberships SET can_read=false,can_submit=false,can_approve=false WHERE ${scope}`.execute(db);
    try {assert.equal((await http(archiveUrl,token)).status,403);}
    finally {await sql`UPDATE harniqo.project_memberships SET can_read=true,can_submit=${roles.can_submit},
      can_approve=${roles.can_approve} WHERE ${scope}`.execute(db);}
    assert.equal(summary.items[ordinal-1]?.review_count,11);
    assert.equal(summary.items[ordinal-1]?.verification?.state,'passed');
    assert.doesNotMatch(JSON.stringify(summary),/Manual discrepancy|evidence_sha256/);
    console.log(JSON.stringify({scope:'trial reviews',immutableScore:true,revocation:true,concurrentReplay:true,pages:2}));
  } finally {await manage(original);}
}
