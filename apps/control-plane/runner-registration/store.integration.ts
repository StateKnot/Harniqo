import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Pool } from 'pg';
import { credential, handshake, heartbeat, mintEnrollment, revokeRunner } from './store.ts';

test('PostgreSQL scoped one-time enrollment, certificate rotation and revocation fence', { timeout: 20_000 }, async t => {
  const url = new URL(process.env.HARNIQO_TEST_POSTGRES_URL!);
  assert.equal(url.protocol, 'postgresql:');
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/harniqo_runner_store_test');
  const admin = new Pool({ connectionString: url.href, max: 1 });
  const pools: Pool[] = [];
  try {
    for (const role of ['harniqo_migrator','harniqo_runner_api','harniqo_runner_operator']) {
      const secret = randomBytes(28).toString('hex');
      await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${secret}'`);
      const serviceUrl = new URL(url.href);
      serviceUrl.username = role;
      serviceUrl.password = secret;
      pools.push(new Pool({connectionString: serviceUrl.href, max: 4, statement_timeout: 3000}));
    }
    const [owner, api, operator] = pools as [Pool, Pool, Pool];
    await admin.query('CREATE SCHEMA harniqo AUTHORIZATION harniqo_migrator');
    await owner.query('CREATE TABLE harniqo.workbench_project_budgets(organization_id uuid,project_id uuid,PRIMARY KEY(organization_id,project_id))');
    await owner.query(await readFile(new URL('../workbench-store/019-runner-registration.sql', import.meta.url),'utf8'));
    const scope = {organizationId: randomUUID(), projectId: randomUUID(), executionTargetId: randomUUID(), poolId: randomUUID(), platformEpoch: randomUUID()};
    const { platformEpoch: epoch } = scope;
    await owner.query('INSERT INTO harniqo.workbench_project_budgets VALUES ($1,$2)', [scope.organizationId,scope.projectId]);
    const registration = await mintEnrollment(owner,scope,2);
    const request = { request_id: randomUUID(), csr_pem: 'test CSR A' };
    const build = 'supervisor-1', policy = randomBytes(32).toString('hex');
    const first = randomBytes(32).toString('hex'), second = randomBytes(32).toString('hex');
    let signs = 0;
    const signer = (fp: string) => async (id: string) => {
      signs++;
      assert.equal(id,registration.runnerId);
      return { certificatePem: 'public-leaf-' + fp, fingerprint: fp, expiresAt: new Date(Date.now()+90_000) };
    };
    const authorize = (fp: string, expectedBuild = build, expectedPolicy = policy) => owner.query(
      'SELECT runner_id,capacity FROM harniqo.lock_runner($1,$2,$3,$4)',[fp,epoch,expectedBuild,expectedPolicy]);
    const unauthorized = {code:'RUNNER_UNAUTHORIZED'}, negotiate = {code:'RUNNER_HANDSHAKE_REQUIRED'};
    await t.test('only the enrollment receipt can be replayed; arbitrary service SQL and cross-epoch use are rejected', async () => {
      await assert.rejects(api.query('SELECT token_hash FROM harniqo.runner_registrations'),{code:'42501'});
      await assert.rejects(mintEnrollment(operator,scope,1),{code:'42501'});
      await assert.rejects(revokeRunner(api,registration.runnerId,scope),{code:'42501'});
      await assert.rejects(credential(api,'enroll',registration.token,randomUUID(),request,signer(first)),unauthorized);
      // Signer failure rolls back the claim and frees the bootstrap capability.
      await assert.rejects(credential(api,'enroll',registration.token,epoch,request,async () => { throw new Error('unavailable'); }), /unavailable/);
      const [a,b] = await Promise.all(Array.from({length:2},()=>credential(api,'enroll',registration.token,epoch,request,signer(first))));
      assert.deepEqual(a,b);
      assert.equal(a!.runner_id,registration.runnerId);
      assert.equal(signs,1);
      for (const changed of [{...request,request_id:randomUUID()},{...request,csr_pem:'another key'}]) {
        await assert.rejects(credential(api,'enroll',registration.token,epoch,changed,signer(first)),unauthorized);
      }
      assert.equal(signs,1);
    });
    await t.test('exact negotiated build, compatibility policy, fresh heartbeat and operator capacity bound placement', async () => {
      await assert.rejects(heartbeat(api,first,epoch,build,policy,1),negotiate);
      await handshake(api,first,epoch,build,policy);
      await assert.rejects(authorize(first),{code:'55000'});
      await assert.rejects(heartbeat(api,first,epoch,build,policy,3),{code:'INVALID_CAPACITY'});
      await heartbeat(api,first,epoch,build,policy,0);
      assert.equal((await authorize(first)).rows[0].capacity,0);
      await heartbeat(api,first,epoch,build,policy,2);
      const available = (pool: string) => owner.query('SELECT * FROM harniqo.available_runner_capacity($1,$2,$3,$4,$5,$6)',
        [scope.organizationId,scope.projectId,scope.executionTargetId,pool,epoch,policy]);
      assert.equal((await available(scope.poolId)).rows[0].capacity,2);
      assert.equal((await available(randomUUID())).rowCount,0);
      await assert.rejects(authorize(first,'different'),{code:'55000'});
      await assert.rejects(authorize(first,build,randomBytes(32).toString('hex')),{code:'55000'});
      await handshake(api,first,epoch,build,policy,false);
      await assert.rejects(heartbeat(api,first,epoch,build,policy,1),negotiate);
      await handshake(api,first,epoch,build,policy);
      await heartbeat(api,first,epoch,build,policy,1);
      await owner.query("UPDATE harniqo.runner_registrations SET heartbeat_until=clock_timestamp()-interval '1 second' WHERE runner_id=$1",[registration.runnerId]);
      assert.equal((await available(scope.poolId)).rowCount,0);
      await assert.rejects(authorize(first),{code:'55000'});
    });
    await t.test('rotated certificate retains identity, requires fresh negotiation and supersedes old proof', async () => {
      const rotation = {request_id:randomUUID(),csr_pem:'test CSR B'};
      const a = await credential(api,'rotate',first,epoch,rotation,signer(second));
      assert.equal(a.runner_id,registration.runnerId);
      assert.deepEqual(await credential(api,'rotate',first,epoch,rotation,signer(second)),a);
      await assert.rejects(credential(api,'rotate',first,epoch,{...rotation,csr_pem:'other key'},signer(second)),unauthorized);
      await assert.rejects(credential(api,'enroll',registration.token,epoch,request,signer(first)),unauthorized);
      await assert.rejects(handshake(api,first,epoch,build,policy),unauthorized);
      await assert.rejects(heartbeat(api,second,epoch,build,policy,2),negotiate);
      await handshake(api,second,epoch,build,policy);
      await heartbeat(api,second,epoch,build,policy,1);
      assert.equal(signs,2);
    });
    await t.test('dispatch lock serializes with scoped operator revoke, then all operational proofs are invalid', async () => {
      assert.equal(await revokeRunner(operator,registration.runnerId,{...scope,poolId:randomUUID()}),false);
      const lock = await owner.connect();
      try {
        await lock.query('BEGIN');
        assert.equal((await lock.query('SELECT runner_id FROM harniqo.lock_runner($1,$2,$3,$4)',[second,epoch,build,policy])).rows[0].runner_id,registration.runnerId);
        const competing = await operator.connect();
        try {
          await competing.query("SET lock_timeout='100ms'");
          await assert.rejects(revokeRunner(competing,registration.runnerId,scope),{code:'55P03'});
        } finally { competing.release(); }
      } finally { await lock.query('ROLLBACK'); lock.release(); }
      assert.equal(await revokeRunner(operator,registration.runnerId,scope),true);
      assert.equal(await revokeRunner(operator,registration.runnerId,scope),true);
      await assert.rejects(authorize(second),{code:'28000'});
      await assert.rejects(handshake(api,second,epoch,build,policy),unauthorized);
      await assert.rejects(heartbeat(api,second,epoch,build,policy,1),unauthorized);
      await assert.rejects(credential(api,'rotate',second,epoch,{request_id:randomUUID(),csr_pem:'test C'},signer(first)),unauthorized);
    });
    await t.test('expired or revoked unused bootstrap credentials cannot be exchanged', async () => {
      const unused = await mintEnrollment(owner,scope,1);
      await owner.query("UPDATE harniqo.runner_registrations SET token_expires_at=clock_timestamp()-interval '1 second' WHERE runner_id=$1",[unused.runnerId]);
      await assert.rejects(credential(api,'enroll',unused.token,epoch,request,signer(first)),unauthorized);
      const revoked = await mintEnrollment(owner,scope,1);
      assert.equal(await revokeRunner(operator,revoked.runnerId,scope),true);
      await assert.rejects(credential(api,'enroll',revoked.token,epoch,request,signer(first)),unauthorized);
      assert.equal(signs,2);
    });
  } finally {
    await Promise.all(pools.map(p=>p.end()));
    await admin.end();
  }
});
