// Private helper invoked only for a newly cloned, unpublished disk.
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { privateDirectory, readPreparationJob } from './managed-host.mjs';
import { installWorkspace } from './managed-materialization.mjs';

process.umask(0o077);
try {
  const {directory,stateRoot,guest,installation}=await readPreparationJob(process.stdin);
  await privateDirectory(directory);
  await privateDirectory(stateRoot);
  if ((await readdir(directory)).length) throw Error('STAGING_NOT_EMPTY');
  const {binding,configurationProfile:p}=guest.profile;
  const claim={preparation_id:guest.resourceId,installation,binding,configuration_sha256:p.configurationSha256,
    option:{memory_policy:p.memoryPolicy,limits:{disk_mib:p.diskMiB}}};
  if (p.diskMiB!==8192) throw Error('DISK_SIZE_MISMATCH');
  await installWorkspace({stateRoot},claim,join(directory,'restored'),[],guest.profile,false);
} catch {
  process.exitCode=1;
}
