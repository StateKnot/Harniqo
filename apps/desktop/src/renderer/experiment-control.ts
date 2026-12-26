import type {DesktopInterface,ExperimentAction} from '../shared/interface';

type Request=Extract<ExperimentAction,{action:'control'|'progress'}>;

// A command may have committed before the transport or IPC response failed.
// Reconcile once by reading the same experiment. Never resend the command.
export async function experimentProgress(send:DesktopInterface['experiment'],request:Request) {
  if(request.action==='progress') return {result:await send(request),checked:false};
  const {id,projectId,command}=request;
  try {
    const result=await send(request);
    if(result.ok ? 'progress' in result && result.progress.revision>command.revision
      : !['business_unavailable','invalid_workbench_response','experiment_changed'].includes(result.error))
      return {result,checked:false};
  } catch {
    // A missing IPC reply is also ambiguous.
  }
  return {result:await send({action:'progress',id,projectId}),checked:true};
}
