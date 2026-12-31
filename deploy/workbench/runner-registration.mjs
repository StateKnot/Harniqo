import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { readServiceFile } from '../../apps/control-plane/runner-registration/authority.ts';
import { mintEnrollment, revokeRunner } from '../../apps/control-plane/runner-registration/store.ts';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const digest = data => createHash('sha256').update(data).digest('hex');

// Private workspace hosts use the installed Runner listener, never the
// desktop discovery port. Only the explicitly selected fields leave the site.
async function workspace(directory, scope, capacity) {
  if (capacity > 50) throw Error('PRIVATE_SLOT_LIMIT');
  const read = name => readServiceFile(join(directory, name), true);
  const { site, revision } = JSON.parse(await read('deployment.json'));
  const { access, platform, canaryMember } = JSON.parse(await read('workbench.json'));
  const { organizationId, projectId, executionTargetId, platformEpoch } = scope;
  const broker = await read('broker.key');
  if (canaryMember !== undefined || access.organizationId !== organizationId || platform.platform_epoch !== platformEpoch
    || !uuid.test(platform.platform_id) || platform.build_id !== revision || !/^[a-f0-9]{40}$/u.test(revision)
    || typeof site.host !== 'string' || site.host.length > 253 || !site.host.split('.').every(
      label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)) || !Number.isInteger(site.runnerPort)
    || site.runnerPort < 10000 || site.runnerPort > 10100 || site.runnerPort === 10023 || broker.length !== 32)
    throw Error('PRIVATE_SITE_MISMATCH');
  return { format: 'harniqo.private.enrollment.v1', buildId: revision, capacity,
    platformOrigin: 'https://' + site.host + ':' + site.runnerPort, platformId: platform.platform_id,
    organizationId, projectId, executionTargetId, platformEpoch,
    brokerSha256: digest(broker), trustSha256: digest(await read('trust.pem')) };
}

export async function manageRunner(client, action, args, directory) {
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
  const managed = action === 'runner-enroll-private';
  if ((!managed && action !== 'runner-enroll') || args.length !== 7 || !/^[1-9][0-9]{0,2}$/u.test(value) || Number(value) > 128
    || !isAbsolute(dest)) throw new Error('EXPECTED_MAX_CAPACITY_AND_PRIVATE_TICKET_PATH');
  const dir = dirname(dest), stat = await lstat(dir);
  if (await realpath(dir) !== dir || !stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error('PRIVATE_TICKET_DIRECTORY_REQUIRED');
  }
  const binding = managed ? await workspace(directory, scope, Number(value)) : null;
  const ticket = await mintEnrollment(client, scope, Number(value));
  const { token, runnerId, expiresAt } = ticket;
  const contents = (binding ? JSON.stringify({ ...binding, token, runnerId, expiresAt }) : token) + '\n';
  const output = await open(dest, 'wx', 0o600);
  try { await output.writeFile(contents); await output.sync(); } finally { await output.close(); }
  const parent = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try { await parent.sync(); } finally { await parent.close(); }
  return { runnerId, expiresAt,
    ...(managed && { enrollmentSha256: digest(contents) }) };
}
