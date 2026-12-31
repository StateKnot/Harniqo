import type {ComparisonCandidate,ExperimentCandidate,ExperimentTask} from './runtime.ts';

function needsOutput(verifier?:ExperimentTask['verifier']) {
  return verifier==='artifact_sha256'||verifier==='file'||verifier==='code';
}

// An approval capability may be required without an explicit task flag.
// This is an admission requirement, not a pending decision.
export function approvalRequirement(c:ComparisonCandidate|null,requested:boolean,verifier?:ExperimentTask['verifier']) {
  if(needsOutput(verifier) && c?.tool_policy?.write_output==='approval') return 'output';
  if(requested) return 'requested';
  if(c?.required_capabilities.includes('tool_approval')) return 'deployment';
}

// Input access and output delivery are independent. A verifier that consumes
// an artifact needs a writer even for a prompt with no input files.
export function executionRequirements(c:ComparisonCandidate,hasInputs:boolean,requireApproval:boolean,
  verifier?:ExperimentTask['verifier']) {
  const writes=needsOutput(verifier);
  const requirements=new Set(c.required_capabilities);
  const issues=new Set<'files'|'approval'|'capability'>();
  requirements.add('new_session');
  if(hasInputs || writes) requirements.add('files');
  if(approvalRequirement(c,requireApproval,verifier)) requirements.add('tool_approval');
  if((hasInputs && c.tool_policy?.read_inputs===false) || (writes && c.tool_policy?.write_output==='disabled'))
    issues.add('files');
  if(requirements.has('tool_approval') && !c.approval_enabled) issues.add('approval');
  if(c.stage==='incompatible') issues.add('capability');
  for(const cap of requirements) {
    const supported=cap==='strong_stop'
      ? c.capabilities.includes('reliable_stop') && ['process_tree','workspace_vm'].includes(c.stop_guarantee)
      : c.capabilities.includes(cap);
    if(!supported || c.disabled_by_policy.includes(cap))
      issues.add(cap==='files'?'files':cap==='tool_approval'?'approval':'capability');
  }
  return {requirements,issues};
}

export function trialCapabilityIssues(task:ExperimentTask,candidate:ExperimentCandidate,requireApproval:boolean) {
  if(!candidate.pin) return [];
  const check=executionRequirements(candidate.pin,!!task.files,task.require_approval||requireApproval,task.verifier);
  // Keep the same order as existing frozen manifests for fixed reruns.
  if(check.requirements.has('files') && !candidate.accepts_files) {
    check.issues.delete('files');
    return ['files' as const,...check.issues];
  }
  return [...check.issues];
}
