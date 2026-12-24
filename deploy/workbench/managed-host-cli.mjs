import { loadProfile,readPreparationJob,hostError,hostCodes as codes } from './managed-host.mjs';
process.umask(0o077);
try {
  const [action,file,root]=process.argv.slice(2);
  const profile=await loadProfile(file);
  if (!['prepare','cleanup'].includes(action) || root !== profile.stateRoot) throw hostError('configuration_unavailable');
  process.stdout.write('locked\n');
  const job=await readPreparationJob(process.stdin);
  if ((profile.kind==='workspace-vm')!==!!job.vm) throw hostError('configuration_unavailable');
  const handle=job.vm ? (await import('./managed-vm.mjs')).runVm : (await import('./managed-materialization.mjs')).runManagedHost;
  const target=await handle(action,profile,job);
  process.stdout.write(JSON.stringify({ok:true,target}));
} catch (error) {
  process.exitCode=1;
  process.stdout.write(JSON.stringify({ok:false,code: codes.has(error.code) ? error.code : 'host_unavailable'}));
}
