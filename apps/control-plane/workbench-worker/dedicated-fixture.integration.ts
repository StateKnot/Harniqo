import {isPluginHarness,type PluginId} from '../../../packages/client/harness-id.ts';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { registerFixture } from '../workbench-store/runtime-catalog.integration.ts';

export type DedicatedEnvironment={
  desktopRerunExperiment?:(project:string,id:string,blocked:boolean)=>Promise<void>;
  desktopDataset?:(project:string,v1:string,v2:string,judged:string,reader:boolean)=>Promise<void>;
  desktopPauseExperiment?:(project:string,id:string,runId:string)=>Promise<void>;
  desktopExperiment?:(project:string,id:string,runId:string,attemptId:string,receipt:unknown,reader?:boolean)=>Promise<void>;
  desktopComparisonRerun?:(id:string,expectedId:string|null)=>Promise<void>;
  desktopComparison?:(project:string,id:string)=>Promise<void>;
  organizationId:string;principalId:string;epoch:string;ownerUrl:URL;temp:string;certPath:string;keyPath:string;
  workerDatabase:string;bearer:string;other:string;http:(path:string,token?:string,body?:unknown,key?:string)=>Promise<Response>;
};

export async function verifyRefusedContinuation({http,bearer}:DedicatedEnvironment,path:string,follow:Response,active:()=>boolean) {
  assert.equal(follow.status,202);
  const refused=await follow.json() as {run_id:string};
  const deadline=Date.now()+9000;
  for (;;) {
    const result=await (await http(path+'/runs/'+refused.run_id+'?include_output=true',bearer)).json() as {run:{state:string}};
    if (result.run.state==='failed') {
      assert.partialDeepStrictEqual(result,{continuation_refusal:'native_session_unavailable',
        recovery:{category:'continuation',can_rerun:false},run:{active_attempt_id:null,native_session:null},output:{text:''}});
      break;
    }
    assert.ok(!active() && Date.now()<deadline,'stale native context did not fail closed');
    await delay(50);
  }
}

export function targetFixture({organizationId,principalId,epoch}:DedicatedEnvironment) {
  const projectId=randomUUID(),sid=randomUUID(),deployment=randomUUID();
  const b={organizationId,projectId,principalId,workspaceId:randomUUID(),executionTargetId:randomUUID(),
    deploymentRevisionId:randomUUID(),configurationRevisionId:randomUUID(),budgetPolicyId:randomUUID(),runtimeInstanceId:randomUUID(),
    harnessReleaseId:randomUUID(),platformEpoch:epoch,instanceGeneration:1,inputSnapshotId:randomUUID()};
  return {b,projectId,sid,deployment};
}

export type HandoffSource={target:ReturnType<typeof targetFixture>;runId:string;inputId:string;input:Buffer;snapshotId:string};

export async function publishTarget(owner:Kysely<unknown>,env:DedicatedEnvironment,target:ReturnType<typeof targetFixture>,
  options:{harness:PluginId;external:true;approval?:false;sharedProject:true;stage?:boolean}|{harness:'openclaw';approval:boolean;sharedProject?:boolean}|{harness:'opencode'|'octop';session:string;approval?:boolean;sharedProject?:boolean;external?:boolean}) {
  const {organizationId,principalId,epoch}=env;
  const {b,projectId,sid,deployment}=target;
  const {harness}=options;
  const approval=options.approval===true;
  const turns=harness==='openclaw'?3:harness==='opencode'?(approval?5:6):4;
  const opencodeSessionId=options.harness==='opencode'?options.session:null;
  await owner.transaction().execute(async tx=>{
    const shared='sharedProject' in options && options.sharedProject;
    if (!shared) await sql`INSERT INTO harniqo.project_memberships (organization_id,project_id,principal_id,can_read,can_submit,can_approve)
      VALUES(${organizationId},${projectId},${principalId},true,true,${approval})`.execute(tx);
    await sql`INSERT INTO harniqo.run_targets(organization_id,project_id,principal_id,session_id,workspace_id,deployment_id,
      deployment_name,deployment_revision_id,configuration_revision_id,input_snapshot_id,budget_policy_id,execution_target_id,harness,output_approval,opencode_session_id,octop_thread_id)
      VALUES(${organizationId},${projectId},${principalId},${sid},${b.workspaceId},${deployment},'独立网关',${b.deploymentRevisionId},
        ${b.configurationRevisionId},${b.inputSnapshotId},${b.budgetPolicyId},${b.executionTargetId},${harness},${approval},${opencodeSessionId},${options.harness==='octop'?options.session:null})`.execute(tx);
    await sql`INSERT INTO harniqo.hermes_execution_bindings(organization_id,project_id,principal_id,execution_target_id,
      deployment_revision_id,workspace_id,runtime_instance_id,harness_release_id,platform_epoch,instance_generation,enabled)
      VALUES(${organizationId},${projectId},${principalId},${b.executionTargetId},${b.deploymentRevisionId},${b.workspaceId},
        ${b.runtimeInstanceId},${b.harnessReleaseId},${epoch},1,true)`.execute(tx);
    await sql`UPDATE harniqo.workbench_organization_budgets SET run_limit=run_limit+${turns}, concurrent_limit=concurrent_limit+1
      WHERE organization_id=${organizationId}`.execute(tx);
    if (shared) await sql`UPDATE harniqo.workbench_project_budgets SET run_limit=run_limit+${turns}
      WHERE organization_id=${organizationId} AND project_id=${projectId} AND budget_policy_id=${b.budgetPolicyId}`.execute(tx);
    else await sql`INSERT INTO harniqo.workbench_project_budgets(organization_id,project_id,budget_policy_id,run_limit,concurrent_limit)
      VALUES(${organizationId},${projectId},${b.budgetPolicyId},${turns},1)`.execute(tx);
  });
  await registerFixture(env.ownerUrl,{harness_release_id:b.harnessReleaseId,adapter_release_id:randomUUID(),
    image_digest:isPluginHarness(harness)?'sha256:'+'a'.repeat(64):harness==='octop'?'sha256:8dbb51439f4ff7597352035e30e7d0099e3ba6e143fd538c9a2f4a4cd0f932c7':harness==='opencode'?'sha256:ef392b1148602b61ad4ea1e9dcca9b05337adc3c7ef9fc97434d632c69b8373c':'sha256:eba17fa04b4ac5616496c2ce374a95afb6db6ff52d8bf73bf87dc8c7b8656cad'},'external' in options && options.external?'external':'dedicated',
    [organizationId,projectId,sid,b.deploymentRevisionId],harness,'stage' in options && options.stage);
  const caps=await (await env.http('/v1/organizations/'+organizationId+'/projects/'+projectId+'/sessions/'+sid+'/capabilities',env.bearer)).json() as {
    release:{features:{tool_approval:{status:string}}};disabled_by_policy?:string[];required_capabilities:string[];missing:string[]};
  if (isPluginHarness(harness)) {
    assert.notEqual(caps.release.features.tool_approval.status,'supported');
    assert.deepEqual(caps.required_capabilities,['new_session']);
    assert.deepEqual(caps.missing,[]);
    return;
  }
  assert.equal(caps.release.features.tool_approval.status,'supported');
  assert.equal(caps.disabled_by_policy?.includes('tool_approval')??false,!approval,'show the deployment approval policy before submit');
  assert.equal(caps.required_capabilities.includes('tool_approval'),approval);
  // Octop output approvals require file transport, advertised only after the Worker connects.
  const needsFiles=harness==='octop' && approval;
  assert.equal(caps.required_capabilities.includes('files'),needsFiles);
  assert.deepEqual(caps.missing,needsFiles?['files']:[]);
  if (needsFiles) {
    const denied=await env.http('/v1/organizations/'+organizationId+'/projects/'+projectId+'/sessions/'+sid+'/runs',
      env.bearer,{prompt:'before file transport',deployment_revision_id:b.deploymentRevisionId,
        configuration_revision_id:b.configurationRevisionId,input_snapshot_id:b.inputSnapshotId,
        budget_policy_id:b.budgetPolicyId,required_capabilities:[]},randomUUID());
    assert.equal(denied.status,422);
    assert.partialDeepStrictEqual(await denied.json(),{code:'CAPABILITY_UNSUPPORTED'});
  }
  console.info(JSON.stringify({scope:'M4-01 approval policy',harness,approval,beforeWorker:caps.missing,external:'external' in options && !!options.external}));
}

