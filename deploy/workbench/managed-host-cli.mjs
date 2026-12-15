import { loadProfile,hostError,hostCodes as codes } from './managed-host.mjs';
process.umask(0o077);
try {
  const [action,file,root]=process.argv.slice(2);
  const profile=await loadProfile(file);
  if (!['prepare','cleanup'].includes(action) || root !== profile.stateRoot) throw hostError('configuration_unavailable');
  process.stdout.write('locked\n');
  let input='';
  for await (const bytes of process.stdin) { input+=bytes; if(input.length>20000) throw hostError('configuration_unavailable'); }
  const job=JSON.parse(input);
  if ((profile.kind==='workspace-vm')!==!!job.vm) throw hostError('configuration_unavailable');
  const handle=job.vm ? (await import('./managed-vm.mjs')).runVm : (await import('./managed-materialization.mjs')).runManagedHost;
  const target=await handle(action,profile,job);
  process.stdout.write(JSON.stringify({ok:true,target}));
} catch (error) {
  process.exitCode=1;
  process.stdout.write(JSON.stringify({ok:false,code: codes.has(error.code) ? error.code : 'host_unavailable'}));
}
