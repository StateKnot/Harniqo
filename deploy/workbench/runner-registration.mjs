import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { mintEnrollment, revokeRunner } from '../../apps/control-plane/runner-registration/store.ts';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
export async function manageRunner(client, action, args) {
  if (action === 'runner-route') {
    if (args.length !== 5 || !args.every(id => uuid.test(id))) throw new Error('EXPECTED_ORG_PROJECT_SESSION_POOL_EPOCH');
    const { rows } = await client.query('SELECT harniqo.configure_runner_route($1,$2,$3,$4,$5) AS id', args);
    return { routeId: rows[0].id };
  }
  const [organizationId, projectId, executionTargetId, poolId, platformEpoch, value, dest] = args;
  if (![organizationId, projectId, executionTargetId, poolId, platformEpoch].every(id => uuid.test(id))) {
    throw new Error('EXPECTED_ORG_PROJECT_TARGET_POOL_EPOCH');
  }
  const scope = { organizationId, projectId, executionTargetId, poolId, platformEpoch };
  if (action === 'runner-revoke') {
    if (args.length !== 6 || !uuid.test(value)) throw new Error('RUNNER_ID_REQUIRED');
    return { revoked: await revokeRunner(client, value, scope) };
  }
  if (action !== 'runner-enroll' || args.length !== 7 || !/^[1-9][0-9]{0,2}$/u.test(value) || Number(value) > 128
    || !isAbsolute(dest)) throw new Error('EXPECTED_MAX_CAPACITY_AND_PRIVATE_TICKET_PATH');
  const dir = dirname(dest), stat = await lstat(dir);
  if (await realpath(dir) !== dir || !stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error('PRIVATE_TICKET_DIRECTORY_REQUIRED');
  }
  const ticket = await mintEnrollment(client, scope, Number(value));
  const output = await open(dest, 'wx', 0o600);
  try { await output.writeFile(ticket.token + '\n'); await output.sync(); } finally { await output.close(); }
  const parent = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try { await parent.sync(); } finally { await parent.close(); }
  return { runnerId: ticket.runnerId, expiresAt: ticket.expiresAt };
}