export async function respondToOutput(env:DedicatedEnvironment,path:string,run_id:string,n:number,deadline:number,decisions:unknown[]) {
  const {http,bearer}=env;
  type Pending={id:string;run_id:string;attempt_id:string;parameters_sha256:string;binding:unknown;action_summary:string};
  let item:Pending|undefined;
  while (!item && Date.now()<deadline) {
    const inbox=await (await http('/v1/workbench/approvals',bearer)).json() as {items:{request:Pending}[]};
    item=inbox.items.find(i=>i.request.run_id===run_id)?.request;
    if (!item) await delay(80);
  }
  assert.ok(item,'native output approval did not reach inbox');
  assert.match(item.action_summary,/result\.txt/u);
  const url=path+'/approvals/'+item.id+'/responses';
  const answer={attempt_id:item.attempt_id,binding:item.binding,parameters_sha256:item.parameters_sha256,
    expected_request_revision:1,decision:n===1?'deny':'allow'};
  assert.equal((await http(url,env.other,answer,randomUUID())).status,403);
  assert.equal((await http(url,bearer,{...answer,parameters_sha256:'0'.repeat(64)},randomUUID())).status,410);
  assert.equal(decisions.length,n-1);
  const requestKey=randomUUID();
  assert.equal((await http(url,bearer,answer,requestKey)).status,202);
  assert.equal((await http(url,bearer,answer,requestKey)).status,202);
  while (decisions.length<n && Date.now()<deadline) await delay(80);
  assert.equal(decisions.length,n);
}

export async function uploadInput({http,bearer}:DedicatedEnvironment,path:string,input:Buffer) {
  const proof={size_bytes:input.length,sha256:createHash('sha256').update(input).digest('hex')};
  const upload=await http(path+'/uploads',bearer,{...proof,filename:'source.txt',media_type:'text/plain',purpose:'input'},randomUUID());
  assert.equal(upload.status,201);
  const ticket=await upload.json() as {upload_path:string;upload_id:string};
  const transfer=new URL(ticket.upload_path,upload.url);
  assert.equal(transfer.origin,new URL(upload.url).origin);
  assert.equal((await fetch(transfer,{method:'PUT',redirect:'error',headers:{authorization:'Bearer '+bearer,
    'content-type':'application/octet-stream'},body:new Uint8Array(input)})).status,204);
  const complete=await http(path+'/uploads/'+ticket.upload_id+'/complete',bearer,proof);
  assert.equal(complete.status,200);
  const inputId=(await complete.json() as {file:{file_object_id:string}}).file.file_object_id;
  const snapshot=await http(path+'/input-snapshots',bearer,{upload_ids:[inputId]},randomUUID());
  assert.equal(snapshot.status,201);
  const snapshotId=(await snapshot.json() as {id:string}).id;
  return {inputId,snapshotId};
}
