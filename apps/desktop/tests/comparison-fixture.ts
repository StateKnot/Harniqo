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

export function comparisonPreset(plan:ComparisonPlan,id:string,presetId:string):import('@harniqo/client/runtime').ComparisonPreset {
  const c=plan.candidates[1]!;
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
