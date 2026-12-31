import type { ComparisonDraft,ComparisonPlan } from '@harniqo/client/runtime';

export function comparisonPlan(draft:ComparisonDraft,org:string,project:string,revision:string,ids:string[]):ComparisonPlan {
  const sha='a'.repeat(64);
  return {
    draft,organization_id:org,project_id:project,platform_epoch:revision,snapshot_sha256:sha,
    input_sha256:sha,initial_memory:'empty',files:[],differences:['model','integration_mode'],
    blockers:draft.mode==='harness'?['conditions','delegation']:[],
    budget:{budget_policy_id:revision,run_limit:8,concurrent_limit:2,planned_runs:2,spend:null},
    candidates:draft.session_ids.map((session_id,i)=>({
      session_id,deployment_id:ids[i]!,name:i?'Service B':'Service A',harness:i?'octop':'hermes',
      harness_version:'1.0',adapter_version:'1.0',image_digest:'sha256:'+sha,integration_mode:i?'delegated_composition':'managed_native',
      profile:'dedicated',stage:'preview',stop_guarantee:'none',harness_release_id:revision,adapter_release_id:revision,
      deployment_revision_id:revision,configuration_revision_id:revision,configuration_sha256:sha,
      execution_target_id:revision,release_id:revision,model:i?'model-b':'model-a',endpoint_ref:revision,
      limits:{vcpus:1,memory_mib:1024,disk_mib:8192,wall_time_seconds:60,max_output_bytes:2000},
      tool_policy:null,memory_policy:'disabled',skills:[],mcp:null,environment_sha256:sha,parameters_sha256:sha,
      network_sha256:sha,rate_version:null,required_capabilities:[],disabled_by_policy:[],capabilities:['new_session'],approval_enabled:false,
    })),
  };
}
export function comparisonRun(plan:ComparisonPlan,id:string,run:string,session:string,i=0):import('@harniqo/client/runtime').ComparisonRun {
  const c=plan.candidates[i]!;
  const at='2026-12-21T00:00:00.000Z';
  return {
    comparison_id:id,snapshot_sha256:plan.snapshot_sha256,root_id:c.session_id,session_id:session,
    run_id:run,workspace_id:session,deployment_revision_id:c.deployment_revision_id,
    configuration_revision_id:c.configuration_revision_id,input_snapshot_id:plan.draft.input_snapshot_id??session,
    input_sha256:plan.input_sha256,input_matches:true,is_owner:false,state:i?'failed':'succeeded',
    revision:5,accepted_at:at,started_at:at,ended_at:at,attempt_id:session,served_model:c.model,
    output_text:i?'partial result':'answer from A',preview:null,error:i?'model_unavailable':null,
    events:[{seq:4,at,type:'tool.completed',call_id:'sample',elapsed_ms:12,outcome:'succeeded'},
      {seq:3,at,type:'tool.started',name:'read_file',call_id:'sample'}],next_before:3,pruned_through:0,
    artifacts:[{id:run,filename:'report.txt',size_bytes:12,attempt_id:session,sha256:plan.input_sha256}],more_artifacts:false,
  };
}
export function comparisonAnalysis(plan:ComparisonPlan,id:string,run:string,peer:string|null):import('@harniqo/client/runtime').ComparisonAnalysis {
  return {
    comparison_id:id,snapshot_sha256:plan.snapshot_sha256,can_review:true,
    measured_at:'2026-12-21T00:00:00.000Z',next_cursor:null,items:[],
    metrics:plan.candidates.map((c,i)=>({
      root_id:c.session_id,run_id:i?peer:run,attempt_id:null,wait_ms:120,startup_ms:i?null:600,execution_ms:i?null:2345,
      active_phase:null,tool_starts:i?null:3,tool_completions:i?null:2,tool_failures:i?null:1,events_pruned:false,
      decisions:i?null:2,answers:i?null:1,input_tokens:i?null:30,output_tokens:i?null:40,environment_ms:i?null:3000,
      model_cost:i?{precision:'unknown'}:{precision:'estimated',amount:'0.00123',currency:'CNY',price_version:id},
      environment_cost:i&&peer?{precision:'actual',amount:'0.5',currency:'CNY',settlement_id:id}:{precision:'unknown'},
      billing:i&&peer?'settled':null,
    })),
  };
}

