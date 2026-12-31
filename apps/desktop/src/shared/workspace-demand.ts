import type {ComparisonPlan,ExperimentManifest,ExperimentTask,WorkspaceAvailability} from '@harniqo/client/runtime';

// Each eligible initial execution consumes a fresh workspace. Concurrency
// limits how many can start together, not how many can reuse a workspace.
export function workspaceDemand(plan:ComparisonPlan|ExperimentManifest) {
  if('snapshot_sha256' in plan) return plan.candidates.map(pin=>({
    pin,total:1,files:Number(plan.files.length>0 || pin.required_capabilities.includes('files')),
  }));
  const counts=plan.candidates.map(()=>({total:0,files:0}));
  for(const trial of plan.trials) {
    if(trial.issues.length) continue;
    const index=trial.candidate-1;
    const item=counts[index]!;
    const task=plan.tasks[trial.task-1]!;
    item.total++;
    if(task.files>0 || ['artifact_sha256','file','code'].includes(task.verifier) ||
      plan.candidates[index]!.pin?.required_capabilities.includes('files')) item.files++;
  }
  return plan.candidates.flatMap(({pin},i)=>pin && counts[i]!.total?[{pin,...counts[i]!}]:[]);
}

export function workspaceShortfall(need:{total:number;files:number},
  item:Extract<WorkspaceAvailability['items'][number],{mode:'dedicated'}>) {
  // File-capable instances are a subset of all ready instances.
  const files=Math.max(0,need.files-item.files_ready);
  return {minimum:Math.max(files,need.total-item.ready),files};
}

// One slot per successful eligible trial and verifier. Built-in text and
// digest checks can share the same revision. A primary Judge only runs once.
export function gradingDemand(plan:ExperimentManifest) {
  type Kind=ExperimentTask['verifier'];
  const counts=new Map<string,{version:string;kinds:Set<Kind>;total:number}>();
  const add=(version:string,kind:Kind)=>{
    const row=counts.get(version)??{version,kinds:new Set<Kind>(),total:0};
    row.total++;
    row.kinds.add(kind);
    counts.set(version,row);
  };
  for(const trial of plan.trials) {
    if(trial.issues.length) continue;
    const task=plan.tasks[trial.task-1]!;
    if(!task.version_id) return;
    add(task.version_id,task.verifier);
    if(task.verifier!=='judge' && task.judge) add(task.judge.version_id,'judge');
  }
  return Array.from(counts.values());
}
