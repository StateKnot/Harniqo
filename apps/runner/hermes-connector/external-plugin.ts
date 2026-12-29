import {PluginAdapter} from '../../../packages/adapters/plugin/adapter.ts';
import type {ConnectorAuthority} from './index.ts';

export function externalPlugin(adapter:PluginAdapter):ConnectorAuthority & {close():Promise<void>} {
  const bound=(s:string)=>s===adapter.nativeSessionId;
  const grant=(s:string)=>bound(s)?{expiresAt:Date.now()+30000}:null;
  const finish:ConnectorAuthority['requestStop']=async(a,id,signal)=>{
    if (!bound(a.nativeSessionId) || id!=='run_'+a.attemptId.replaceAll('-','')) return null;
    const run=await adapter.inspect(id,a.nativeSessionId,signal);
    // Closing the transport is not proof that the upstream agent stopped.
    return run.status==='completed'||run.status==='failed'?{nativeRunId:id,writerExited:true}:null;
  };
  return {
    ready:signal=>adapter.ready(signal),
    authorize:async a=>grant(a.nativeSessionId),authorizeStop:async a=>grant(a.nativeSessionId),
    retireUnstarted:async a=>bound(a.nativeSessionId),hasNativeSession:async a=>bound(a.nativeSessionId),
    requestStop:finish,confirmTerminal:finish,close:()=>adapter.close(),
  };
}
