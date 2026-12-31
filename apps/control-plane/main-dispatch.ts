import { loadWorkbench } from './workbench-runtime.ts';
import { readServiceFile } from './runner-registration/authority.ts';
import { startDispatchWorker } from './workbench-worker/dispatch.ts';

export async function serveDispatch(env:NodeJS.ProcessEnv=process.env) {
  const {HARNIQO_DISCOVERY_FILE:discovery,HARNIQO_WORKBENCH_FILE:workbench,
    HARNIQO_WORKBENCH_DATABASE_URL_FILE:database,HARNIQO_ASSETS_FILE:assets}=env;
  if (!discovery || !workbench || !database || !assets) throw Error('dispatch_configuration_required');
  const options=await loadWorkbench(JSON.parse((await readServiceFile(discovery,false)).toString('utf8')),
    workbench,database,assets,undefined,'worker');
  try {
    const stop=await startDispatchWorker(options);
    return async()=>{try {await stop();} finally {await options.close?.();}};
  } catch (error) {await options.close?.();throw error;}
}

if (import.meta.main) {
  try {
    const close=await serveDispatch();
    let stopping=false;
    const stop=()=>{
      if(stopping) return;
      stopping=true;
      void close().catch(()=>{process.exitCode=1;});
    };
    process.once('SIGINT',stop);
    process.once('SIGTERM',stop);
    console.log('Harniqo comparison and trial worker ready.');
  } catch { console.error('Dispatch startup failed. Check site binding, storage, database and Harbor.'); process.exitCode=1; }
}