export function comparisonPreset(plan:ComparisonPlan,id:string,presetId:string,index=1):import('@harniqo/client/runtime').ComparisonPreset {
  const c=plan.candidates[index]!;
  return {id:presetId,version:1,created_at:'2026-12-21T00:00:00.000Z',author_id:plan.organization_id,
    source:{comparison_id:id,snapshot_sha256:plan.snapshot_sha256,root_id:c.session_id,name:'My preset',previous_id:null},
    deployment_id:c.deployment_id,deployment_revision_id:c.deployment_revision_id,
    configuration_sha256:c.configuration_sha256,release_id:c.release_id};
}
export function experimentFixture(org:string,project:string,revision:string,id:string,roots:string[],deployments:string[]):
  import('@harniqo/client/runtime').Experiment {
  const h='a'.repeat(64);
  const base=comparisonPlan({mode:'configuration',prompt:'test',session_ids:roots,input_snapshot_id:null,
    concurrency:1,require_approval:false},org,project,revision,deployments);
  const at='2026-12-21T00:00:00.000Z';
  const tasks=Array.from({length:20},(_,i)=>({position:i+1,id:'task-'+(i+1),input_sha256:h,verifier_sha256:h,
    verifier:'exact_text' as const,version_id:null,version_sha256:null,files:0,require_approval:false}));
  const candidates=base.candidates.map((pin,i)=>({session_id:pin.session_id,deployment_id:pin.deployment_id,
    accepts_files:false,pin:i===2?null:pin,issues:i===2?['configuration' as const]:[],estimate:null}));
  const trials=tasks.flatMap(t=>candidates.flatMap((c,i)=>[1,2,3].map(repetition=>({
    ordinal:((t.position-1)*candidates.length+i)*3+repetition,task:t.position,candidate:i+1,repetition,issues:c.issues}))));
  return {created_at:at,author_id:org,manifest:{
    format:'harniqo.experiment.v1',draft:{experiment_id:id,dataset_id:revision,session_ids:roots,repetitions:3,
      concurrency:1,purpose:'exploratory',require_approval:false,max_runs:trials.length,max_spend:null,estimate:null},
    dataset:{organization_id:org,project_id:project,id:revision,name:'Harniqo Starter 20',license:'MIT',confidential:false,
      created_at:at,author_id:org,version:1,previous_id:null,task_count:tasks.length,sha256:h},
    platform_epoch:revision,initial_memory:'empty',tasks,candidates,trials,eligible:trials.filter(t=>!t.issues.length).length,
    budget:{budget_policy_id:revision,project_remaining:500,organization_remaining:1000,concurrent_limit:4,spend:null},
    blockers:[],sha256:h,
  }};
}
export function executionFixture(m:import('@harniqo/client/runtime').ExperimentManifest,
  state:import('@harniqo/client/runtime').ExperimentProgress['state'],revision:number):import('@harniqo/client/runtime').ExperimentProgress {
  return {experiment_id:m.draft.experiment_id,sha256:m.sha256,can_control:true,revision,state,
    items:m.trials.map(t=>({ordinal:t.ordinal,state:t.issues.length?'incompatible':state==='cancelled'?'cancelled':'pending',
      issue:t.issues[0]??null,session_id:null,run_id:null,attempt_id:null}))};
}

