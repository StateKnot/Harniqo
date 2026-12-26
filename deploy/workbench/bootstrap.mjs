import { applySchema, platformIntake, ensureSchema, schemaPlan, guardConnection } from '../../apps/control-plane/release-schema.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import { bindConfiguration } from './configuration-binding.mjs';
import { installSkill, manageConfigurationOption } from './configuration-option.mjs';
import { constants } from 'node:fs';
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const repository = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(join(repository, 'apps/control-plane/package.json'));
const { Pool } = require('pg');
let stage = 'configuration';

async function privateText(path, maximum = 32768) {
  if (!isAbsolute(path)) throw new Error('INVALID_PRIVATE_PATH');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > maximum
      || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new Error('UNSAFE_PRIVATE_FILE');
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

// Bootstrap upgrades persist a separate credential for each service before creating its role.
async function servicePassword(directory, adminUrl, client, name) {
  const file = join(directory, name + '.database-url');
  const expected = new URL(adminUrl.href);
  expected.username = 'harniqo_' + name;
  let stored;
  try { stored = new URL((await privateText(file)).trim()); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if ((await client.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [expected.username])).rowCount) {
      throw new Error('RESTORE_' + name.toUpperCase() + '_DATABASE_URL');
    }
    const root = await lstat(directory);
    if (!root.isDirectory() || (root.mode & 0o077) || root.uid !== process.getuid?.()) throw new Error('PRIVATE_DIRECTORY_REQUIRED');
    // The caller holds the database-wide bootstrap lock. Persist before CREATE ROLE so a retry reuses it.
    expected.password = randomBytes(32).toString('hex');
    const temp = join(directory, '.' + name + '-' + randomUUID());
    const handle = await open(temp, 'wx', 0o600);
    try {
      try { await handle.writeFile(expected.href + '\n'); await handle.sync(); } finally { await handle.close(); }
      await rename(temp, file);
      const parent = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
      try { await parent.sync(); } finally { await parent.close(); }
    } finally { await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
    return expected.password;
  }
  expected.password = stored.password;
  if (expected.href !== stored.href || !/^[0-9a-f]{64}$/u.test(stored.password)) throw new Error('INVALID_' + name.toUpperCase() + '_DATABASE_URL');
  return stored.password;
}

export async function registerPreparationHost(client, args) {
  const [action, org, project, target, epoch] = args;
  if (args.length !== 5 || !['grant','revoke'].includes(action)
    || ![org, project, target, epoch].every(id => /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(id))) {
    throw new Error('EXPECTED_ACTION_AND_HOST_SCOPE');
  }
  if (action === 'grant') {
    const eligible = await client.query(`SELECT 1 FROM harniqo.deployment_configuration_options
      WHERE organization_id=$1 AND project_id=$2 AND execution_target_id=$3 AND enabled LIMIT 1 FOR SHARE`, [org,project,target]);
    if (!eligible.rowCount) {
      const template=await client.query(`SELECT 1 FROM harniqo.project_configuration_templates t
        JOIN harniqo.workbench_project_budgets b ON (b.organization_id,b.project_id,b.budget_policy_id)=
          (t.organization_id,t.project_id,(t.snapshot->>'budget_policy_id')::uuid)
        WHERE t.organization_id=$1 AND t.project_id=$2 AND t.snapshot->>'execution_target_id'=$3 AND t.enabled
        LIMIT 1 FOR SHARE OF t,b`,[org,project,target]);
      if (!template.rowCount) throw new Error('APPROVED_EXECUTION_TARGET_REQUIRED');
    }
    await client.query(`INSERT INTO harniqo.deployment_preparation_hosts AS hosts
      (login_role,organization_id,project_id,execution_target_id,platform_epoch)
      VALUES ('harniqo_provisioner',$1,$2,$3,$4)
      ON CONFLICT (login_role,organization_id,project_id,execution_target_id) DO UPDATE
        SET platform_epoch=excluded.platform_epoch,grant_id=gen_random_uuid()
        WHERE hosts.platform_epoch<>excluded.platform_epoch`, [org, project, target, epoch]);
  } else {
    await client.query(`DELETE FROM harniqo.deployment_preparation_hosts WHERE login_role='harniqo_provisioner'
      AND (organization_id,project_id,execution_target_id,platform_epoch)=($1,$2,$3,$4)`, [org, project, target, epoch]);
  }
  return { action, organizationId: org, projectId: project, executionTargetId: target, platformEpoch: epoch };
}

function fields(value, required) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === required.length && required.every(key => Object.hasOwn(value, key));
}

