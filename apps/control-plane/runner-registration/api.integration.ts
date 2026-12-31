import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { readFile, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Pool } from 'pg';
import { createRunnerApi } from './api.ts';
import { loadRunnerAuthority } from './authority.ts';

test('operator enrollment, verified TLS certificate rotation, compatibility, capacity and live revocation', { timeout: 30000 }, async () => {
  const url = new URL(process.env.HARNIQO_TEST_POSTGRES_URL!);
  assert.equal(url.hostname, '127.0.0.1'); assert.equal(url.pathname, '/harniqo_runner_api_test');
  const admin = new Pool({ connectionString: url.href });
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'harniqo-runner-api-')));
  const openssl = process.env.HARNIQO_OPENSSL ?? '/usr/bin/openssl';
  const run = (...args: string[]) => execFileSync(openssl, args, { cwd: temp, timeout: 5000, stdio: 'ignore' });
  const pools: Pool[] = [];
  let app: ReturnType<typeof createRunnerApi> | undefined;
  try {
    for (const role of ['harniqo_migrator', 'harniqo_runner_api', 'harniqo_runner_operator']) {
      const pw = randomBytes(24).toString('hex');
      await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${pw}'`);
      const u = new URL(url); u.username = role; u.password = pw;
      pools.push(new Pool({ connectionString: u.href }));
    }
    const [owner, db, operatorDb] = pools as [Pool, Pool, Pool];
    await admin.query('CREATE SCHEMA harniqo AUTHORIZATION harniqo_migrator');
    await owner.query('CREATE TABLE harniqo.workbench_project_budgets(organization_id uuid,project_id uuid,PRIMARY KEY(organization_id,project_id))');
    await owner.query(await readFile(new URL('../workbench-store/019-runner-registration.sql', import.meta.url), 'utf8'));
    const epoch = randomUUID(), scope = { platformEpoch: epoch, organizationId: randomUUID(), projectId: randomUUID(), poolId: randomUUID(), executionTargetId: randomUUID() };
    await owner.query('INSERT INTO harniqo.workbench_project_budgets VALUES($1,$2)', [scope.organizationId, scope.projectId]);
    run('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-noenc', '-subj', '/CN=fixture-runner-issuer',
      '-keyout', 'ca.key', '-out', 'ca.pem', '-days', '4', '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign');
    run('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-noenc', '-subj', '/CN=fixture-api', '-days', '4',
      '-keyout', 'server.key', '-out', 'server.pem', '-addext', 'subjectAltName=IP:127.0.0.1');
    for (const n of ['first', 'second', 'operator']) {
      run('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-noenc', '-subj', '/CN=Runner',
        '-keyout', n + '.key', '-out', n + '.csr');
    }
    const file = (name: string) => readFile(join(temp, name));
    const authority = await loadRunnerAuthority(openssl, join(temp, 'ca.pem'), join(temp, 'ca.key'));
    const operator = await authority.issue(randomUUID(), (await file('operator.csr')).toString());
    const tls = { cert: await file('server.pem'), key: await file('server.key') };
    const platform = {
      platform_id: randomUUID(), platform_epoch: epoch, software_version: '0.1.0', build_id: 'a'.repeat(40),
      selected_contract_version: '0.1.0', supported_contract_versions: ['0.1.0'], minimum_component_versions: { desktop: '0.1.0', runner: '0.1.0', execution_agent: '0.1.1' }, feature_flags: []
    };
    app = createRunnerApi({ db, authority, platform, tls, operator: { db: operatorDb, cert: new X509Certificate(operator.certificatePem), ca: authority.ca }, pollMs: 0 });
    await app.listen({ host: '127.0.0.1', port: 10092 });
    const post = async (path: string, body: object, peer?: { key: Buffer; cert: string }, token?: string) => {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (token) headers.authorization = 'Bearer ' + token;
      return new Promise<{ status: number; value: Record<string, string> }>((resolve, reject) => {
        const req = request({
          host: '127.0.0.1', port: 10092, path: '/runner/v1/' + path, method: 'POST', ca: tls.cert,
          agent: false, ...peer, headers, signal: AbortSignal.timeout(5000)
        }, res => {
          let data = ''; res.setEncoding('utf8'); res.on('data', d => { data += d; });
          res.once('end', () => { try { resolve({ status: res.statusCode!, value: data ? JSON.parse(data) : {} }); } catch (e) { reject(e); } });
        }); req.once('error', reject); req.end(JSON.stringify(body));
      });
    };
    const { manageRunner } = await import(new URL('../../../deploy/workbench/runner-registration.mjs', import.meta.url).href);
    const site = { host: '127.0.0.1', runnerPort: 10092 };
    const options = { mode: 0o600, flag: 'wx' };
    await writeFile(join(temp,'deployment.json'), JSON.stringify({ revision: platform.build_id, site }), options);
    await writeFile(join(temp,'workbench.json'), JSON.stringify({ access: { organizationId: scope.organizationId }, platform }), options);
    await writeFile(join(temp,'broker.key'), randomBytes(32), options);
    await writeFile(join(temp,'trust.pem'), tls.cert, options);
    const receipt = await manageRunner(owner, 'runner-enroll-private', [scope.organizationId, scope.projectId,
      scope.executionTargetId, scope.poolId, epoch, '1', join(temp,'enrollment.json')], temp);
    const bytes = await file('enrollment.json');
    assert.equal(createHash('sha256').update(bytes).digest('hex'), receipt.enrollmentSha256);
    const registration = JSON.parse(bytes.toString('utf8'));
    assert.equal(registration.runnerId, receipt.runnerId);
    assert.equal(registration.platformOrigin, 'https://127.0.0.1:10092');
    assert.equal(registration.platformId, platform.platform_id);
    assert.equal(registration.platformEpoch, epoch);
    const enrollment = { request_id: randomUUID(), csr_pem: (await file('first.csr')).toString() };
    assert.equal((await post('heartbeats', { build_id: 'fixture', capacity: 1 })).status, 401);
    assert.equal((await post('enrollments', enrollment)).status, 401);
    assert.equal((await post('enrollments', { ...enrollment, csr_pem: 'invalid' }, undefined, registration.token)).status, 400);
    const first = await post('enrollments', enrollment, undefined, registration.token);
    assert.equal(first.status, 200, first.value.code); assert.equal(first.value.runner_id, registration.runnerId);
    assert.deepEqual(await post('enrollments', enrollment, undefined, registration.token), first);
    assert.equal((await post('enrollments', { ...enrollment, request_id: randomUUID() }, undefined, registration.token)).status, 403);
    const original = { cert: first.value.certificate_pem!, key: await file('first.key') };
    const build = { build_id: 'fixture', software_version: '0.1.0', component: 'runner', supported_contract_versions: ['0.1.0'] };
    const beat = { build_id: build.build_id, capacity: 1 };
    assert.equal((await post('handshakes', {...build,software_version:'0.1.2+release.3'}, original)).status,200);
    for (const software_version of ['0.0.9','0.1.1-rc.1','0.2.0','1.0.0']) {
      const refusal=await post('handshakes',{...build,software_version},original);
      assert.equal(refusal.status,409);
      assert.equal(refusal.value.code,'VERSION_INCOMPATIBLE');
      assert.equal((await post('heartbeats',beat,original)).status,409);
    }
    assert.equal((await post('handshakes', build, original)).status, 200);
    assert.equal((await post('heartbeats', beat, original)).status, 204);
    assert.equal((await post('heartbeats', { ...beat, capacity: 2 }, original)).status, 400);
    assert.equal((await post('handshakes', { ...build, supported_contract_versions: ['0.2.0'] }, original)).status, 409);
    assert.equal((await post('heartbeats', beat, original)).status, 409);
    assert.equal((await post('handshakes', build, original)).status,200);
    const path='assignments/'+randomUUID()+'/input';
    const lease={binding:{platform_epoch:epoch,lease_generation:1},build_id:build.build_id};
    const agent={...build,component:'execution_agent'};
    const adapter={...build,component:'adapter'};
    for (const endpoint of [path,path+'/'+randomUUID()]) {
      for (const proof of [{},{components:{agent,adapter}},{components:{agent:{...agent,software_version:'0.1.1'},
        adapter:{...adapter,supported_contract_versions:['0.2.0']}}}]) {
        const refusal=await post(endpoint,{...lease,...proof},original);
        assert.equal(refusal.value.code,'VERSION_INCOMPATIBLE');
      }
    }
    const rotation = { request_id: randomUUID(), csr_pem: (await file('second.csr')).toString() };
    const second = await post('certificates:rotate', rotation, original);
    assert.equal(second.status, 200, second.value.code);
    assert.deepEqual(await post('certificates:rotate', rotation, original), second);
    assert.equal((await post('handshakes', build, original)).status, 403);
    const current = { cert: second.value.certificate_pem!, key: await file('second.key') };
    assert.equal((await post('handshakes', build, current)).status, 200);
    const revoke = 'registrations/' + registration.runnerId + '/revoke';
    const coordinates = { organization_id: scope.organizationId, project_id: scope.projectId, execution_target_id: scope.executionTargetId, pool_id: scope.poolId, platform_epoch: epoch };
    assert.equal((await post(revoke, coordinates, current)).status, 403);
    const op = { cert: operator.certificatePem, key: await file('operator.key') };
    assert.equal((await post(revoke, { ...coordinates, pool_id: randomUUID() }, op)).status, 404);
    assert.equal((await post(revoke, coordinates, op)).status, 204);
    assert.equal((await post(revoke, coordinates, op)).status, 204);
    assert.equal((await post('heartbeats', beat, current)).status, 403);
    assert.equal((await post('certificates:rotate', rotation, original)).status, 403);
  } finally {
    await app?.close(); await Promise.all([...pools, admin].map(pool => pool.end()));
    await rm(temp, { recursive: true, force: true });
  }
});
