import { setTimeout as delay } from 'node:timers/promises';
import { OpenCodeServer } from '../../packages/adapters/opencode/server.ts';

// Only the provisioning process allocates a Session. A lost creation receipt
// leaves this private directory unpublished. Never retry the POST.
export async function provisionSession(run,containerId,options) {
  const server=new OpenCodeServer({...options,password:options.token});
  try {
    if (await run('start',containerId)!==containerId) throw Error('START_UNCONFIRMED');
    const signal=AbortSignal.timeout(30000);
    for (;;) {
      try {await server.ready(signal);break;}
      catch (error) {
        if (error.message!=='opencode_unavailable') throw error;
        await delay(250,undefined,{signal});
      }
    }
    await server.requireModelGuard(signal);
    return await server.createSession(signal);
  } finally {
    await run('stop','--time','5',containerId);
    const state=await run('inspect','--format','{{.Id}} {{.State.Running}} {{.State.Pid}}',containerId);
    if (state!==containerId+' false 0') throw Error('STOP_UNCONFIRMED');
  }
}