const emptyProfile=['organizationId','projectId','budgetPolicyId'];
export function validateSeed(seed,{beforeOpenCodeProvision=false,beforeOctopProvision=false}={}) {
  const needsThread=seed?.profile?.harness==='octop' && !beforeOctopProvision;
  const needsSession=seed?.profile?.harness==='opencode' && !beforeOpenCodeProvision;
  const projectOnly=fields(seed?.profile,emptyProfile);
  const profileFields = projectOnly ? emptyProfile : [
    'organizationId', 'projectId', 'principalId', 'sessionId', 'workspaceId', 'deploymentId',
    'executionTargetId', 'runtimeInstanceId', 'harnessReleaseId', 'platformEpoch',
    'deploymentRevisionId', 'configurationRevisionId', 'inputSnapshotId', 'budgetPolicyId', 'name',
    ...(['openclaw','opencode','octop'].includes(seed?.profile?.harness) && seed.profile.outputApproval===true ? ['outputApproval'] : []),
    ...(needsSession?['opencodeSessionId']:[]),
    ...(needsThread?['octopThreadId']:[]),
    ...(['openclaw','hermes','opencode','octop'].includes(seed?.profile?.harness) ? ['harness'] : []),
  ];
  if (!fields(seed, ['profile', 'identities', 'budget']) || !fields(seed.profile, profileFields)
    || (needsSession && (typeof seed.profile.opencodeSessionId!=='string' || !/^ses_[a-zA-Z0-9]{26}$/u.test(seed.profile.opencodeSessionId)))
    || (needsThread && (typeof seed.profile.octopThreadId!=='string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,127}$/u.test(seed.profile.octopThreadId)))
    || !profileFields.filter(key => key !== 'octopThreadId' && key !== 'opencodeSessionId' && key !== 'name' && key !== 'harness' && key !== 'outputApproval').every(key => uuid.test(seed.profile[key]))
    || (!projectOnly && (typeof seed.profile.name !== 'string' || !seed.profile.name.trim() || seed.profile.name.length > 128))
    || !Array.isArray(seed.identities) || seed.identities.length < 1 || seed.identities.length > 32
    || !fields(seed.budget, ['organizationRunLimit', 'projectRunLimit', 'concurrentLimit'])
    || !Object.values(seed.budget).every(value => Number.isSafeInteger(value) && value > 0)
    || seed.budget.concurrentLimit > Math.min(seed.budget.organizationRunLimit, seed.budget.projectRunLimit)) {
    throw new Error('INVALID_SEED');
  }
  for (const identity of seed.identities) {
    if (!fields(identity, ['issuer', 'subject', 'principalId', 'canRead', 'canSubmit'])
      || typeof identity.issuer !== 'string' || !/^https:\/\/[^?#@\\\s]+$/u.test(identity.issuer)
      || typeof identity.subject !== 'string' || !identity.subject || identity.subject.length > 255
      || !uuid.test(identity.principalId) || typeof identity.canRead !== 'boolean'
      || typeof identity.canSubmit !== 'boolean' || identity.canSubmit && !identity.canRead) {
      throw new Error('INVALID_SEED_IDENTITY');
    }
  }
  if (projectOnly && !seed.identities.some(identity=>identity.canRead)) throw new Error('READABLE_MEMBER_REQUIRED');
  if (!projectOnly && !seed.identities.some(identity => identity.principalId === seed.profile.principalId && identity.canSubmit)) {
    throw new Error('PRIMARY_PRINCIPAL_NOT_GRANTED');
  }
}

async function insertExact(client, table, row, keys) {
  stage = 'seed-' + table;
  const columns = Object.keys(row);
  await client.query(`INSERT INTO harniqo.${table} (${columns.join(',')})
    VALUES (${columns.map((_, index) => '$' + (index + 1)).join(',')}) ON CONFLICT DO NOTHING`, Object.values(row));
  const result = await client.query(`SELECT ${columns.join(',')}${table === 'run_targets' ? ',superseded' : ''} FROM harniqo.${table}
    WHERE ${keys.map((key, index) => key + '=$' + (index + 1)).join(' AND ')} FOR SHARE`, keys.map(key => row[key]));
  const stored = result.rows[0];
  if (!stored) throw new Error('EXISTING_SEED_DIFFERS');
  const differences = columns.filter(key => {
    const actual = stored[key];
    return (typeof row[key] === 'number' && typeof actual === 'string' ? Number(actual) : actual) !== row[key];
  });
  if (!differences.length) return;
  // Reapplying the original seed must preserve audited changes, but a different
  // initial policy or different budget identity is still rejected.
  if (['workbench_organization_budgets','workbench_project_budgets'].includes(table)
      && differences.every(k=>k==='run_limit'||k==='concurrent_limit')) {
    const prior=await client.query(`SELECT 1 FROM harniqo.quota_history
      WHERE organization_id=$1 AND project_id IS NOT DISTINCT FROM $2 AND revision=1
        AND (previous->>'run_limit')::integer=$3 AND (previous->>'concurrent_limit')::integer=$4`,
      [row.organization_id,row.project_id??null,row.run_limit,row.concurrent_limit]);
    if(prior.rowCount) return;
  }
  // Binding preserves the original private Session for accepted Runs and
  // leaves a distinct published revision attached to the successor Session.
  if (table === 'run_targets' && stored.superseded && stored.enabled === false && row.enabled === true
      && differences.length === 1 && differences[0] === 'enabled') {
    const successor = await client.query(`SELECT 1 FROM harniqo.run_targets t
      JOIN harniqo.deployment_configuration_revisions r USING
        (organization_id,project_id,deployment_id,deployment_revision_id,configuration_revision_id)
      JOIN harniqo.hermes_execution_bindings b USING
        (organization_id,project_id,principal_id,workspace_id,execution_target_id,deployment_revision_id)
      JOIN harniqo.deployment_configuration_options o USING (organization_id,project_id,deployment_id,option_id)
      WHERE (t.organization_id,t.project_id,t.deployment_id,t.principal_id)=($1,$2,$3,$4)
        AND NOT t.is_branch AND t.session_id<>$5 AND t.deployment_revision_id<>$6 AND t.workspace_id<>$7
        AND b.expected_configuration_sha256=r.configuration_sha256
        AND (o.execution_target_id,o.budget_policy_id,o.harness_release_id)=(t.execution_target_id,t.budget_policy_id,b.harness_release_id)
      LIMIT 1`, [row.organization_id,row.project_id,row.deployment_id,row.principal_id,row.session_id,row.deployment_revision_id,row.workspace_id]);
    if (successor.rowCount === 1) return;
  }
  throw new Error('EXISTING_SEED_DIFFERS');
}

export async function seedDatabase(client, seed) {
  const p = seed.profile;
  const initialized = (await client.query('SELECT 1 FROM harniqo.teams WHERE organization_id=$1 FOR SHARE',
    [p.organizationId])).rowCount > 0;
  for (const identity of seed.identities) {
    // A repeated bootstrap may verify its original seed. Only team commands
    // can modify membership after the operator has established ownership.
    if (initialized) {
      const original = await client.query(`SELECT 1 FROM harniqo.team_initial_access a
        JOIN harniqo.external_identities e USING(organization_id,principal_id)
        WHERE a.organization_id=$1 AND a.project_id=$2 AND a.principal_id=$3 AND a.can_read=$4 AND a.can_submit=$5
          AND e.issuer=$6 AND e.subject=$7`, [p.organizationId,p.projectId,identity.principalId,
        identity.canRead,identity.canSubmit,identity.issuer,identity.subject]);
      if (!original.rowCount) throw Error('EXISTING_SEED_DIFFERS');
      continue;
    }
    await insertExact(client, 'external_identities', {
      issuer: identity.issuer, subject: identity.subject, organization_id: p.organizationId,
      principal_id: identity.principalId, enabled: true,
    }, ['issuer', 'subject']);
    await insertExact(client, 'project_memberships', {
      organization_id: p.organizationId, project_id: p.projectId, principal_id: identity.principalId,
      can_read: identity.canRead, can_submit: identity.canSubmit,
    }, ['organization_id', 'project_id', 'principal_id']);
  }
  await insertExact(client, 'workbench_organization_budgets', {
    organization_id: p.organizationId, run_limit: seed.budget.organizationRunLimit,
    concurrent_limit: seed.budget.concurrentLimit,
  }, ['organization_id']);
  await insertExact(client, 'workbench_project_budgets', {
    organization_id: p.organizationId, project_id: p.projectId, budget_policy_id: p.budgetPolicyId,
    run_limit: seed.budget.projectRunLimit, concurrent_limit: seed.budget.concurrentLimit,
  }, ['organization_id', 'project_id']);
  if (fields(p,emptyProfile)) return;
  await insertExact(client, 'run_targets', {
    organization_id: p.organizationId, project_id: p.projectId, principal_id: p.principalId,
    session_id: p.sessionId, workspace_id: p.workspaceId, deployment_id: p.deploymentId,
    ...(p.harness==='octop'?{octop_thread_id:p.octopThreadId}:{}),
    deployment_name: p.name, harness:p.harness ?? 'hermes', ...(p.harness==='opencode'?{opencode_session_id:p.opencodeSessionId}:{}), output_approval:p.outputApproval===true, deployment_revision_id: p.deploymentRevisionId,
    configuration_revision_id: p.configurationRevisionId, input_snapshot_id: p.inputSnapshotId,
    budget_policy_id: p.budgetPolicyId, execution_target_id: p.executionTargetId, enabled: true,
  }, ['organization_id', 'project_id', 'principal_id', 'session_id']);
  await insertExact(client, 'hermes_execution_bindings', {
    organization_id: p.organizationId, project_id: p.projectId, principal_id: p.principalId,
    execution_target_id: p.executionTargetId, deployment_revision_id: p.deploymentRevisionId,
    workspace_id: p.workspaceId, runtime_instance_id: p.runtimeInstanceId,
    harness_release_id: p.harnessReleaseId, platform_epoch: p.platformEpoch,
    instance_generation: 1, enabled: true,
  }, ['organization_id', 'project_id', 'principal_id', 'execution_target_id', 'deployment_revision_id', 'workspace_id']);
}

async function withMigrator(directory, operation) {
  const receipt=await migratorTransaction(directory,operation);
  console.log(JSON.stringify({ ok:true, ...receipt }));
}

async function migratorUrl(directory) {
  const url = new URL((await privateText(join(directory, 'migrator.database-url'), 8192)).trim());
  if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || url.pathname !== '/harniqo'
    || url.username !== 'harniqo_migrator' || url.search || url.hash) throw new Error('INVALID_MIGRATOR_DATABASE');
  return url;
}

async function migratorTransaction(directory, operation, mode='runtime') {
  const url = await migratorUrl(directory);
  const pool = new Pool({ connectionString: url.href, max: 1, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
  const client = await pool.connect();
  try {
    if (mode === 'runtime') await guardConnection(client);
    await client.query(mode === 'inspect' ? 'BEGIN READ ONLY' : 'BEGIN');
    const receipt = await operation(client);
    await client.query('COMMIT');
    return receipt;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

export async function changeDeploymentPermission(client, args, approval = false) {
  const column = approval ? 'can_approve' : 'can_manage_deployments';
  const [action, organizationId, projectId, principalId] = args;
  const scope = [organizationId, projectId, principalId];
  if (args.length !== 4 || !['grant', 'revoke'].includes(action)
    || !scope.every(id => typeof id === 'string' && id.length === 36 && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(id))) {
    throw new Error('EXPECTED_GRANT_OR_REVOKE_AND_EXACT_ORG_PROJECT_PRINCIPAL');
  }
  const member = await client.query(`SELECT can_read, ${column} FROM harniqo.project_memberships
    WHERE organization_id=$1 AND project_id=$2 AND principal_id=$3 FOR UPDATE`, scope);
  if (member.rowCount !== 1) throw new Error('PROJECT_MEMBER_NOT_FOUND');
  const granted = action === 'grant';
  if (granted) {
    if (!member.rows[0].can_read) throw new Error('PROJECT_READ_REQUIRED');
    const identity = await client.query(`SELECT 1 FROM harniqo.external_identities
      WHERE organization_id=$1 AND principal_id=$2 AND enabled LIMIT 1 FOR SHARE`, [organizationId, principalId]);
    if (!identity.rowCount) throw new Error('ENABLED_ORGANIZATION_IDENTITY_REQUIRED');
  }
  const changed = member.rows[0][column] !== granted;
  if (changed) {
    const updated = await client.query(`UPDATE harniqo.project_memberships SET ${column}=$4
      WHERE organization_id=$1 AND project_id=$2 AND principal_id=$3 RETURNING ${column}`, [...scope, granted]);
    if (updated.rowCount !== 1 || updated.rows[0][column] !== granted) throw new Error('MEMBERSHIP_UPDATE_FAILED');
  }
  return { changed, organizationId, projectId, principalId, [approval ? 'canApprove' : 'canManageDeployments']: granted };
}

// Lock the registrations in the same transaction that reopens admission.
// A stale heartbeat, a new host or a concurrent revocation invalidates the cohort.
async function runnerCutover(directory, args) {
  const [action,revision,path]=args;
  if(!['inventory','ready','resume'].includes(action) || args.length!==(action==='inventory'?2:3))
    throw Error('EXPECTED_RUNNER_CUTOVER');
  const {platform}=JSON.parse(await privateText(join(directory,'workbench.json'),65536));
  const expected=path && JSON.parse(await privateText(path,4*1024*1024));
  const {isDeepStrictEqual}=await import('node:util');
  const {runnerPolicyId}=await import('../../apps/control-plane/runner-registration/api.ts');
  return withMigrator(directory,async client=>{
    await client.query("SET LOCAL lock_timeout='5s'");
    await client.query('SELECT revision FROM harniqo_deploy.intake WHERE singleton FOR UPDATE');
    const gate=await platformIntake(client,'status');
    if(gate.mode!=='sealed'||!gate.idle||gate.revision!==revision) throw Error('UPGRADE_SEAL_CHANGED');
    await client.query('LOCK TABLE harniqo.vm_preparation_hosts, harniqo.runner_registrations IN SHARE MODE');
    const result=await client.query(`SELECT h.runner_id AS "runnerId",h.organization_id AS "organizationId",
      h.project_id AS "projectId",h.execution_target_id AS "executionTargetId",h.platform_epoch AS "platformEpoch",
      r.pool_id AS "poolId",h.pins,r.max_capacity AS "maxCapacity",
      (h.organization_id,h.project_id,h.execution_target_id,h.platform_epoch)=
        (r.organization_id,r.project_id,r.execution_target_id,r.platform_epoch)
        AND r.platform_epoch=$1 AND r.fingerprint IS NOT NULL AND r.certificate_expires_at>clock_timestamp() AS valid,
      r.build_id=$2 AND r.policy_hash=$3 AND r.heartbeat_until>clock_timestamp()
        AND r.capacity>=(SELECT count(*) FROM harniqo.deployment_preparations p
          WHERE p.vm_runner_id=h.runner_id AND p.platform_epoch=h.platform_epoch AND p.state='ready') AS ready
      FROM harniqo.vm_preparation_hosts h JOIN harniqo.runner_registrations r USING(runner_id)
      WHERE r.revoked_at IS NULL ORDER BY h.runner_id`,
      [platform.platform_epoch,platform.build_id,runnerPolicyId(platform)]);
    if(result.rows.some(r=>!r.valid)) throw Error('INVALID_RUNNER_REGISTRATION');
    const hosts=result.rows.map(({valid,ready,...host})=>host);
    const roster={revision,build:platform.build_id,hosts};
    if(action==='inventory') return {roster};
    if(!isDeepStrictEqual(expected,roster)) throw Error('RUNNER_INVENTORY_CHANGED');
    if(result.rows.some(r=>!r.ready)) throw Error('RUNNER_UPGRADE_PENDING');
    return action==='resume'?platformIntake(client,'resume',revision):{ready:hosts.length};
  });
}

async function main() {
  const [directory, seedPath, ...args] = process.argv.slice(2);
  if (!directory || !seedPath || await realpath(directory) !== directory) throw new Error('PRIVATE_DIRECTORY_REQUIRED');
  if (seedPath === 'initialize-team') {
    stage = 'initialize-team';
    const [org, owner, name] = args;
    if (args.length !== 3 || !uuid.test(org) || !uuid.test(owner) || !name.trim() || name.length>128
      || /[\p{Cc}\p{Cf}]/u.test(name)) throw Error('EXPECTED_ORGANIZATION_OWNER_AND_NAME');
    return withMigrator(directory, async client => {
      await client.query('SELECT harniqo.initialize_team($1,$2,$3)', [org,owner,name]);
      return { organizationId:org, owner, revision:1 };
    });
  }
  if (seedPath === 'saas-restored-data') {
    stage=seedPath;
    const [organizationId,platformId,platformEpoch,assets]=args;
    if(args.length!==4 || !args.slice(0,3).every(id=>uuid.test(id))) throw Error('EXPECTED_RESTORED_SITE');
    const url=await migratorUrl(directory);
    const {checkRestoredFiles}=await import('../../apps/control-plane/workbench-assets/recovery.ts');
    const {loadS3ObjectStore}=await import('../../apps/control-plane/workbench-assets/object-store.ts');
    const store=await loadS3ObjectStore(assets,{requireHttps:true}).catch(()=>{throw Error('INVALID_RESTORE_STORAGE');});
    try {
      const verifiedFiles=await checkRestoredFiles(url.href,store,{organizationId,platformId,platformEpoch});
      console.log(JSON.stringify({ok:true,verifiedFiles}));
    } catch(error) {
      if(['restored_reference_mismatch','restored_object_unavailable','restored_object_missing',
          'restored_object_corrupt'].includes(error.message)) throw Error(error.message.toUpperCase());
      throw error;
    } finally {store.close();}
    return;
  }
  if (seedPath === 'saas-rollout') {
    stage='saas-rollout';
    if(args.length!==3) throw Error('EXPECTED_SAAS_ROLLOUT');
    const [path,action,revision]=args;
    const spec=JSON.parse(await privateText(path,4*1024*1024));
    const {rollout}=await import('../saas/release.mjs');
    const result=await migratorTransaction(directory,client=>rollout(client,spec,action,revision),
      ['status','drain','seal','migrate'].includes(action)?'upgrade':'runtime');
    console.log(JSON.stringify({ok:true,...result}));
    return;
  }
  if (seedPath === 'runner-cutover') {
    stage = 'runner-cutover';
    return runnerCutover(directory,args);
  }
  if (seedPath === 'intake') {
    stage = 'intake';
    const [action, revision] = args;
    if (!action || args.length !== (action === 'status' ? 1 : 2)) throw Error('EXPECTED_INTAKE_ACTION');
    return withMigrator(directory, client => platformIntake(client, action, revision));
  }
  if (seedPath === 'schema-upgrade') {
    stage = 'schema-upgrade';
    const [revision, source, target] = args;
    if (args.length !== 3 || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(revision)
      || ![source,target].every(digest => /^[a-f0-9]{64}$/u.test(digest))) throw Error('EXPECTED_UPGRADE_PLAN');
    const migrations = await migratorTransaction(directory, async client => {
      await client.query("SET LOCAL lock_timeout='5s'");
      return applySchema(client,name=>{ stage='migration-'+name; },{revision,source,target});
    }, 'upgrade');
    console.log(JSON.stringify({ok:true,applied:migrations.length,fingerprint:target,revision}));
    return;
  }
  if (seedPath === 'schema-plan') {
    if (args.length) throw Error('UNEXPECTED_ARGUMENTS');
    stage = 'schema-plan';
    const plan = await migratorTransaction(directory, schemaPlan, 'inspect');
    console.log(JSON.stringify({ok:true,...plan}));
    return;
  }
  if (['runner-vm-route','runner-vm-recover','runner-vm-preparer','runner-vm-grading'].includes(seedPath)) {
    stage = seedPath;
    const grading = seedPath === 'runner-vm-grading';
    if (args.length !== (grading ? 2 : 1)) throw new Error('PRIVATE_VM_SPEC_REQUIRED');
    const { manageVmRoute } = await import('./vm-route.mjs');
    const spec = JSON.parse(await privateText(args[0]));
    if (grading) {
      if (!spec || typeof spec !== 'object' || Array.isArray(spec) || Object.hasOwn(spec,'runner_id'))
        throw new Error('INVALID_GRADING_SPEC');
      spec.runner_id=args[1];
    }
    return withMigrator(directory, client => manageVmRoute(client, seedPath, spec, process.env.HARNIQO_VM_BROKER_KEYS_FILE));
  }
  if (['runner-enroll', 'runner-enroll-private', 'runner-revoke', 'runner-route'].includes(seedPath)) {
    stage = seedPath;
    const { manageRunner } = await import('./runner-registration.mjs');
    return withMigrator(directory, client => manageRunner(client, seedPath, args, directory));
  }
  if (seedPath === 'organization') {
    stage = seedPath;
    const [org,action,revision,reference,rpm,burst]=args;
    if (action==='bind' && args.length===4) return withMigrator(directory,async client=>{
      const [, ,platform,epoch]=args;
      await client.query('SELECT harniqo.bind_saas_site($1,$2,$3)',[org,platform,epoch]);
      return {organizationId:org,platformId:platform,platformEpoch:epoch};
    });
    if (action==='status' && args.length===2) return withMigrator(directory,async client=>{
      const result=await client.query(`SELECT organization_id,state,revision,requests_per_minute,burst
        FROM harniqo.organization_admission WHERE organization_id=$1`,[org]);
      if (!result.rowCount) throw Error('UNKNOWN_ORGANIZATION');
      return result.rows[0];
    });
    if (args.length!==(['register','limits'].includes(action)?6:4) || !/^(0|[1-9][0-9]*)$/u.test(revision))
      throw Error('INVALID_ORGANIZATION_COMMAND');
    return withMigrator(directory,async client=>{
      const result=await client.query('SELECT harniqo.change_organization_admission($1,$2,$3,$4,$5,$6) AS receipt',
        [org,action,revision,reference,rpm??null,burst??null]);
      return result.rows[0].receipt;
    });
  }
  if (seedPath === 'retention-admin') {
    stage=seedPath;
    const [action,org,actor,change,scope]=args;
    if(args.length!==5 || !['grant','revoke'].includes(action) || ![org,actor,change].every(v=>uuid.test(v))
      || !(scope==='organization' || uuid.test(scope))) throw Error('EXPECTED_RETENTION_GRANT');
    return withMigrator(directory,async client=>{
      await client.query('SELECT harniqo.change_retention_grant($1,$2,$3,$4,$5)',
        [org,scope==='organization'?null:scope,actor,action==='grant',change]);
      return {change};
    });
  }
  if (seedPath === 'budget-admin') {
    stage=seedPath;
    const [action,org,actor,change]=args;
    if(args.length!==4 || !['grant','revoke'].includes(action) || ![org,actor,change].every(v=>uuid.test(v)))
      throw Error('EXPECTED_BUDGET_GRANT');
    return withMigrator(directory,async client=>{
      await client.query('SELECT harniqo.change_budget_grant($1,$2,$3,$4)',[org,actor,action==='grant',change]);
      return {change};
    });
  }
  if (seedPath === 'spend-budget') {
    stage = seedPath;
    if (args.length !== 2) throw new Error('EXPECTED_ACTION_AND_SPEND_FILE');
    const { manageSpend } = await import('./spend.mjs');
    const spec = JSON.parse(await privateText(args[1]));
    return withMigrator(directory, async client => {
      if (args[0]==='reconcile') await client.query('SET TRANSACTION READ ONLY');
      return manageSpend(client, args[0], spec);
    });
  }
  if (seedPath === 'mcp') {
    stage = seedPath;
    const { manageMcp } = await import('./mcp.mjs');
    return manageMcp(args, privateText, operation => withMigrator(directory, operation),
      operation => migratorTransaction(directory, operation));
  }
  if (seedPath === 'install-skill') {
    stage = seedPath;
    return withMigrator(directory, client => installSkill(client,args,privateText));
  }
  if (seedPath === 'rollout-data') {
    stage = seedPath;
    if (args.length!==8) throw new Error('INVALID_COPY_ARGUMENTS');
    const { manageRuntime } = await import('./runtime-catalog.mjs');
    const { copyRolloutData, qualifyTransfer } = await import('./rollout-data.mjs');
    if (args[0]==='qualify') {
      const receipt=await qualifyTransfer(args.slice(1),privateText,fn=>migratorTransaction(directory,fn));
      console.log(JSON.stringify({ok:true,...receipt}));
      return;
    }
    const [action,org,project,deployment,job,...files]=args;
    // Stream large private exports outside any database transaction.
    const result=await copyRolloutData([action,...files],async ()=>{
      const {plan}=await migratorTransaction(directory,client=>
        manageRuntime(client,['plan-backup',org,project,deployment,job],privateText));
      return plan;
    });
    console.log(JSON.stringify({ok:true,...result}));
    return;
  }
  if (seedPath === 'runtime') {
    stage = seedPath;
    const { manageRuntime } = await import('./runtime-catalog.mjs');
    return withMigrator(directory, client=>manageRuntime(client,args,privateText));
  }
  if (seedPath === 'provider-pool') {
    stage = seedPath;
    const { configureProvider } = await import('./provider-pool.mjs');
    return withMigrator(directory, client => configureProvider(client,args,privateText));
  }
  if (seedPath === 'rate-card') {
    stage = seedPath;
    const { publishRateCard } = await import('./rate-card.mjs');
    return withMigrator(directory, client => publishRateCard(client, args, privateText));
  }
  if (seedPath === 'preparation-host') {
    stage = seedPath;
    return withMigrator(directory, client => registerPreparationHost(client, args));
  }
  if (seedPath === 'configuration-binding') {
    if (args.length !== 1) throw new Error('PRIVATE_BINDING_SPEC_REQUIRED');
    stage = seedPath;
    const spec = JSON.parse(await privateText(args[0]));
    return withMigrator(directory, client => bindConfiguration(client, spec));
  }
  if (seedPath === 'deployment-permission' || seedPath === 'approval-permission' || seedPath === 'configuration-option') {
    stage = seedPath;
    return withMigrator(directory, client => seedPath === 'configuration-option'
      ? manageConfigurationOption(client, args, privateText) : changeDeploymentPermission(client, args, seedPath === 'approval-permission'));
  }
  if (args.length) throw new Error('EXPECTED_DIRECTORY_AND_SEED');
  const seed = JSON.parse(await privateText(seedPath));
  validateSeed(seed);
  const passwords = Object.fromEntries(await Promise.all(['migrator', 'control', 'worker'].map(async name => {
    const password = (await privateText(join(directory, name + '.password'), 128)).trim();
    if (!/^[0-9a-f]{64}$/u.test(password)) throw new Error('INVALID_ROLE_PASSWORD');
    return [name, password];
  })));
  const url = new URL((await privateText(join(directory, 'admin.database-url'), 8192)).trim());
  if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || url.pathname !== '/harniqo'
    || url.username !== 'harniqo_admin' || url.search || url.hash) throw new Error('INVALID_BOOTSTRAP_DATABASE');
  const pool = new Pool({ connectionString: url.href, max: 1, connectionTimeoutMillis: 5000, statement_timeout: 30000 });
  const client = await pool.connect();
  let committed = false;
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('harniqo-workbench-bootstrap',0))");
    stage = 'roles';
    const version = await client.query("SELECT current_setting('server_version_num')::integer AS version");
    if (version.rows[0].version < 170000 || version.rows[0].version >= 180000) throw new Error('POSTGRES_17_REQUIRED');
    for (const name of ['provisioner', 'runner_api', 'runner_operator', 'model_gateway']) passwords[name] = await servicePassword(directory, url, client, name);
    for (const [name, password] of Object.entries(passwords)) {
      const role = 'harniqo_' + name;
      const result = await client.query('SELECT rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname=$1', [role]);
      if (result.rows.length) {
        const row = result.rows[0];
        if (!row.rolcanlogin || row.rolsuper || row.rolbypassrls
          || (['provisioner','runner_api','runner_operator','model_gateway'].includes(name) && (row.rolcreaterole || row.rolcreatedb))) throw new Error('UNSAFE_EXISTING_ROLE');
      } else {
        await client.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${password}'`);
      }
    }
    for (const role of ['harniqo_control', 'harniqo_worker', 'harniqo_provisioner', 'harniqo_runner_api', 'harniqo_runner_operator', 'harniqo_model_gateway']) {
      const member = await client.query("SELECT pg_has_role($1, 'harniqo_migrator', 'MEMBER') AS member", [role]);
      if (member.rows[0].member) throw new Error('RUNTIME_INHERITS_MIGRATION_ROLE');
    }
    await client.query('GRANT CREATE ON DATABASE harniqo TO harniqo_migrator');
    await client.query('SET LOCAL ROLE harniqo_migrator');
    stage = 'schema';
    const migrations = await ensureSchema(client, name=>{stage = 'migration-' + name;});
    stage = 'seed';
    const identity = await client.query('SELECT current_user AS role');
    if (identity.rows[0].role !== 'harniqo_migrator') throw new Error('MIGRATION_ROLE_CHANGED');
    await seedDatabase(client, seed);
    await client.query('COMMIT');
    committed = true;
    console.log(JSON.stringify({ ok: true, migrations, profile: fields(seed.profile,emptyProfile) ? 'project_only' : 'profile.json', nativeReadiness: 'requires_current_heartbeat' }));
  } finally {
    if (!committed) await client.query('ROLLBACK').catch(() => {});
    client.release();
    await pool.end();
  }
}

if (import.meta.main) {
  try { await main(); }
  catch (error) {
    const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,64}$/u.test(error.code) ? error.code
      : typeof error?.message === 'string' && /^[A-Z0-9_]+$/u.test(error.message) ? error.message : 'BOOTSTRAP_FAILED';
    console.error(JSON.stringify({ ok: false, stage, code }));
    process.exitCode = 1;
  }
}
