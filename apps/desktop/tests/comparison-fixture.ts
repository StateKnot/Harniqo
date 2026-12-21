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
