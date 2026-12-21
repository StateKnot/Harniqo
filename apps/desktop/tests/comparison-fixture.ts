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
