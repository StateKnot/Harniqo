import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmod, mkdtemp, realpath, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openState } from './state.mjs';
import { ensureIdentity } from './identity.mjs';
import { stepHermes } from './hermes.mjs';
import { loadRunnerAuthority } from '../../control-plane/runner-registration/authority.ts';

async function directory(t) {
  const path = await realpath(await mkdtemp(join(tmpdir(),'harniqo-supervisor-')));
  t.after(()=>rm(path,{recursive:true,force:true}));
  return path;
}

test('durable CSR and key survive lost enrollment and rotation receipts; second process cannot claim the same state',async t=>{
  const dir=await directory(t);
  const path=join(dir,'ticket');
  const openssl=process.env.HARNIQO_OPENSSL || '/usr/bin/openssl';
  const cert=join(dir,'ca.pem'), key=join(dir,'ca.key');
  execFileSync(openssl,['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes','-days','4',
    '-subj','/CN=supervisor-dev-ca','-addext','basicConstraints=critical,CA:TRUE','-keyout',key,'-out',cert],{stdio:'ignore'});
  await chmod(key,0o600);
  const authority=await loadRunnerAuthority(openssl,cert,key);
  const token=randomBytes(32).toString('base64url');
  await writeFile(path,token,{mode:0o600});
  const runner=randomUUID();
  const issued=new Map();
  const sign=async(route,body,options)=>{
    assert.equal(body.request_id.length,36);
    assert.match(body.csr_pem,/BEGIN CERTIFICATE REQUEST/);
    assert.deepEqual(Object.keys(body).sort(),['csr_pem','request_id']);
    if (route.endsWith('/enrollments')) assert.equal(options.token,token);
    else { assert.equal(options.identity.runner_id,runner); assert.equal(options.token,undefined); }
    const prior=issued.get(body.request_id);
    if (prior) {
      assert.equal(prior.csr,body.csr_pem);
      return prior.reply;
    }
    const signed=await authority.issue(runner,body.csr_pem);
    issued.set(body.request_id,{csr:body.csr_pem,reply:{runner_id:runner,certificate_pem:signed.certificatePem,expires_at:signed.expiresAt.toISOString()}});
    throw Error('dropped_response');
  };
  let state=await openState(dir,'deployment');
  try {
    await assert.rejects(openState(dir,'deployment'),/locked|busy/i);
    await assert.rejects(ensureIdentity(state,sign,path),/dropped_response/);
    state.close();
    state=await openState(dir,'deployment');
    const initial=await ensureIdentity(state,sign,path);
    await unlink(path);
    const nearExpiry=()=>Date.parse(initial.expires_at)-3*3600000;
    await assert.rejects(ensureIdentity(state,sign,path,undefined,nearExpiry),/dropped_response/);
    state.close();
    state=await openState(dir,'deployment');
    const rotated=await ensureIdentity(state,sign,path,undefined,nearExpiry);
    assert.equal(rotated.runner_id,initial.runner_id);
    assert.notEqual(rotated.key,initial.key);
    assert.equal(issued.size,2);
  } finally { state.close(); }
  await assert.rejects(openState(dir,'other-deployment'),/scope_changed/);
});

test('recover lost native start receipt without a duplicate start and publish only a stopped writer',async t=>{
  const dir=await directory(t);
  let db=await openState(dir,'test');
  const binding={};
  for (const k of ['organizationId','projectId','principalId','workspaceId','executionTargetId','deploymentRevisionId',
    'configurationRevisionId','budgetPolicyId','runtimeInstanceId','harnessReleaseId','platformEpoch']) binding[k]=randomUUID();
  binding.instanceGeneration=1;
  const config={...binding};
  const session=randomUUID();
  const i={...binding,commandId:randomUUID(),runId:randomUUID(),attemptId:randomUUID(),inputSnapshotId:randomUUID(),
    nativeSessionId:'harniqo_'+session,configurationSha256:'b'.repeat(64),leaseGeneration:1};
  const a={id:randomUUID(),owner:{kind:'agent_attempt',run_id:i.runId,attempt_id:i.attemptId},scope:{organization_id:i.organizationId,
    project_id:i.projectId},runtime_instance_id:i.runtimeInstanceId,workspace_id:i.workspaceId,resource_identity:randomUUID(),
    configuration_revision_id:i.configurationRevisionId,configuration_sha256:i.configurationSha256,
    deployment_revision_id:i.deploymentRevisionId,input_snapshot_id:i.inputSnapshotId,binding:{platform_epoch:i.platformEpoch,
      lease_generation:i.leaseGeneration},limits:{max_output_bytes:65536}};
  let starts=0,acks=0,proven=false;
  const native='run_'+randomBytes(16).toString('hex');
  const exec={assertLive:async()=>true,hermes:{attach:async id=>({nativeSessionId:id}),start:async()=>{starts++;throw Error('lost_native_receipt');},
    inspect:async()=>({status:'completed'}),readReply:async()=>'verified reply'},confirmTerminal:async()=>proven ? {nativeRunId:native,writerExited:true} : null};
  const connector=Object.assign(async()=>exec,{ready:async()=>({binding,ready:true,configurationSha256:i.configurationSha256}),lookupStart:async()=>({nativeRunId:native})});
  const input=async()=>({assignment:i,prompt:'task',input_snapshot_id:i.inputSnapshotId,native_resume:false,session_id:session});
  const step=()=>stepHermes({config,a,local:db.assignments()[0].local,connector,signal:new AbortController().signal,input,
    started:async()=>{acks++; return {run_id:i.runId,native_run_id:native};},save:l=>db.update(a,l)});
  try {
    db.accept(a);
    await assert.rejects(step(),/lost_native_receipt/);
    db.close();
    db=await openState(dir,'test');
    await assert.rejects(step(),/unconfirmed_writer/);
    assert.equal(db.assignments()[0].local.result,undefined);
    proven=true;
    await step();
    const {result}=db.assignments()[0].local;
    assert.equal(result.native_run_id,native);
    assert.equal(result.stop_proof.attempt_id,i.attemptId);
    assert.equal(result.output_text,'verified reply');
    assert.equal(starts,1);
    assert.equal(acks,1);
    for (const badText of ['x'.repeat(262145),'a\0b','\ud800']) {
      exec.hermes.readReply=async()=>badText;
      a.limits.max_output_bytes=524288;
      await step();
      const failed=db.assignments()[0].local.result;
      assert.equal(failed.state,'failed');
      assert.equal(failed.output_text,'native_reply_unrepresentable');
      assert.equal(failed.stop_proof.writer_exited,true);
    }
    a.limits.max_output_bytes=1;
    await step();
    assert.equal(db.assignments()[0].local.result.output_text,'!');
  } finally {db.close();}
});
