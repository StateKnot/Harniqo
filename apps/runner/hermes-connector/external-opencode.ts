import type { OpenCodeAdapter } from '../../../packages/adapters/opencode/adapter.ts';
import type { ConnectorAuthority } from './index.ts';

// The provider owns an exclusive, read-only OpenCode session and enforces
// runtime limits. These short grants cover one connector operation only.
// The connector journal serializes assignments and fences old leases.
export function externalOpenCode(native:OpenCodeAdapter):ConnectorAuthority & {close():void} {
  if (native.outputApproval) throw Error('external_opencode_requires_read_only');
  const grant=()=>({expiresAt:Date.now()+30_000});
  const bound=(session:string)=>session===native.nativeSessionId;
  const finish:ConnectorAuthority['requestStop']=async (a,id,signal,natural=false)=>{
    if (!bound(a.nativeSessionId) || id!=='run_'+a.attemptId.replaceAll('-','')) return null;
    const outcome=await native.finishExternalTurn(id,a.nativeSessionId,signal,natural);
    if (!outcome) return null;
    return {nativeRunId:id,writerExited:true,...(outcome.status==='completed'?{servedModel:native.model}:{})};
  };
  return {
    ready:async signal=>await native.ready(signal) && await native.requireModelGuard(signal),
    authorize:async(a,signal)=>bound(a.nativeSessionId) && await native.healthy(signal) && await native.requireModelGuard(signal)?grant():null,
    authorizeStop:async a=>bound(a.nativeSessionId)?grant():null,
    retireUnstarted:async a=>bound(a.nativeSessionId),
    hasNativeSession:(a,signal)=>native.hasNativeSession(a.nativeSessionId,signal),
    requestStop:finish,
    confirmTerminal:(a,id,signal)=>finish(a,id,signal,true),
    close:()=>native.close(),
  };
}
