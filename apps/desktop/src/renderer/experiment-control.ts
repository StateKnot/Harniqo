import type {DesktopInterface,ExperimentAction} from '../shared/interface';

type Request=Extract<ExperimentAction,{action:'control'|'progress'}>;

// A command may have committed before the transport or IPC response failed.
// Reconcile once by reading the same experiment. Never resend the command.
export async function experimentProgress(send:DesktopInterface['experiment'],request:Request) {
  const {id,projectId}=request;
  const checked=request.action==='control';
  if(checked) {
    try {
      const result=await send(request);
      if(result.ok ? 'progress' in result && result.progress.revision>request.command.revision
        : !['business_unavailable','invalid_workbench_response','experiment_changed'].includes(result.error))
        return {result,checked:false};
    } catch {
      // A missing IPC reply is also ambiguous.
    }
  }
  try {
    return {result:await send({action:'progress',id,projectId}),checked};
  } catch {
    return {result:{ok:false,error:'business_unavailable'} as const,checked};
  }
}

export type SaveLookup=Extract<ExperimentAction,{action:'read'}>;

// The service may have committed before a transport or IPC failure. The saved
// identity comes from the frozen preview, never the latest entry in the list.
export async function experimentSave(send:DesktopInterface['experiment'],lookup:SaveLookup,mode:'confirm'|'read') {
  const {id,projectId,sha256}=lookup;
  const matches=(result:Awaited<ReturnType<typeof send>>)=>result.ok && 'experiment' in result &&
    result.experiment.manifest.draft.experiment_id===id && result.experiment.manifest.sha256===sha256;
  if(mode==='confirm') {
    try {
      const result=await send({action:'confirm',projectId,sha256});
      if(result.ok?matches(result):!['business_unavailable','invalid_workbench_response'].includes(result.error))
        return {result,checked:false};
    } catch {
      // A missing IPC reply is ambiguous too.
    }
  }
  const read={action:'read' as const,projectId,id,sha256};
  const result=await send(read).catch(()=>({ok:false,error:'business_unavailable'} as const));
  if(result.ok&&!matches(result)) return {result:{ok:false,error:'experiment_changed'} as const,checked:true};
  return {result,checked:true};
}
