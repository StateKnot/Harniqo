import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {claimVerification,verificationMaterial,finishVerification,type GradingRunner} from '../runner-registration/verification.ts';
import {createHash,createHmac,randomBytes,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import type {Pool,Client} from 'pg';
import {verificationDocument,validExperimentUsage} from '@harniqo/client/runtime';
import {reconcileUsagePage} from '@harniqo/client/experiment-ledger';
import {contractValidator} from '@harniqo/contracts/validation';
import {manifestHash} from './execution-manifest.ts';

const script=fileURLToPath(new URL('../../runner/evaluation/verifier.py',import.meta.url));
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const ownerValid=contractValidator('ExecutionOwner');
const resultValid=contractValidator('VerificationResult');

// Runs the actual verifier on synthetic bytes only. Production delivery
// requires a dedicated VM. This check does not substantiate isolation.
function grade(data:object,bytes=Buffer.alloc(0),program=script){
  const input=Buffer.concat([Buffer.from(JSON.stringify(data)+'\n'),bytes]);
  const report=JSON.parse(execFileSync(process.env.HARNIQO_TEST_HARBOR_PYTHON!,['-I','-B','-S','-c',
    "import sys,runpy,json;s=sys.stdin.buffer;print(json.dumps(runpy.run_path(sys.argv[1])['grade'](json.loads(s.readline()),s)))",program],{
    input,env:{},timeout:5000,maxBuffer:8192,
  }).toString());
  assert.ok(resultValid(report.result));
  return report;
}

async function gradingFixture(db:Pool|Client,org:string,project:string,revision:string,verifier:GradingRunner,key:Buffer) {
  const issuer=sha(key),keys=new Map([[issuer,key]]);
  const req=randomUUID(),resource=randomUUID();
  const register=async()=> (await db.query(`INSERT INTO harniqo.runner_registrations(organization_id,project_id,execution_target_id,
    pool_id,platform_epoch,max_capacity,token_hash,fingerprint,certificate_pem,certificate_expires_at,last_request,
    last_csr_hash,build_id,policy_hash,capacity,heartbeat_until)
    VALUES($1,$2,$3,$4,$5,1,$6,$7,'grading fixture',clock_timestamp()+interval '5 minutes',gen_random_uuid(),
      $6,$8,$9,1,clock_timestamp()+interval '60 seconds') RETURNING runner_id`,
    [org,project,randomUUID(),randomUUID(),verifier.epoch,sha(randomBytes(32)),verifier.fp,verifier.build,verifier.policy])).rows[0].runner_id;
  const {registerGradingSlot}=await import(new URL('../../../deploy/workbench/vm-route.mjs',import.meta.url).href);
  const binding={organization_id:org,project_id:project,platform_epoch:verifier.epoch,
    resource_id:resource,workspace_id:randomUUID(),revision_id:revision,template_id:'grading',
    configuration_sha256:sha(randomBytes(32)),program_sha256:sha(await readFile(script)),issuer_id:issuer,recovery_generation:1};
  const bind=(rid:string,patch={})=>registerGradingSlot(db,{...binding,runner_id:rid,...patch},keys);
  return {register,bind,req,resource,keys};
}

function controlledStop(reservation:NonNullable<Awaited<ReturnType<typeof claimVerification>>>,id:string,key:Buffer) {
  const {signature:_,issued_at,expires_at:__,...claims}=reservation.broker_lease.claims;
  assert.equal(claims.attempt_id,id);
  const stop=(method:string,change:object={})=>{
    const payload={...claims,attempt_id:id,confirmed_at:Number(issued_at)+1,method,...change};
    const signature=createHmac('sha256',key).update('harniqo-resource-broker-v1\0stopped\0')
      .update(JSON.stringify(payload,Object.keys(payload).sort())).digest('hex');
    return {...payload,signature};
  };
  return {stop,claims};
}

// Use the restricted Runner role and the normal archive path. The broker
// and VM are controlled fixtures, and the exact-text grader runs locally.
export async function prepareTextGrader(db:Client,runner:Pool,epoch:string,org:string,project:string,revision:string) {
  const key=randomBytes(32);
  const verifier={runner,epoch,fp:sha(randomBytes(32)),build:'fixture',policy:sha(randomBytes(32))};
  const {register,bind,req,resource,keys}=await gradingFixture(db,org,project,revision,verifier,key);
  const runnerId=await register();
  await bind(runnerId);
  return {runnerId,resource,async claim(){
    const reservation=await claimVerification(verifier,req,resource,keys);
    assert.ok(reservation);
    const id=reservation.owner.verification_attempt_id;
    const material=await verificationMaterial(verifier,id);
    assert.equal(material.agent_attempt_id,reservation.agent_attempt_id);
    const proof=controlledStop(reservation,id,key).stop('libvirt_absent_after_confirmed_start');
    return {id,material,report:grade(material),
      finish:(report:Parameters<typeof finishVerification>[3])=>finishVerification(verifier,id,proof,report,keys)};
  }};
}

type GradingApi={key:Buffer;fp:string;policy:string;post:(path:string,body:object,status:number)=>Promise<unknown>};
export async function verifyGrading(db:Pool,runId:string,attemptId:string,candidate:GradingRunner,api:GradingApi){
  const {rows}=await db.query(`SELECT id,trial_id,organization_id,project_id,verifier_revision_id
    FROM harniqo.verification_attempts WHERE run_id=$1`,[runId]);
  assert.equal(rows.length,1);
  const {id,trial_id:trial,organization_id:org,project_id:project,verifier_revision_id:revision}=rows[0];
  const verifier={...candidate,fp:api.fp,policy:api.policy};
  const {register,bind,req,resource,keys}=await gradingFixture(db,org,project,revision,verifier,api.key);
  const post=(path:string,extra:object={},status=200)=>api.post(path,{build_id:verifier.build,...extra},status);
  const path='/'+id+'/';
  const previous=(await db.query('SELECT runner_id FROM harniqo.runner_registrations WHERE fingerprint=$1',[candidate.fp])).rows[0].runner_id;
  await assert.rejects(bind(previous),{code:'HQ409'});
  const registered=await register();
  await assert.rejects(bind(registered,{project_id:randomUUID()}),/GRADING_BINDING_CONFLICT/);
  await assert.rejects(bind(registered,{program_sha256:sha(randomBytes(32))}),/GRADING_BINDING_CONFLICT/);
  assert.deepEqual(await bind(registered),await bind(registered));
  await assert.rejects(bind(registered,{workspace_id:randomUUID()}),/GRADING_BINDING_CONFLICT/);
  await assert.rejects(claimVerification(candidate,req,resource,keys),{code:'42501'});
  await assert.rejects(verificationMaterial(verifier,id),{code:'42501'});
  const [reservation,replay]=await Promise.all([claimVerification(verifier,req,resource,keys),claimVerification(verifier,req,resource,keys)]);
  assert.ok(reservation);
  assert.deepEqual(replay,reservation);
  const claim={request_id:req,resource_id:resource};
  assert.deepEqual(await post(':claim',claim),reservation);
  await post(':claim',{...claim,resource_id:randomUUID()},403);
  await post(':claim',{...claim,request_id:randomUUID()},204);
  assert.equal(await claimVerification(verifier,randomUUID(),resource,keys),null);
  await assert.rejects(verificationMaterial(candidate,id),{code:'42501'});
  await assert.rejects(verificationMaterial(verifier,attemptId),{code:'42501'});
  // Recreate lost delivery after expiration, then restore the fixture clock.
  await db.query("UPDATE harniqo.verification_leases SET expires_at=clock_timestamp()-interval '2 seconds',"+
    "claims=jsonb_set(claims,'{expires_at}',to_jsonb(floor(extract(epoch FROM clock_timestamp()))::bigint-2)) WHERE resource_id=$1",[resource]);
  const expired=await claimVerification(verifier,req,resource,keys);
  assert.ok(expired && Number(expired.broker_lease.claims.expires_at)*1000<Date.now());
  assert.equal(expired.owner.verification_attempt_id,id);
  await post(path+'material',{},403);
  const until=reservation.broker_lease.claims.expires_at;
  await db.query("UPDATE harniqo.verification_leases SET expires_at=to_timestamp($2::bigint),"+
    "claims=jsonb_set(claims,'{expires_at}',to_jsonb($2::bigint)) WHERE resource_id=$1",[resource,until]);
  const material=await verificationMaterial(verifier,id);
  assert.deepEqual(await post(path+'material'),material);
  await post('/'+attemptId+'/material',{},403);
  await post(path+'artifact',{object_key:'arbitrary'},400);
  await post(path+'artifact',{},400);
  const {stop,claims}=controlledStop(reservation,id,api.key);
  const proof=stop('libvirt_absent_after_confirmed_start');
  assert.ok(ownerValid(material.owner));
  assert.deepEqual(material.owner,{kind:'verification_attempt',trial_id:trial,verification_attempt_id:id});
  assert.equal(reservation.agent_attempt_id,attemptId);
  assert.equal(reservation.output_sha256,material.output_sha256);
  assert.equal(reservation.artifact_sha256,null);
  assert.equal(material.agent_attempt_id,attemptId);
  assert.notEqual(id,attemptId);
  assert.doesNotMatch(JSON.stringify(material),/prompt|object_key|secret_ref|workspace_id/);
  const grants=await db.query(`SELECT rolname FROM pg_roles WHERE rolname IN
    ('harniqo_control','harniqo_runner_api','harniqo_worker','harniqo_model_gateway')
    AND (has_table_privilege(rolname,'harniqo.verification_attempts','SELECT,INSERT,UPDATE')
      OR has_table_privilege(rolname,'harniqo.score_results','SELECT,INSERT,UPDATE')
      OR has_table_privilege(rolname,'harniqo.verification_archives','INSERT,UPDATE,DELETE')
      OR (rolname<>'harniqo_control' AND has_table_privilege(rolname,'harniqo.verification_archives','SELECT'))
      OR has_table_privilege(rolname,'harniqo.verification_spend_holds','SELECT,INSERT,UPDATE')
      OR has_table_privilege(rolname,'harniqo.verification_spend_statements','SELECT,INSERT,UPDATE')
      OR has_function_privilege(rolname,'harniqo.reserve_grading(uuid)','EXECUTE')
      OR has_function_privilege(rolname,'harniqo.archive_verification(uuid)','EXECUTE')
      OR has_function_privilege(rolname,'harniqo.verification_material(uuid)','EXECUTE')
      OR has_function_privilege(rolname,'harniqo.record_verification(uuid,jsonb)','EXECUTE'))`);
  assert.deepEqual(grants.rows,[]);
  const report=grade(material);
  assert.equal(report.result.outcome,'passed');
  const corrupt=grade({...material,output:'altered'});
  assert.equal(corrupt.result.outcome,'verifier_error');
  assert.equal(corrupt.result.error_code,'OUTPUT_INTEGRITY');
  assert.equal('score' in corrupt.result,false);
  assert.equal(grade({...material,version_sha256:'0'.repeat(64)}).reason,'VERIFIER_VERSION_MISMATCH');
  assert.equal(grade({...material,verifier:{...material.verifier,expected:'changed'}}).reason,'VERIFIER_MATERIAL_MISMATCH');
  const different={...material,output:'wrong',output_sha256:sha(Buffer.from('wrong'))};
  const wrong=grade(different);
  assert.equal(wrong.reason,'text_mismatch');
  assert.equal(wrong.result.outcome,'failed');

  const file=Buffer.from('immutable file');
  const spec={kind:'artifact_sha256',filename:'proof.txt',sha256:sha(file)};
  const fileCase={...material,kind:spec.kind,verifier:spec,verifier_sha256:manifestHash([material.success_condition,spec])};
  assert.equal(grade(fileCase).reason,'artifact_missing');
  const attached=(content:Buffer)=>({...fileCase,artifact:{filename:spec.filename,sha256:sha(content),size_bytes:content.length}});
  assert.equal(grade(attached(file),file).result.outcome,'passed');
  const differentFile=Buffer.from('a different file');
  assert.equal(grade(attached(differentFile),differentFile).reason,'artifact_mismatch');
  assert.equal(grade(attached(file),differentFile).reason,'ARTIFACT_INTEGRITY');
  assert.equal(grade(attached(file),file.subarray(1)).reason,'ARTIFACT_INTEGRITY');

  const save=async(value:object)=>(await db.query('SELECT harniqo.record_verification($1,$2) AS result',[id,value])).rows[0].result;
  for(const change of [{agent_attempt_id:randomUUID()},{trial_id:randomUUID()},{verification_attempt_id:randomUUID()},
      {verifier_revision_id:randomUUID()},{input_artifact_sha256s:[]},{score:0}]){
    await assert.rejects(save({...report,result:{...report.result,...change}}),{code:'22023'});
  }
  // A valid verifier error must be recordable independently from the successful Agent Run.
  const tx=await db.connect();
  try {
    await tx.query('BEGIN');
    const {experiment_id:eid,principal_id:actor}=(await tx.query(
      'SELECT experiment_id,principal_id FROM harniqo.verification_attempts WHERE id=$1',[id])).rows[0];
    await tx.query("SELECT set_config('app.organization_id',$1,true),set_config('app.principal_id',$2,true)",[org,actor]);
    const progress=async(secondary=false)=>{
      const result=(await tx.query('SELECT harniqo.experiment_execution($1,$2) AS value',[project,eid])).rows[0].value;
      assert.ok(contractValidator<import('@harniqo/client/runtime').ExperimentProgress>('ExperimentProgress')(result));
      assert.equal(result.items[0]!.attempt_id,attemptId);
      return secondary?result.items[0]!.judge:result.items[0]!.verification;
    };
    const ledger=async()=>{
      const {manifest,page:result}=(await tx.query(`SELECT manifest,harniqo.experiment_usage($1,$2,0) AS page
        FROM harniqo.experiment_manifests WHERE id=$2`,[project,eid])).rows[0];
      assert.ok(validExperimentUsage(result),JSON.stringify(result));
      reconcileUsagePage(manifest,result);
      return result;
    };
    const noTerms=await ledger();
    assert.equal(noTerms.grading.unpriced,1);
    assert.equal(noTerms.grading.combined_amount,null);
    assert.deepEqual(await progress(),{id,state:'running'});
    // Reuse a synthetic Trial with two separately published outputs, each rolled back.
    for(const policy of [
      {kind:'file',filename:'data.csv',format:'csv',checks:[{op:'rows',count:2},{op:'cell',row:2,column:1,expected:'9'}]},
      {kind:'code',filename:'solution.py',runtime:'python3.12',cases:[{stdin:'x',expected:'1'},{stdin:'y',expected:'2'}]}
    ]) {
      await tx.query('SAVEPOINT documents');
      const code=policy.kind==='code';
      const bytes=Buffer.from(code?'print(1,end="")':'a,b\n1,2\n');
      const pin=(await tx.query("SELECT id,program_sha256 FROM harniqo.verifier_revisions WHERE $1=ANY(kinds)",[policy.kind])).rows[0];
      const task={verifier:policy.kind,verifier_sha256:manifestHash([material.success_condition,policy]),
        version_id:pin.id,version_sha256:pin.program_sha256};
      await tx.query(`UPDATE harniqo.dataset_material SET document=jsonb_set(document,'{tasks,0,verifier}',$2::jsonb)
        WHERE id=(SELECT dataset_id FROM harniqo.experiment_manifests WHERE id=$1)`,[eid,policy]);
      await tx.query("UPDATE harniqo.experiment_manifests SET manifest=jsonb_set(manifest,'{tasks,0}',$2::jsonb) WHERE id=$1",[eid,task]);
      await tx.query(`WITH registered AS (
        INSERT INTO harniqo.workbench_objects(organization_id,project_id,principal_id,object_key,purpose,run_id,attempt_id,
          filename,size_bytes,sha256,published_at) VALUES($1,$2,$3,$4,'artifact',$5,$6,$9,$7,$8,now()) RETURNING *)
        INSERT INTO harniqo.workbench_artifacts(organization_id,project_id,principal_id,id,run_id,attempt_id,filename,
          media_type,size_bytes,sha256,object_key) SELECT organization_id,project_id,principal_id,id,run_id,attempt_id,
          filename,'application/octet-stream',size_bytes,sha256,object_key FROM registered`,
        [org,project,actor,['harniqo',org,project,actor,randomUUID()].join('/'),runId,attemptId,bytes.length,sha(bytes),policy.filename]);
      await tx.query('CREATE TEMP TABLE receipt AS SELECT run_id,attempt_id,receipt FROM harniqo.harbor_exchanges WITH NO DATA');
      await tx.query('CREATE TRIGGER grade AFTER INSERT ON receipt FOR EACH ROW EXECUTE FUNCTION harniqo.request_verification()');
      await tx.query('INSERT INTO receipt SELECT run_id,attempt_id,receipt FROM harniqo.harbor_exchanges WHERE attempt_id=$1',[attemptId]);
      const doc=(await tx.query(`SELECT harniqo.verification_material(id) AS material FROM harniqo.verification_attempts
        WHERE agent_attempt_id=$1 AND kind=$2`,[attemptId,policy.kind])).rows[0].material;
      assert.deepEqual(doc.verifier,policy);
      const docId=doc.owner.verification_attempt_id;
      assert.deepEqual(await progress(),{id:docId,state:'pending'});
      // Candidate programs run only in isolated Linux. Exercise the DB with a controlled code receipt.
      const evidence=code?{reason:'tests_failed',result:{...report.result,verification_attempt_id:docId,
        verifier_revision_id:pin.id,input_artifact_sha256s:[doc.output_sha256,sha(bytes)],outcome:'failed',score:0,
        verdicts:['passed','wrong_output']}}:grade(doc,bytes,script.replace('/verifier.py','/document_verifier.py'));
      const field=code?'verdicts':'checks';
      const expected=code?['passed','wrong_output']:[true,false];
      assert.deepEqual(evidence.result[field],expected);
      const record=(items:unknown[])=>tx.query('SELECT harniqo.record_verification($1,$2)',[docId,
        {...evidence,result:{...evidence.result,[field]:items}}]);
      for(const invalid of code?[['passed'],['passed','passed'],['passed','stdin'],[false,'runtime_error']]:
        [[false],[true,true],['answer',false]]) {
        await tx.query('SAVEPOINT rejected');
        await assert.rejects(record(invalid),{code:'22023'});
        await tx.query('ROLLBACK TO rejected');
      }
      await record(expected);
      assert.deepEqual(await progress(),{id:docId,state:'failed',reason:evidence.reason,[field]:expected});
      await tx.query('ROLLBACK TO documents');
    }
    // A success claim in plain prose is not a replayable browser action sequence.
    await tx.query('SAVEPOINT browser');
    const booking=JSON.parse(await readFile(new URL('../../desktop/src/renderer/dataset-browser.json',import.meta.url),'utf8')).tasks[0];
    const browserPin=(await tx.query("SELECT id,program_sha256 FROM harniqo.verifier_revisions WHERE 'browser'=ANY(kinds)")).rows[0];
    const policy=JSON.parse(await readFile(new URL('../../desktop/src/renderer/dataset-judge.json',import.meta.url),'utf8')).tasks[0].judge;
    booking.judge=policy;
    const pin=(await tx.query("SELECT id,program_sha256 FROM harniqo.verifier_revisions WHERE 'judge'=ANY(kinds)")).rows[0];
    const judge={model:policy.model,profile_id:policy.profile_id,criteria:2,version_id:pin.id,
      version_sha256:pin.program_sha256,verifier_sha256:manifestHash([booking.success_condition,policy])};
    const reference={input_sha256:manifestHash([booking.prompt,booking.files]),judge,verifier:'browser',verifier_sha256:manifestHash([booking.success_condition,booking.verifier]),
      version_id:browserPin.id,version_sha256:browserPin.program_sha256};
    await tx.query(`UPDATE harniqo.dataset_material SET document=jsonb_set(document,'{tasks,0}',$2::jsonb)
      WHERE id=(SELECT dataset_id FROM harniqo.experiment_manifests WHERE id=$1)`,[eid,booking]);
    // Attach a priced plan only inside this rolled-back fixture. Exercise
    // the same reservation function used by the production admission trigger.
    const {manageSpend}=await import(new URL('../../../deploy/workbench/spend.mjs',import.meta.url).href);
    const scope={organization_id:org,project_id:project,currency:'USD'};
    const terms={...scope,revision_id:randomUUID(),previous_revision_id:randomUUID(),per_run_hold:'3',amount_limit:'5',
      per_verification_hold:'0.25',budget_policy_id:(await tx.query('SELECT budget_policy_id FROM harniqo.runs WHERE id=$1',[runId])).rows[0].budget_policy_id};
    // Other native Runs in this fixture are still active. Seed the earlier
    // revision, then publish the grading terms as an upgrade.
    await tx.query(`INSERT INTO harniqo.project_spend_revisions
      (organization_id,project_id,budget_policy_id,revision_id,currency,amount_limit,per_run_hold)
      VALUES($1,$2,$3,$4,'USD',5,3)`,[org,project,terms.budget_policy_id,terms.previous_revision_id]);
    await tx.query(`INSERT INTO harniqo.project_spend_accounts(organization_id,project_id,currency,revision_id)
      VALUES($1,$2,'USD',$3)`,[org,project,terms.previous_revision_id]);
    await manageSpend(tx,'publish',terms);
    await manageSpend(tx,'publish',terms);
    await assert.rejects(manageSpend(tx,'publish',{...terms,per_verification_hold:'0.26'}),/REVISION_CONFLICT/);
    const priced=(await tx.query('SELECT harniqo.grading_budget($1,1,2) AS plan',[project])).rows[0].plan;
    assert.equal(priced.spend.planned_hold,'3.5');
    assert.equal(priced.spend.verification_count,2);
    await tx.query(`UPDATE harniqo.experiment_manifests SET manifest=jsonb_set(jsonb_set(jsonb_set(
      manifest,'{tasks,0}',$2::jsonb),'{budget}',$3::jsonb),'{draft,max_spend}','"3.49"') WHERE id=$1`,[eid,reference,priced]);
    await tx.query("INSERT INTO harniqo.run_spend_holds(run_id,revision_id,state) VALUES($1,$2,'awaiting_bill')",[runId,terms.revision_id]);
    await tx.query('UPDATE harniqo.project_spend_accounts SET held=3,awaiting_bills=1 WHERE revision_id=$1',[terms.revision_id]);
    const account=async()=>(await tx.query(`SELECT trim_scale(held)::text AS held,trim_scale(settled)::text AS settled,awaiting_bills
      FROM harniqo.project_spend_accounts WHERE revision_id=$1`,[terms.revision_id])).rows[0];
    const reserve=()=>tx.query('SELECT harniqo.reserve_grading($1)',[runId]);
    await tx.query('SAVEPOINT over_cap');
    await assert.rejects(reserve(),{code:'HQ402',message:'experiment_spend_exhausted'});
    await tx.query('ROLLBACK TO over_cap');
    assert.equal((await account()).held,'3');
    await tx.query(`UPDATE harniqo.experiment_manifests SET manifest=jsonb_set(manifest,'{draft,max_spend}','"3.5"') WHERE id=$1`,[eid]);
    await tx.query('SAVEPOINT over_project');
    await tx.query('UPDATE harniqo.project_spend_accounts SET settled=2 WHERE revision_id=$1',[terms.revision_id]);
    await assert.rejects(reserve(),{code:'HQ402',message:'project_spend_exhausted'});
    await tx.query('ROLLBACK TO over_project');
    await reserve();
    const reserved=await ledger();
    assert.equal(reserved.grading.reserved,2);
    assert.equal(reserved.grading.combined_held,'3.5');
    assert.equal(reserved.billing.over_limit,false);
    assert.equal((await account()).held,'3.5');
    await tx.query('SAVEPOINT no_grade');
    // A non-success terminal Harbor exchange releases both unbound holds.
    await tx.query("UPDATE harniqo.harbor_exchanges SET disposition=NULL,receipt=NULL WHERE attempt_id=$1",[attemptId]);
    await tx.query("UPDATE harniqo.harbor_exchanges SET disposition='no_attempt' WHERE attempt_id=$1",[attemptId]);
    assert.equal((await ledger()).grading.released,2);
    assert.equal((await account()).held,'3');
    await tx.query('ROLLBACK TO no_grade');
    await tx.query('CREATE TEMP TABLE receipt AS SELECT run_id,attempt_id,receipt FROM harniqo.harbor_exchanges WITH NO DATA');
    await tx.query('CREATE TRIGGER grade AFTER INSERT ON receipt FOR EACH ROW EXECUTE FUNCTION harniqo.request_verification()');
    await tx.query('INSERT INTO receipt SELECT run_id,attempt_id,receipt FROM harniqo.harbor_exchanges WHERE attempt_id=$1',[attemptId]);
    const browserInput=(await tx.query(`SELECT harniqo.verification_material(id) AS material FROM harniqo.verification_attempts
      WHERE agent_attempt_id=$1 AND kind='browser'`,[attemptId])).rows[0].material;
    assert.equal(browserInput.page_base64,booking.files[0].base64);
    assert.equal(browserInput.artifact,null);
    const browserId=browserInput.owner.verification_attempt_id;
    const rejected=grade(browserInput,Buffer.alloc(0),script.replace('/verifier.py','/browser_verifier.py'));
    assert.equal(rejected.reason,'invalid_actions');
    const browserRecord=(checks:boolean[])=>tx.query('SELECT harniqo.record_verification($1,$2)',[browserId,
      {reason:'state_mismatch',result:{...rejected.result,checks}}]);
    for(const invalid of [[false],Array(6).fill(true)]) {
      await tx.query('SAVEPOINT rejected_browser');
      await assert.rejects(browserRecord(invalid),{code:'22023'});
      await tx.query('ROLLBACK TO rejected_browser');
    }
    const browserChecks=[true,true,true,false,true,true];
    await browserRecord(browserChecks);
    assert.deepEqual(await progress(),{id:browserId,state:'failed',reason:'state_mismatch',checks:browserChecks});
    const judgeInput=(await tx.query(`SELECT harniqo.verification_material(id) AS material FROM harniqo.verification_attempts
      WHERE agent_attempt_id=$1 AND kind='judge'`,[attemptId])).rows[0].material;
    const judgeId=judgeInput.owner.verification_attempt_id;
    assert.notEqual(judgeId,browserId);
    assert.ok(contractValidator<{verifier:object}>('RunnerVerificationMaterial')(judgeInput));
    assert.deepEqual(judgeInput.verifier,policy);
    assert.doesNotMatch(JSON.stringify(judgeInput),/page_base64|booking|expected/);
    assert.deepEqual(await progress(true),{id:judgeId,state:'pending'});
    await tx.query('UPDATE harniqo.project_memberships SET can_manage_deployments=true WHERE project_id=$1 AND principal_id=$2',[project,actor]);
    const humanSample=async()=>(await tx.query('SELECT harniqo.trial_review_evidence($1,$2,1) AS sample',[project,eid])).rows[0].sample;
    assert.equal(await humanSample(),null,'no review until the Judge finishes');
    const evaluate=(content:string)=>grade({...judgeInput,judge_reply:{model:policy.model,profile_id:policy.profile_id,content}},
      Buffer.alloc(0),script.replace('/verifier.py','/judge_verifier.py'));
    const receipt=evaluate('{"checks":[true,true]}');
    const usage={prompt_tokens:10,completion_tokens:5};
    const recordJudge=(body:object)=>tx.query('SELECT harniqo.record_verification($1,$2)',[judgeId,body]);
    for(const bad of [{...receipt,result:{...receipt.result,checks:[true]}},{...receipt,usage:{...usage,amount:1}},
        {...receipt,result:{...receipt.result,checks:[true,false]}},{...receipt,result:{...receipt.result,verification_attempt_id:browserId}}]) {
      await tx.query('SAVEPOINT bad_judge');
      await assert.rejects(recordJudge(bad),{code:'22023'});
      await tx.query('ROLLBACK TO bad_judge');
    }
    await tx.query('SAVEPOINT invalid_judge');
    await recordJudge(evaluate('{"checks":[1,true]}'));
    assert.deepEqual(await progress(true),{id:judgeId,state:'verifier_error',reason:'JUDGE_INVALID_REPLY'});
    await tx.query('ROLLBACK TO invalid_judge');
    await recordJudge({...receipt,usage});
    await recordJudge({...receipt,usage});
    assert.deepEqual((await tx.query('SELECT judge_usage FROM harniqo.score_results WHERE verification_attempt_id=$1',[judgeId])).rows[0].judge_usage,usage);
    assert.deepEqual(await progress(true),{id:judgeId,state:'passed',reason:'matched',checks:[true,true]});
    assert.deepEqual(await progress(),{id:browserId,state:'failed',reason:'state_mismatch',checks:browserChecks});
    const evidence=await humanSample();
    assert.deepEqual(evidence.verification,await progress());
    assert.deepEqual(evidence.judge,await progress(true));
    assert.deepEqual(evidence.policy,policy);
    assert.ok(contractValidator('TrialReviewEvidence')(evidence));
    assert.doesNotMatch(JSON.stringify(evidence),/page_base64|hidden-title|"expected"|"base64"/);
    // Exercise the archive projection for a paired Judge using a synthetic
    // lease inside a rolled-back fixture. The real stop path is exercised below.
    const bill={...scope,verification_id:judgeId,settlement_id:randomUUID(),model:'0.2',environment:'0.01',evidence_sha256:'a'.repeat(64)};
    const settle=(spec:object)=>manageSpend(tx,'settle-verification',spec);
    await assert.rejects(settle(bill),/SPEND_NOT_FINAL/);
    await tx.query('SAVEPOINT judge_archive');
    await tx.query(`UPDATE harniqo.verification_leases SET verification_attempt_id=$2,stop_proof=$3,
      finished_at=clock_timestamp() WHERE verification_attempt_id=$1`,[id,judgeId,{...proof,attempt_id:judgeId}]);
    const judged=verificationDocument((await tx.query('SELECT document FROM harniqo.verification_archives WHERE verification_attempt_id=$1',[judgeId])).rows[0].document);
    assert.equal(judged?.rule_sha256,judge.verifier_sha256);
    assert.deepEqual(judged?.judge,{profile_id:policy.profile_id,model:policy.model,criteria:2,usage});
    assert.deepEqual(judged?.verification,await progress(true));
    assert.doesNotMatch(JSON.stringify(judged),/rubric|page_base64|signature|workspace_id|private-condition/);
    const pending=await ledger();
    assert.equal(pending.grading.awaiting_bill,1);
    assert.equal(pending.grading.items.find(x=>x.judge)?.input_tokens,10);
    assert.equal(pending.grading.amount,null);
    await assert.rejects(settle({...bill,project_id:randomUUID()}),/SPEND_NOT_FINAL/);
    await settle(bill);
    await settle(bill);
    await assert.rejects(settle({...bill,environment:'1'}),/SPEND_SETTLEMENT_CONFLICT/);
    assert.deepEqual(await account(),{held:'3.25',settled:'0.21',awaiting_bills:1});
    const adjustment={...bill,previous_settlement_id:bill.settlement_id,settlement_id:randomUUID(),model:'0.300000000001'};
    await manageSpend(tx,'adjust-verification',adjustment);
    await manageSpend(tx,'adjust-verification',adjustment);
    await settle(bill);
    await assert.rejects(manageSpend(tx,'adjust-verification',{...adjustment,settlement_id:randomUUID()}),/SPEND_SETTLEMENT_CONFLICT/);
    const adjusted=await ledger();
    assert.equal(adjusted.grading.corrected,1);
    assert.equal(adjusted.grading.items.find(x=>x.judge)?.previous_amount,'0.21');
    assert.equal(adjusted.grading.combined_amount,'0.310000000001');
    console.log(JSON.stringify({scope:'M6-08 grading billing',held:adjusted.grading.combined_held,
      corrected:adjusted.grading.combined_amount,over_limit:adjusted.billing.over_limit}));
    assert.equal(adjusted.billing.over_limit,true);
    assert.deepEqual(await account(),{held:'3.25',settled:'0.310000000001',awaiting_bills:1});
    const {report:finance}=await manageSpend(tx,'reconcile',scope);
    assert.equal(finance.grading,'0.310000000001');
    assert.equal(finance.billed,finance.grading);
    assert.equal(finance.held_delta,'0');
    assert.equal(finance.settled_delta,'0');
    await tx.query('ROLLBACK TO judge_archive');
    await assert.rejects(recordJudge({...receipt,usage:{...usage,completion_tokens:3}}),{code:'HQ409'});
    await tx.query('ROLLBACK TO browser');
    await tx.query('SELECT harniqo.record_verification($1,$2)',[id,corrupt]);
    assert.deepEqual(await progress(),{id,state:'verifier_error',reason:'OUTPUT_INTEGRITY'});
    const error=(await tx.query('SELECT result FROM harniqo.score_results WHERE verification_attempt_id=$1',[id])).rows[0].result;
    assert.deepEqual(error,corrupt.result);
    await tx.query('UPDATE harniqo.verification_leases SET stop_proof=$2,finished_at=clock_timestamp() WHERE verification_attempt_id=$1',[id,proof]);
    const fault=verificationDocument((await tx.query('SELECT document FROM harniqo.verification_archives WHERE verification_attempt_id=$1',[id])).rows[0].document);
    assert.equal(fault?.score,null);
    assert.equal(fault?.verification.reason,'OUTPUT_INTEGRITY');
    assert.equal((await tx.query('SELECT state FROM harniqo.runs WHERE id=$1',[runId])).rows[0].state,'succeeded');
  } finally {await tx.query('ROLLBACK');tx.release();}
  const finish=(payload=report,stopped=proof)=>finishVerification(verifier,id,stopped,payload,keys);
  await assert.rejects(finish(report,{...proof,signature:'0'.repeat(64)}),{code:'42501'});
  await assert.rejects(finish(report,stop(proof.method,{resource_id:randomUUID()})),{code:'HQ409'});
  await assert.rejects(finish(report,stop('libvirt_absent_without_dispatch')),{code:'HQ409'});
  await assert.rejects(finishVerification(candidate,id,proof,report,keys),{code:'42501'});
  await post(path+'complete',{report},400);
  await post(path+'complete',{proof:{...proof,signature:'0'.repeat(64)},report},403);
  const archive=async()=> (await db.query('SELECT document,sha256 FROM harniqo.verification_archives WHERE verification_attempt_id=$1',[id])).rows;
  assert.equal((await archive()).length,0);
  const send=()=>post(path+'complete',{report,proof});
  assert.deepEqual(await Promise.all([send(),send()]),[report.result,report.result]);
  await post(path+'material',{},403);
  await post(':claim',claim,410);
  const files=await archive();
  assert.equal(files.length,1);
  assert.equal(files[0].sha256,sha(Buffer.from(files[0].document)));
  const snapshot=verificationDocument(files[0].document);
  assert.equal(snapshot?.verification.id,id);
  assert.ok(snapshot);
  const metrics=await db.connect();
  try {
    await metrics.query('BEGIN');
    await metrics.query(`SELECT set_config('app.organization_id',$1,true),set_config('app.principal_id',
      (SELECT principal_id::text FROM harniqo.verification_attempts WHERE id=$2),true)`,[org,id]);
    const [fact]=(await metrics.query('SELECT harniqo.report_facts($1,$2) AS items',[project,snapshot.experiment_id])).rows[0].items;
    assert.equal(fact.archive_id,id);
    assert.equal(fact.output_intact,true);
    assert.equal(fact.requires_file,false);
    assert.equal(fact.trial_id,trial);
    assert.equal(typeof fact.grading_ms,'number');
  } finally {await metrics.query('ROLLBACK');metrics.release();}
  assert.equal(snapshot?.score,1);
  assert.equal(snapshot?.program_sha256,material.version_sha256);
  assert.equal(snapshot?.environment_sha256,claims.configuration_sha256);
  assert.equal(snapshot?.stop.method,proof.method);
  await assert.rejects(finish(corrupt),{code:'HQ409'});
  await assert.rejects(verificationMaterial(verifier,id),{code:'42501'});
  await assert.rejects(claimVerification(verifier,req,resource,keys),{code:'HQ410'});
  // A lost completion response must be recoverable after the operator retires the disk.
  await db.query('UPDATE harniqo.verification_slots SET enabled=false WHERE resource_id=$1',[resource]);
  assert.deepEqual(await send(),report.result);
  assert.deepEqual(await archive(),files);
  const stored=await db.query('SELECT result FROM harniqo.score_results WHERE verification_attempt_id=$1',[id]);
  assert.deepEqual(stored.rows,[{result:report.result}]);
  console.log(JSON.stringify({scope:'Independent built-in verification',gradingBudget:true,gradingCorrection:true,archiveReplay:true,archiveError:true,archiveJudge:true,judgeConflictPreserved:true,pairedReviewEvidence:true,judgeErrorSeparated:true,judgeUsageReplay:true,documentEvidence:true,controlledCodeReceipt:true,controlledBrowserReceipt:true,separateRunnerRole:true,mtls:true,brokerProof:'controlled',
    outcomes:['passed','failed','verifier_error'],results:stored.rowCount,guestVM:false}));
}