export function usageFixture(m:import('@harniqo/client/runtime').ExperimentManifest,after:number):
  import('@harniqo/client/runtime').ExperimentUsage {
  const first=m.dataset.id,second=m.candidates[0]!.session_id;
  const attempt={attempt_id:first,retry:false,input_tokens:null,output_tokens:null,total_tokens:null,environment_ms:450,
    model:'0',environment:'0.02',estimate:null};
  return {experiment_id:m.draft.experiment_id,sha256:m.sha256,as_of:'2026-12-21T00:00:00.000Z',
    planned:m.trials.length,admitted:1,currency:'USD',
    grading:{reserved:0,awaiting_bill:0,released:0,unpriced:0,settled:1,corrected:1,
      held:null,amount:'0.03',model:'0',environment:'0.03',combined_amount:'0.17',combined_held:null,
      items:after?[]:[{ordinal:1,judge:false,verification_id:'00000000-0000-4000-8000-000000000032',billing:'settled',
        settlement_id:m.candidates[2]!.session_id,held:null,amount:'0.03',previous_amount:'0.08',
        model:'0',environment:'0.03',input_tokens:null,output_tokens:null}]},
    billing:{reserved:0,awaiting_bill:0,released:0,settled:1,corrected:1,unpriced:0,held:null,pending_hold:null,amount:'0.14',
      model:'0',environment:'0.14',over_limit:null},
    usage:{attempts:2,retries:1,input_tokens:null,output_tokens:null,total_tokens:null,environment_ms:'901',
      inputs_known:0,outputs_known:0,tokens_known:0,duration_known:2},estimates:[],
    items:m.trials.slice(after,after+30).map(({ordinal})=>ordinal===1?{
      ordinal,run_id:m.draft.experiment_id,billing:'settled',held:null,amount:'0.14',previous_amount:'0.75',
      settlement_id:m.platform_epoch,attempts:[attempt,{...attempt,attempt_id:second,retry:true,environment_ms:451,environment:'0.12'}]
    }:{ordinal,run_id:null,billing:'no_run',held:null,amount:null,previous_amount:null,settlement_id:null,attempts:[]})};
}
export function archiveFixture(m:import('@harniqo/client/runtime').ExperimentManifest,
  item:import('@harniqo/client/runtime').ExperimentProgress['items'][number],secondary=false):
  import('@harniqo/client/runtime').VerificationEvidence {
  const {task,candidate,repetition}=m.trials[item.ordinal-1]!;
  const definition=m.tasks[task-1]!;
  const pin=secondary?definition.judge!:definition;
  const stamp='2026-12-21T00:00:00.000Z';
  const verification=secondary?item.judge!:item.verification!;
  return {format:'harniqo.verification.v1',organization_id:m.dataset.organization_id,project_id:m.dataset.project_id,
    experiment_id:m.draft.experiment_id,manifest_sha256:m.sha256,ordinal:item.ordinal,task,candidate,repetition,
    trial_id:'9cc2b026-d6a4-4816-8671-ee9a9e90001f',run_id:item.run_id!,agent_attempt_id:item.attempt_id!,
    input_sha256:definition.input_sha256,output_sha256:'d'.repeat(64),artifact_sha256:null,
    verifier:secondary?'judge':'exact_text',verifier_revision_id:pin.version_id!,program_sha256:pin.version_sha256!,
    rule_sha256:pin.verifier_sha256,environment_sha256:'e'.repeat(64),verification,score:verification.state==='passed'?1:0,
    requested_at:stamp,issued_at:stamp,recorded_at:stamp,finished_at:stamp,
    stop:{method:'libvirt_destroy_then_absent',confirmed_at:stamp,proof_sha256:'c'.repeat(64)},
    ...(secondary?{judge:{profile_id:definition.judge!.profile_id,criteria:2,model:definition.judge!.model,
      usage:{prompt_tokens:43,completion_tokens:7}}}:{})};
}
export function reportFixture(m:import('@harniqo/client/runtime').ExperimentManifest):
  import('@harniqo/client/runtime').ExperimentReport {
  const progress=executionFixture(m,'cancelled',3);
  const usage=usageFixture(m,0);
  const [a,b]=usage.items[0]!.attempts;
  const retry={first_attempt_id:a!.attempt_id,attempt_id:b!.attempt_id,reason:'not_dispatched' as const,first_environment_ms:450};
  progress.items[0]={...progress.items[0]!,state:'succeeded',session_id:m.candidates[1]!.session_id,
    run_id:m.draft.experiment_id,attempt_id:b!.attempt_id,retry,
    verification:{id:usage.grading.items[0]!.verification_id!,state:'passed',reason:'matched'}};
  const items=m.trials.map(({ordinal,task,candidate,repetition,issues}):import('@harniqo/client/runtime').ReportTrial=>{
    const ok=ordinal===1;
    const final=ok?'passed':issues.length?'incompatible':'cancelled';
    return {ordinal,task,candidate,repetition,first_attempt_id:ok?a!.attempt_id:null,pruned:false,answers:0,decisions:0,
      trial_id:'c0000000-0000-4000-8000-'+String(ordinal).padStart(12,'0'),wait_ms:issues.length?null:13,
      startup_ms:ok?500:null,execution_ms:ok?401:null,human_ms:ok?0:null,grading_ms:ok?68:null,
      artifact_id:null,delivery:ok?'verified':'not_passed',archived:ok,first:ok?'infrastructure_error':final,final};
  });
  const first={planned:180,valid:0,passed:0,delivered:0,repeated:0,mixed:0};
  const final={...first,valid:1,passed:1,delivered:1};
  return {format:'harniqo.report.v1',items,usage,progress,summary:{first,final,retries:1,assisted:0,reviewed:0,conflicts:0,
    candidates:[1,2,3].map(candidate=>({candidate,first:{...first,planned:60},final:{...(candidate===1?final:first),planned:60}}))}};
}
