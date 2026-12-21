import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import type {Pool} from 'pg';
import {contractValidator} from '@harniqo/contracts/validation';
import {manifestHash} from './execution-manifest.ts';

const script=fileURLToPath(new URL('../../runner/evaluation/verifier.py',import.meta.url));
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const ownerValid=contractValidator('ExecutionOwner');
const resultValid=contractValidator('VerificationResult');

// Runs the actual verifier on synthetic bytes only. Production delivery
// requires a dedicated VM. This check does not substantiate isolation.
function grade(data:object,bytes=Buffer.alloc(0)){
  const input=Buffer.concat([Buffer.from(JSON.stringify(data)+'\n'),bytes]);
  const report=JSON.parse(execFileSync(process.env.HARNIQO_TEST_HARBOR_PYTHON!,['-I','-B','-S',script],{
    input,env:{},timeout:5000,maxBuffer:8192,
  }).toString());
  assert.ok(resultValid(report.result));
  return report;
}

export async function verifyGrading(db:Pool,runId:string,attemptId:string){
  const {rows}=await db.query(`SELECT id,trial_id,harniqo.verification_material(id) AS material
    FROM harniqo.verification_attempts WHERE run_id=$1`,[runId]);
  assert.equal(rows.length,1);
  const {id,trial_id:trial,material}=rows[0];
  assert.ok(ownerValid(material.owner));
  assert.deepEqual(material.owner,{kind:'verification_attempt',trial_id:trial,verification_attempt_id:id});
  assert.equal(material.agent_attempt_id,attemptId);
  assert.notEqual(id,attemptId);
  assert.doesNotMatch(JSON.stringify(material),/prompt|object_key|secret_ref|workspace_id/);
  const grants=await db.query(`SELECT rolname FROM pg_roles WHERE rolname IN
    ('harniqo_control','harniqo_runner_api','harniqo_worker','harniqo_model_gateway')
    AND (has_table_privilege(rolname,'harniqo.verification_attempts','SELECT,INSERT,UPDATE')
      OR has_table_privilege(rolname,'harniqo.score_results','SELECT,INSERT,UPDATE')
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
  assert.equal(grade(different).reason,'text_mismatch');
  assert.equal(grade(different).result.outcome,'failed');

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
    await tx.query('SELECT harniqo.record_verification($1,$2)',[id,corrupt]);
    const error=(await tx.query('SELECT result FROM harniqo.score_results WHERE verification_attempt_id=$1',[id])).rows[0].result;
    assert.deepEqual(error,corrupt.result);
    assert.equal((await tx.query('SELECT state FROM harniqo.runs WHERE id=$1',[runId])).rows[0].state,'succeeded');
  } finally {await tx.query('ROLLBACK');tx.release();}
  assert.deepEqual(await Promise.all([save(report),save(report)]),[report.result,report.result]);
  await assert.rejects(save(corrupt),{code:'HQ409'});
  const stored=await db.query('SELECT result FROM harniqo.score_results WHERE verification_attempt_id=$1',[id]);
  assert.deepEqual(stored.rows,[{result:report.result}]);
  console.log(JSON.stringify({scope:'Independent built-in verification',verifiers:2,ownerIsolated:true,
    outcomes:['passed','failed','verifier_error'],results:stored.rowCount,guestVM:false}));
}
