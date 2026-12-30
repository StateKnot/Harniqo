import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import { createServer as createS3Fixture, request as forward } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { test } from 'node:test';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import { applySchema } from './release-schema.ts';
import { HermesAdapter } from '@harniqo/hermes-adapter';
import { createDockerHermesAuthority } from '../runner/hermes-connector/docker-authority.ts';
import { createControlPlane } from './discovery.ts';
import { initializeConnectorState, openHermesConnector } from '../runner/hermes-connector/index.ts';
import type { HermesConnector, HermesConnectorOptions } from '../runner/hermes-connector/index.ts';
import { loadHermesWorker } from './hermes-worker-runtime.ts';
import { loadWorkbench } from './workbench-runtime.ts';
import { downloadProbe } from './workbench-assets/download.integration.ts';
import { reconcileAssets } from './workbench-assets/lifecycle.ts';
import { operate } from './workbench-assets/operations.ts';
import { openEventProbe, verifyStreamShutdown } from './workbench-stream.integration.ts';
import { verifyRunUsage } from './workbench-usage/usage.integration.ts';
import { verifyConnectionScope } from './workbench-store/connection-scope.integration.ts';
import { verifyTrialReviews } from './workbench-store/trial-reviews.integration.ts';
import { verifySupervisorHttp } from './runner-registration/supervisor-http.integration.ts';
import { verifyManagedPreparationHttp } from './workbench-worker/preparation-http.integration.ts';
import { registerFixture } from './workbench-store/runtime-catalog.integration.ts';
import { verifyRuntimeRun } from './workbench-worker/verify-runtime-run.ts';
import { verifyOctop } from './workbench-worker/octop.integration.ts';
import { assignHermesJob } from './workbench-execution/index.ts';
import { verifyPluginTrials,type MixedDesktopPhase } from './workbench-store/plugin-trials.integration.ts';
import { verifyOpenCode } from './workbench-worker/opencode.integration.ts';
import { verifyOpenClaw } from './workbench-worker/openclaw.integration.ts';
import { verifyConfigurationHttp } from './workbench-store/configuration-http.integration.ts';
import { verifyAdmissionHttp } from './workbench-store/deployment-admission.integration.ts';

const host = '127.0.0.1';
const issuer = 'https://127.0.0.1:10074';
const origin = 'https://127.0.0.1:10073';
const audience = 'harniqo-workbench';
const desktopClientId = 'harniqo-desktop';
const liveCredentials = process.env.HARNIQO_LIVE_HERMES_CREDENTIAL_DIRECTORY;

function database(url: URL, max = 2) {
  return new Kysely<unknown>({ dialect: new PostgresDialect({ pool: new Pool({ connectionString: url.href, max }) }) });
}

async function removeDisposableRuntime(directory: string): Promise<void> {
  const restoreDirectories = async (path: string): Promise<void> => {
    const stat = await lstat(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return;
    if (stat.uid !== process.getuid?.()) throw new Error('disposable_runtime_owner_mismatch');
    await chmod(path, 0o700);
    for (const item of await readdir(path, { withFileTypes: true })) {
      if (item.isDirectory()) await restoreDirectories(join(path, item.name));
    }
  };
  await restoreDirectories(directory);
  await rm(directory, { force: true, recursive: true });
}

const recoveryRoot = process.env.HARNIQO_TEST_STORAGE_POINT;
const apiCrash = process.env.HARNIQO_TEST_API_CRASH === '1';
if (apiCrash) assert.ok(!liveCredentials && !recoveryRoot && process.env.HARNIQO_TEST_DESKTOP_RECOVERY !== '1');
const longStream = process.env.HARNIQO_TEST_LONG_STREAM==='1';
if(longStream) assert.ok(!liveCredentials && !recoveryRoot && process.env.HARNIQO_TEST_DESKTOP_RECOVERY==='1');
const installedPair=Boolean(process.env.HARNIQO_TEST_MIXED_APP);
if(installedPair) assert.ok(!longStream && !liveCredentials && !apiCrash && !recoveryRoot &&
  process.env.HARNIQO_TEST_DESKTOP_RECOVERY!=='1' && process.env.HARNIQO_TEST_EXTERNAL_SESSION==='1');
const routeTimeout = installedPair ? 360_000 : longStream ? 180_000 : 120_000;
const mixedTimeout = 30_000;
const suiteTimeout = routeTimeout * (installedPair || liveCredentials || recoveryRoot ? 1 : 3) + mixedTimeout;
test(recoveryRoot ? 'Create an offline recovery point from an HTTPS file task with real SeaweedFS'
  : 'HTTPS workbench authenticates a JWT and accepts an authorized Run with its queue and budget', { timeout: suiteTimeout }, async t => {
  const adminUrl = new URL(process.env.HARNIQO_TEST_POSTGRES_URL!);
  if (recoveryRoot) {
    assert.ok(!liveCredentials && isAbsolute(recoveryRoot));
    assert.equal(adminUrl.port,'10092');
    const root = await lstat(recoveryRoot);
    assert.ok(root.isDirectory() && !(root.mode & 0o077) && root.uid===process.getuid?.());
  }
  assert.equal(adminUrl.protocol, 'postgresql:');
  assert.equal(adminUrl.hostname, host);
  assert.equal(adminUrl.pathname, '/harniqo_workbench_route_test');
  assert.equal(adminUrl.search, '');
  const temp = await realpath(await mkdtemp(join(tmpdir(), 'harniqo-workbench-routes-')));
  const roles = ['harniqo_migrator', 'harniqo_control', 'harniqo_worker', 'harniqo_provisioner', 'harniqo_runner_api', 'harniqo_runner_operator', 'harniqo_model_gateway'].map(name => {
    const url = new URL(adminUrl.href);
    url.username = name;
    url.password = randomBytes(32).toString('hex');
    return url;
  });
  const [ownerUrl, runtimeUrl, workerUrl, provisionerUrl, runnerUrl, operatorUrl, gatewayUrl] = roles as [URL, URL, URL, URL, URL, URL, URL];
  const admin = database(adminUrl);
  const owner = database(ownerUrl);
  const organizationId = randomUUID();
  const projectId = randomUUID();
  const workspaceId = randomUUID();
  const sessionId = randomUUID();
  const principalId = randomUUID();
  const otherPrincipalId = randomUUID();
  const siblingProject = randomUUID();
  const siblingMember = randomUUID();
  const foreignOrg = randomUUID();
  const foreignMember = randomUUID();
  const executionId = randomUUID();
  const runtimeInstanceId = randomUUID();
  const harnessReleaseId = randomUUID();
  const submission = {
    deployment_revision_id: randomUUID(), configuration_revision_id: randomUUID(),
    input_snapshot_id: randomUUID() as string, budget_policy_id: randomUUID(),
    prompt: liveCredentials ? '只回复 HARNIQO_WORKBENCH_LIVE_OK，不使用任何工具。' : 'qualification command',
    required_capabilities: ['clarification'],
  };
  const projectPath = `/v1/organizations/${organizationId}/projects/${projectId}`;
  const sessionPath = `${projectPath}/sessions/${sessionId}`;
  const ca = getCACertificates();
  let provider: ReturnType<typeof createServer> | undefined;
  let workbench: Awaited<ReturnType<typeof loadWorkbench>> | undefined;
  let server: ReturnType<typeof createControlPlane> | undefined;
  let backgroundWorker: Awaited<ReturnType<typeof loadHermesWorker>> | undefined;
  let workerProcess: ChildProcess | undefined;
  let apiProcess: ChildProcess | undefined;
  let outputTool: ChildProcess | undefined;
  const stopChild = async (child: ChildProcess | undefined, signal: NodeJS.Signals) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
    child.kill(signal);
    try { await exited; }
    catch { child.kill('SIGKILL'); await once(child, 'exit', { signal: AbortSignal.timeout(3000) }); }
  };
  const stopWorkerProcess = (signal: NodeJS.Signals = 'SIGTERM') => stopChild(workerProcess, signal);
  let connector: HermesConnector | undefined;
  let liveContainer: string | undefined;
  let requestedModel: string | undefined;
  let storage: ReturnType<typeof createS3Fixture> | undefined;
  const originalPlatformFile = process.env.HARNIQO_WORKBENCH_FILE;
  const originalAssetsFile = process.env.HARNIQO_ASSETS_FILE;
  const originalHarbor=[process.env.HARNIQO_HARBOR_PYTHON,process.env.HARNIQO_HARBOR_SCRATCH] as const;
  const assetsFile = join(temp, 'assets.json');
  const inputBytes = Buffer.from('frozen input for the same native attempt');
  const outputBytes = Buffer.from('verified downloadable output');
  const downloads = downloadProbe(outputBytes);
  const workspaceDirectory = join(temp, 'file-workspace');
  const objectData = new Map<string, Buffer>();
  let artifactPuts=0;
  let inputFileId: string | undefined;
  let artifactId: string | undefined;
  let artifactWritten: (() => void) | undefined;
  const artifactPutPending = new Promise<void>(resolve => { artifactWritten = resolve; });
  let writerStopped = false;
  let executionExpired = false;
  let authorizeCallsAfterExpiry = 0;
  let recoveredAttemptId: string | undefined;
  // These scenarios share one disposable cluster. Only register the next
  // phase once its prerequisites have passed. Keep real leases, request
  // deadlines and in-process timing assertions independent of test startup.
  let managed: (() => Promise<void>) | undefined;
  let nativeAdapters: (() => Promise<void>) | undefined;
  let mixed: (() => Promise<void>) | undefined;
  let shutdown: (() => Promise<void>) | undefined;
  async function routes() {
    for (const role of roles) {
      await sql`CREATE ROLE ${sql.id(role.username)} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD ${sql.lit(role.password)}`.execute(admin);
    }
    await sql`GRANT CREATE ON DATABASE harniqo_workbench_route_test TO harniqo_migrator`.execute(admin);
    const migrationPool = new Pool({connectionString:ownerUrl.href,max:1});
    const migrator = await migrationPool.connect();
    try {
      await migrator.query('BEGIN');
      await applySchema(migrator,()=>{});
      await migrator.query('COMMIT');
    } finally {
      migrator.release(true);
      await migrationPool.end();
    }
    const epoch = randomUUID();
    await owner.transaction().execute(async tx => {
      await sql`INSERT INTO harniqo.project_memberships VALUES (${organizationId}, ${projectId}, ${principalId}, true, true),
        (${organizationId}, ${projectId}, ${otherPrincipalId}, true, false),
        (${organizationId}, ${siblingProject}, ${siblingMember}, true, true),
        (${foreignOrg}, ${projectId}, ${foreignMember}, true, true)`.execute(tx);
      await sql`INSERT INTO harniqo.external_identities (issuer, subject, organization_id, principal_id)
        VALUES (${issuer}, 'authorized', ${organizationId}, ${principalId}),
          (${issuer}, 'other-principal', ${organizationId}, ${otherPrincipalId}),
          (${issuer}, 'sibling-project', ${organizationId}, ${siblingMember}),
          (${issuer}, 'foreign-org', ${foreignOrg}, ${foreignMember}),
          (${issuer}, 'no-project', ${organizationId}, ${randomUUID()})`.execute(tx);
      await sql`INSERT INTO harniqo.run_targets (
        organization_id, project_id, principal_id, session_id, workspace_id, deployment_id, deployment_name,
        deployment_revision_id, configuration_revision_id, input_snapshot_id, budget_policy_id, execution_target_id
      ) VALUES (${organizationId}, ${projectId}, ${principalId}, ${sessionId}, ${workspaceId}, ${randomUUID()}, 'Hermes fixture',
        ${submission.deployment_revision_id}, ${submission.configuration_revision_id}, ${submission.input_snapshot_id},
        ${submission.budget_policy_id}, ${executionId})`.execute(tx);
      await sql`INSERT INTO harniqo.hermes_execution_bindings (
        organization_id, project_id, principal_id, execution_target_id, deployment_revision_id,
        workspace_id, runtime_instance_id, harness_release_id, platform_epoch, instance_generation, enabled, ready_until
      ) VALUES (${organizationId}, ${projectId}, ${principalId}, ${executionId}, ${submission.deployment_revision_id},
        ${workspaceId}, ${runtimeInstanceId}, ${harnessReleaseId}, ${epoch}, 1, true, now() + interval '120 seconds')`.execute(tx);
      await sql`INSERT INTO harniqo.workbench_organization_budgets (organization_id, run_limit, concurrent_limit)
        VALUES (${organizationId}, 1, 1)`.execute(tx);
      await sql`INSERT INTO harniqo.workbench_project_budgets (organization_id, project_id, budget_policy_id, run_limit, concurrent_limit)
        VALUES (${organizationId}, ${projectId}, ${submission.budget_policy_id}, 1, 1)`.execute(tx);
    });
    const keyPath = join(temp, 'key.pem');
    const certPath = join(temp, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=harniqo-workbench-test',
      '-addext', 'subjectAltName=IP:127.0.0.1,DNS:provider.test,DNS:localhost'], { stdio: 'ignore', timeout: 5000 });
    const tls = { key: await readFile(keyPath), cert: await readFile(certPath) };
    setDefaultCACertificates([...ca, tls.cert]);
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const identityKey = { ...await exportJWK(publicKey), kid: 'fixture', use: 'sig', alg: 'RS256' };
    const memberKv=new Map<string,{version:number;data:object}>();
    const revoked:string[]=[];
    provider = createServer(tls, (req, res) => {
      if(req.url==='/token' || req.url==='/revoke' || req.url?.startsWith('/v1/secret/data/harniqo/mcp/')){
        const path=req.url;
        let raw='';
        req.on('data',chunk=>{raw+=chunk;});
        req.on('end',()=>{
          res.setHeader('content-type','application/json');
          if(path==='/token' || path==='/revoke') {
            const form=new URLSearchParams(raw);
            if(req.headers.authorization || form.get('client_id')!=='member'){res.writeHead(400).end();return;}
            if(path==='/revoke'){revoked.push(form.get('token')!);res.writeHead(200).end();return;}
            if(form.get('code')!=='consent-ok' || form.get('resource')!=='https://localhost:10074/tool'
              || !form.get('redirect_uri')?.startsWith('http://127.0.0.1:10078/oauth/mcp/')){res.writeHead(400).end();return;}
            res.end(JSON.stringify({token_type:'Bearer',access_token:'test-access',refresh_token:'test-renew',expires_in:900,scope:'reports.read'}));return;
          }
          if(req.headers.authorization!=='Bearer private-fixture'){res.writeHead(403).end();return;}
          const saved=memberKv.get(path);
          if(req.method==='GET'){
            if(!saved){res.writeHead(404).end();return;}
            res.end(JSON.stringify({data:{data:saved.data,metadata:{version:saved.version}}}));return;
          }
          const {options,data}=JSON.parse(raw);
          if(options.cas!==(saved?.version??0)){res.writeHead(400).end();return;}
          const version=options.cas+1;
          memberKv.set(path,{version,data});res.end(JSON.stringify({data:{version}}));
        });
        return;
      }
      if (req.url==='/v1/chat/completions' && req.method==='POST') {
        let raw='';
        req.on('data',chunk=>{raw+=chunk;});
        req.on('end',()=>{
          if (!['Bearer model-fixture','Bearer alias-fixture'].includes(req.headers.authorization ?? '')) { res.writeHead(401).end(); return; }
          const payload=JSON.parse(raw);
          if (payload.max_tokens!==16 || payload.messages[0].content!=='Reply with OK.' || payload.stream!==false) {
            res.writeHead(400).end(); return;
          }
          res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({model:req.headers.authorization==='Bearer alias-fixture'?'other/model':payload.model,
            choices:[{message:{role:'assistant',content:'OK'}}]}));
        });
        return;
      }
      if (req.url !== '/jwks') { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ keys: [identityKey] }));
    });
    await new Promise<void>((resolve, reject) => {
      provider!.once('error', reject);
      provider!.listen(10074, host, resolve);
    });
    const configPath = join(temp, 'workbench.json');
    process.env.HARNIQO_WORKBENCH_FILE = configPath;
    const urlPath = join(temp, 'database-url');
    const discovery = { issuer, client_id: desktopClientId, required_scopes: ['openid', 'profile'], authorization_code_pkce_required: true };
    const unsafeDatabaseUrl = new URL(runtimeUrl);
    unsafeDatabaseUrl.search = '?sslmode=verify-full&sslmode=disable';
    await writeFile(urlPath, unsafeDatabaseUrl.href, { mode: 0o600 });
    await writeFile(configPath, JSON.stringify({
      access: { organizationId, issuer, jwksUri: issuer + '/jwks', audience, desktopClientId, accessTokenProfile: 'keycloak', algorithm: 'RS256' },
      platform: { platform_id: randomUUID(), platform_epoch: epoch, build_id: recoveryRoot ? 'b'.repeat(40) : 'qualification', software_version: '0.1.0',
        selected_contract_version: '0.1.0', supported_contract_versions: ['0.1.0'], feature_flags: [],
        minimum_component_versions: { desktop: '0.1.0', runner: '0.1.0', execution_agent: '0.1.0' } },
    }));
    await assert.rejects(loadWorkbench(discovery, configPath, urlPath), /invalid_workbench_database_options/u);
    await writeFile(urlPath, runtimeUrl.href);
    if (!liveCredentials) {
      const real = recoveryRoot ? JSON.parse(await readFile(join(recoveryRoot,'assets.json'),'utf8')) : undefined;
      if (recoveryRoot) {
        assert.equal(real.endpoint,'http://127.0.0.1:10095');
        assert.equal(real.bucket,'harniqo-test');
      }
      storage = createS3Fixture(async (request, response) => {
        if (!request.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ')) { response.writeHead(403).end(); return; }
        const path = new URL(request.url!, 'http://127.0.0.1:10089').pathname;
        if (real) {
          // Keep the signed Host and all object bytes intact. Withhold the first
          // artifact ACK only after the real service has accepted that PUT.
          const artifactPut = request.method==='PUT' &&
            request.headers['x-amz-content-sha256']===createHash('sha256').update(outputBytes).digest('hex');
          const withhold = artifactPut && ++artifactPuts===1;
          const upstream = forward({host,port:10095,method:request.method,path:request.url,headers:request.headers}, result=>{
            result.once('error',()=>response.destroy());
            if (withhold && result.statusCode===200) {
              result.once('end',()=>artifactWritten!());
              result.resume();
              return;
            }
            if (request.method === 'GET' && result.statusCode === 200 && downloads.active()) {
              const data: Buffer[] = [];
              result.on('data', chunk => data.push(chunk));
              result.once('end', () => downloads.send(response, Buffer.concat(data)));
              return;
            }
            response.writeHead(result.statusCode!,result.headers);
            result.pipe(response);
          });
          upstream.once('error',()=>response.destroy());
          request.once('aborted',()=>upstream.destroy());
          request.pipe(upstream);
          return;
        }
        if (request.method === 'PUT') {
          if (objectData.has(path)) { response.writeHead(412).end(); return; }
          const chunks: Buffer[] = [];
          for await (const chunk of request) chunks.push(Buffer.from(chunk));
          const stored=Buffer.concat(chunks);
          if(stored.equals(outputBytes)) artifactPuts++;
          objectData.set(path, stored);
          if (stored.equals(outputBytes) && artifactPuts === 1) {
            // Actual bytes exist, but the Worker cannot advance to DB publication
            // before this response. SIGKILL bypasses its finally/claim release.
            artifactWritten!();
            return;
          }
          response.writeHead(200, {etag:'"fixture"'}).end();
        } else if (request.method === 'GET' && objectData.has(path)) {
          const bytes=objectData.get(path)!;
          if (downloads.active()) return downloads.send(response, bytes);
          response.writeHead(200, {'content-type':'application/octet-stream','content-length':bytes.length}).end(bytes);
        } else if (request.method === 'DELETE') { objectData.delete(path); response.writeHead(204).end(); }
        else response.writeHead(404, {'content-type':'application/xml'}).end('<Error><Code>NoSuchKey</Code></Error>');
      });
      await new Promise<void>(resolve => storage!.listen(10089,host,resolve));
      await writeFile(assetsFile, JSON.stringify({region:'us-east-1',bucket:'harniqo-test',
        accessKeyId:'fixture-access',secretAccessKey:'fixture-secret-for-local-test-only', ...real,
        endpoint:'http://127.0.0.1:10089'}), {mode:0o600});
      process.env.HARNIQO_ASSETS_FILE=assetsFile;
      await mkdir(workspaceDirectory,{mode:0o700});
    }
    if(!liveCredentials) {
      assert.ok(process.env.HARNIQO_TEST_HARBOR_PYTHON,'Set HARNIQO_TEST_HARBOR_PYTHON to the pinned Harbor environment');
      process.env.HARNIQO_HARBOR_PYTHON=process.env.HARNIQO_TEST_HARBOR_PYTHON;
      process.env.HARNIQO_HARBOR_SCRATCH=temp;
    }
    workbench = await loadWorkbench(discovery, configPath, urlPath, liveCredentials ? undefined : assetsFile,temp);
    assert.throws(() => createControlPlane(discovery, null, workbench), /workbench_tls_required/u);
    if (!liveCredentials) {
      assert.equal(await workbench.ready?.(),true);
      for (const mode of ['draining','sealed','accepting']) {
        await sql`UPDATE harniqo_deploy.intake SET mode=${mode} WHERE singleton`.execute(owner);
        assert.equal(await workbench.ready?.(),mode==='accepting');
      }
      const previewPath = join(temp,'preview-workbench.json');
      await writeFile(previewPath,JSON.stringify({...JSON.parse(await readFile(configPath,'utf8')),
        canaryMember:organizationId+'/'+principalId}),{mode:0o600});
      const preview = await loadWorkbench(discovery,previewPath,urlPath,assetsFile,temp);
      try { assert.equal(await preview.ready?.(),false); }
      finally { await preview.close?.(); }
      console.log(JSON.stringify({scope:'API readiness',queue:true,drain:true,sealed:true,reopen:true,preview:true}));
    }
    const diagnostics: Record<string,unknown>[] = [];
    const injectedId = randomUUID();
    workbench.writeDiagnostic = line => diagnostics.push(JSON.parse(line));
    server = createControlPlane(discovery, tls, workbench);
    // AC-04: lose the HTTPS reply only after acceptRun has committed.
    const submissionCounts=async()=> (await sql<{commands:number;runs:number;events:number;jobs:number;holds:number}>`SELECT
        (SELECT count(*) FROM harniqo.commands WHERE operation='submit_run')::int AS commands,
        (SELECT count(*) FROM harniqo.runs)::int AS runs,
        (SELECT count(*) FROM harniqo.run_events)::int AS events,
        (SELECT count(*) FROM harniqo_queue.job)::int AS jobs,
        (SELECT count(*) FROM harniqo.workbench_budget_reservations)::int AS holds`.execute(owner)).rows[0];
    let dropSubmission: string | undefined;
    const disconnectTest = !liveCredentials && !recoveryRoot && process.env.HARNIQO_TEST_DESKTOP_RECOVERY==='1';
    const beforeRetry:unknown[]=[];
    if (!liveCredentials) server.addHook('onSend', async (request, reply, payload) => {
      if(disconnectTest && dropSubmission && request.headers['idempotency-key']===dropSubmission) {
        if(request.url===sessionPath+'/runs' && reply.statusCode!==202) {
          const {code,retry_class}=JSON.parse(String(payload));
          beforeRetry.push({status:reply.statusCode,code,retry_class,...await submissionCounts()});
        } else if(request.url===sessionPath+'/run-submissions:lookup') {
          beforeRetry.push({lookup:reply.statusCode});
        }
      }
      if (dropSubmission && request.headers['idempotency-key'] === dropSubmission && reply.statusCode === 202) {
        dropSubmission = undefined;
        reply.hijack();
        reply.raw.destroy();
      }
      return payload;
    });
    await server.listen({ host, port: 10073 });
    const binding = {
      organizationId, projectId, principalId, executionTargetId: executionId, workspaceId,
      deploymentRevisionId: submission.deployment_revision_id, configurationRevisionId: submission.configuration_revision_id,
      inputSnapshotId: submission.input_snapshot_id, budgetPolicyId: submission.budget_policy_id,
      runtimeInstanceId, harnessReleaseId, platformEpoch: epoch, instanceGeneration: 1,
    };
    const stateDirectory = join(temp, 'connector-state');
    await mkdir(stateDirectory, { mode: 0o700 });
    initializeConnectorState(stateDirectory);
    let starts = 0;
    let question: import('@harniqo/hermes-adapter').HermesQuestion | undefined = {
      promptId: randomBytes(16).toString('hex'), generation: 1, question: '选择格式', choices: ['PDF','文本'], multiple: true };
    let waiting: import('@harniqo/hermes-adapter').HermesApproval | undefined;
    const deliveries: string[] = [];
    const nativeRunId = 'run_' + randomBytes(16).toString('hex');
    const fixtureReply = liveCredentials ? 'HARNIQO_WORKBENCH_LIVE_OK' : 'Reply from the controlled execution fixture.';
    const hermesToken = randomBytes(32).toString('hex');
    const native = new HermesAdapter({ origin: 'http://127.0.0.1:10010', token: hermesToken });
    let toolEvents: AsyncIterator<string>;
    async function readPrompt(session: string) {
      assert.equal((await toolEvents.next()).value, 'waiting');
      const run = await native.inspect(nativeRunId, session);
      assert.ok(run.status === 'waiting_for_approval' && run.approval);
      return run.approval;
    }
    const imageId = process.env.HARNIQO_LIVE_HERMES_IMAGE;
    if (liveCredentials) {
      assert.equal(process.platform, 'linux');
      assert.match(imageId ?? '', /^sha256:[0-9a-f]{64}$/u);
      assert.ok(isAbsolute(liveCredentials));
      const modelConfig = JSON.parse(await readFile(join(liveCredentials, 'model.json'), 'utf8')) as { model?: unknown };
      assert.equal(typeof modelConfig.model, 'string');
      requestedModel = modelConfig.model as string;
      await mkdir(join(temp, 'hermes-home'), { mode: 0o700 });
      await mkdir(join(temp, 'hermes-workspace'), { mode: 0o700 });
      await writeFile(join(temp, 'hermes-token'), hermesToken, { mode: 0o600 });
      liveContainer = execFileSync('docker', [
        'run', '-d', '--pull', 'never', '--user', process.getuid!() + ':' + process.getgid!(),
        '--init', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
        '--pids-limit', '128', '--memory', '4g', '--cpus', '2',
        '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=256m,mode=1777', '--publish', '127.0.0.1:10010:8642',
        '--label', 'org.harniqo.organization-id=' + organizationId,
        '--label', 'org.harniqo.project-id=' + projectId,
        '--label', 'org.harniqo.workspace-id=' + workspaceId,
        '--label', 'org.harniqo.runtime-instance-id=' + runtimeInstanceId,
        '--mount', 'type=bind,src=' + join(temp, 'hermes-home') + ',dst=/data/hermes',
        '--mount', 'type=bind,src=' + join(temp, 'hermes-workspace') + ',dst=/data/workspace',
        '--mount', 'type=bind,src=' + liveCredentials + '/model.json,dst=/run/config/model.json,readonly',
        '--mount', 'type=bind,src=' + liveCredentials + '/model-api-key,dst=/run/secrets/model-api-key,readonly',
        '--mount', 'type=bind,src=' + join(temp, 'hermes-token') + ',dst=/run/secrets/api-token,readonly',
        imageId!,
      ], { encoding: 'utf8', timeout: 15_000 }).trim();
      assert.match(liveContainer, /^[0-9a-f]{64}$/u);
      const startupDeadline = Date.now() + 30_000;
      for (;;) {
        const healthy = await fetch('http://127.0.0.1:10010/health', { signal: AbortSignal.timeout(1000) })
          .then(response => response.ok).catch(() => false);
        if (healthy) break;
        assert.ok(Date.now() < startupDeadline, 'pinned Hermes must become healthy');
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    }
    let containerAuthority: ReturnType<typeof createDockerHermesAuthority> | undefined;
    const connectorOptions: HermesConnectorOptions = {
      tls: { ...tls, ca: tls.cert }, binding, stateDirectory,
      ...(!liveCredentials ? {workspaceDirectory} : {}),
      controllerFingerprint256: new X509Certificate(tls.cert).fingerprint256,
      authority: liveCredentials ? {
        async ready() {
          const running = execFileSync('docker', ['container', 'inspect', '--format', '{{.State.Running}}', liveContainer!],
            { encoding: 'utf8', timeout: 5000 }).trim();
          return running === 'true';
        },
        async authorize(identity, signal) {
          containerAuthority ??= createDockerHermesAuthority({ assignment: identity, expiresAt: Date.now() + 110_000,
            containerId: liveContainer!, imageId: imageId!, nativeOrigin: 'http://127.0.0.1:10010', nativeToken: hermesToken,
            deadlineDirectory: stateDirectory });
          return containerAuthority.authorize(identity, signal);
        },
        async hasNativeSession(identity, signal) { return containerAuthority!.hasNativeSession(identity, signal); },
        async confirmTerminal(identity, id, signal) { return containerAuthority!.confirmTerminal(identity, id, signal); },
        async authorizeStop(identity, signal) { return containerAuthority?.authorizeStop?.(identity, signal) ?? null; },
        async requestStop(identity, id, signal) { return containerAuthority?.requestStop?.(identity, id, signal) ?? null; },
      } : {
        async ready() { return !executionExpired; },
        async authorize() {
          if (executionExpired) { authorizeCallsAfterExpiry++; return null; }
          return { expiresAt: Date.now() + 30_000 };
        },
        async authorizeStop() { return { expiresAt: Date.now() + 30_000 }; },
        async authorizeInteraction() { return executionExpired ? null : { expiresAt: Date.now() + 30_000 }; },
        async hasNativeSession() { return true; },
        async confirmTerminal(_assignment, id) {
          assert.equal(id, nativeRunId); writerStopped = true;
          return { nativeRunId: id, writerExited: true };
        },
        async requestStop(_assignment, id) {
          assert.equal(id, nativeRunId); writerStopped = true;
          return { nativeRunId: id, writerExited: true };
        },
      },
      hermes: liveCredentials ? native : {
        async attach(nativeSessionId) { assert.equal(writerStopped, false); return { nativeSessionId }; },
        async start(input) {
          assert.equal(writerStopped, false, 'recovery must not start the stopped writer');
          assert.ok(input.text.startsWith(submission.prompt));
          const directories=(await readdir(workspaceDirectory)).filter(name=>name.startsWith('harniqo-run-'));
          assert.equal(directories.length,1);
          const root=join(workspaceDirectory,directories[0]!);
          const manifest=JSON.parse(await readFile(join(root,'manifest.json'),'utf8')) as {
            snapshotId:string;files:{uploadId:string}[];assignment:{attemptId:string};
          };
          assert.equal(manifest.snapshotId,submission.input_snapshot_id);
          assert.equal(manifest.files.length,1);
          assert.deepEqual(await readFile(join(root,'inputs',manifest.files[0]!.uploadId)),inputBytes);
          const attemptId = manifest.assignment.attemptId;
          // Keep the upstream gateway controlled but run the actual registered file
          // tool against the connector's sealed Attempt. Never fabricate a write.
          const script = fileURLToPath(new URL('../../scripts/qualification/workbench_output_fixture.py', import.meta.url));
          const child = spawn(process.env.HARNIQO_TEST_HARBOR_PYTHON!, ['-I', '-B', script], {
            stdio: ['pipe','pipe','inherit'], timeout: 100_000, env: { PATH: process.env.PATH },
          });
          outputTool = child;
          toolEvents = createInterface({input:child.stdout})[Symbol.asyncIterator]();
          child.stdin.end(JSON.stringify({workspace:workspaceDirectory, attempt:attemptId, run:nativeRunId,
            session:input.nativeSessionId, token:hermesToken, content:outputBytes.toString()}));
          waiting = await readPrompt(input.nativeSessionId);
          starts++;
          return { nativeRunId, replayed: false };
        },
        async respondApproval(id, session, current, decision, expiresAtMs, signal) {
          assert.equal(id, nativeRunId);
          assert.deepEqual(current, waiting);
          const root = join(workspaceDirectory, 'harniqo-run-' + current.attemptId, 'outputs');
          assert.deepEqual(await readdir(root), []);
          const receipt = await native.respondApproval(id, session, current, decision, expiresAtMs, signal);
          deliveries.push(decision);
          if (decision === 'deny') {
            waiting = await readPrompt(session);
            await assert.rejects(native.respondApproval(id, session, current, 'allow', Date.now() + 5000),
              {code:'conflict'});
            await assert.rejects(native.respondApproval(id, session, waiting, 'allow', Date.now() - 1),
              {code:'invalid_input'});
            assert.deepEqual(await readdir(root), []);
          } else {
            assert.equal((await toolEvents.next()).value, 'written');
            assert.equal((await readdir(root)).length, 2);
            waiting = undefined;
          }
          return receipt;
        },
        async answerQuestion(id, _session, prompt, answer) {
          assert.equal(id,nativeRunId);
          assert.deepEqual(prompt,question);
          assert.deepEqual(answer,['文本','PDF']);
          question=undefined;
          return {resolved:true};
        },
        async inspect(id, nativeSessionId) {
          if (question) return {nativeRunId:id,nativeSessionId,status:'running',question};
          assert.equal(writerStopped, false, 'stopped native API is unavailable; use its durable result');
          if (waiting) return { nativeRunId: id, nativeSessionId, status: 'waiting_for_approval', approval: waiting };
          return { nativeRunId: id, nativeSessionId, status: 'completed', output: fixtureReply };
        },
        async *followEvents(id, after) {
          assert.equal(id, nativeRunId);
          assert.equal(writerStopped, false);
          const events = [
            { run_id: id, seq: 0, event: 'message.delta', delta: 'Inspecting input' },
            { run_id: id, seq: 1, event: 'tool.started', tool_call_id: 'call_read', tool: 'read_file', preview: 'private' },
            { run_id: id, seq: 2, event: 'tool.completed', tool_call_id: 'call_read', error: false, duration: 0.05 },
          ];
          for (const event of events) if (event.seq > (after ?? -1)) yield event;
        },
        async readReply() { assert.equal(writerStopped, false); return fixtureReply; },
      },
    };
    connector = openHermesConnector(connectorOptions);
    await new Promise<void>((resolve, reject) => {
      connector!.server.once('error', reject);
      connector!.server.listen(10076, host, resolve);
    });
    const workerFile = join(temp, 'worker.json');
    const workerDatabase = join(temp, 'worker-database');
    await writeFile(workerDatabase, workerUrl.href, { mode: 0o600 });
    await writeFile(workerFile, JSON.stringify({
      targets: [{ binding, origin: 'https://127.0.0.1:10076', caFile: certPath, certFile: certPath, keyFile: keyPath }],
      concurrency: 1, pollIntervalMs: 100,
    }));
    const jwt = (sub: string, typ = 'Bearer', expires = longStream ? '3 minutes' : '2 minutes') => new SignJWT({ typ, azp: desktopClientId })
      .setProtectedHeader({ kid: 'fixture', alg: 'RS256', typ: 'JWT' })
      .setIssuer(issuer).setAudience(audience).setSubject(sub).setIssuedAt().setExpirationTime(expires).sign(privateKey);
    const bearer = await jwt('authorized');
    const denied = await jwt('no-project');
    const otherPrincipal = await jwt('other-principal');
    const http = (path: string, token?: string, input?: unknown, key?: string, base = origin) => fetch(base + path, {
      method: input === undefined ? 'GET' : path.endsWith('/admission') ? 'PUT' : 'POST',
      headers: {
        'x-request-id': injectedId, 'request-id': injectedId,
        ...(token && { authorization: 'Bearer ' + token }), ...(key && { 'idempotency-key': key }),
        ...(input !== undefined && { 'content-type': 'application/json' }),
      },
      ...(input !== undefined && { body: JSON.stringify(input) }),
      redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if(installedPair) {
      const {verifyInstalledPair}=await import('./workbench-access/installed-pair.integration.ts');
      return verifyInstalledPair(owner,{organizationId,principalId,epoch,ownerUrl,temp,certPath,keyPath,workerDatabase,
        bearer:await jwt('authorized','Bearer','6 minutes'),other:await jwt('other-principal','Bearer','6 minutes'),http},
        runnerUrl,configPath,urlPath,assetsFile);
    }
    const budgetPath = projectPath + '/budget';
    const checkBudget = async (token: string, admitted: number, active: number) => {
      const response = await http(budgetPath, token);
      assert.equal(response.status, 200);
      const { observed_at, ...view } = await response.json();
      assert.ok(Number.isFinite(Date.parse(observed_at)));
      assert.deepEqual(view, { organization_id: organizationId, project_id: projectId, budget_policy_id: submission.budget_policy_id,
        run_limit: 1, admitted_runs: admitted, concurrent_limit: 1, active_reservations: active,
        organization_run_exhausted: admitted >= 1, organization_concurrency_exhausted: active >= 1 });
    };
    assert.equal((await http(budgetPath)).status, 401);
    assert.equal((await http(budgetPath, denied)).status, 403);
    assert.equal((await http(budgetPath.replace(projectId, randomUUID()), bearer)).status, 403);
    assert.equal((await http(budgetPath + '?principal_id=other', bearer)).status, 400);
    await checkBudget(otherPrincipal, 0, 0);
    const list = '/v1/workbench/deployments';
    const readableList = list + '?include_history=true';
    const history = sessionPath + '/runs';
    const runPath = (id: string) => projectPath + '/runs/' + id;
    assert.equal((await http('/v1/auth/discovery')).status, 200);
    assert.equal((await http(list)).status, 401);
    assert.equal((await http(list, await jwt('authorized', 'ID'))).status, 401);
    assert.deepEqual(await (await http(list, denied)).json(), { deployments: [] });
    const handshake = { component: 'desktop', build_id: 'qualification', software_version: '0.1.0', supported_contract_versions: ['0.1.0'] };
    assert.equal((await http('/v1/handshakes', bearer, { ...handshake, software_version: '0.0.9' })).status, 409);
    assert.equal((await http('/v1/handshakes', bearer, { ...handshake, software_version: '0.2.0' })).status, 409);
    assert.equal((await http('/v1/handshakes', bearer, { ...handshake, software_version: '0.1.1' })).status, 200);
    assert.equal((await http('/v1/handshakes', bearer, handshake)).status, 200);
    const catalog='/v1/workbench/harness-releases';
    const capabilities=sessionPath+'/capabilities';
    assert.equal((await http(catalog)).status,401);
    assert.equal((await http(capabilities,denied)).status,403);
    assert.equal((await http(capabilities,otherPrincipal)).status,404);
    assert.deepEqual(await (await http(capabilities,bearer)).json(),{deployment_revision_id:submission.deployment_revision_id,
      release:null,required_capabilities:['new_session'],missing:['new_session']});
    assert.equal((await http(history,bearer,submission,randomUUID())).status,422);
    const release=await registerFixture(ownerUrl,{harness_release_id:harnessReleaseId,adapter_release_id:randomUUID(),
      image_digest:'sha256:'+'b'.repeat(64)},'dedicated',[organizationId,projectId,sessionId,submission.deployment_revision_id]);
    const listed=await (await http(catalog,bearer)).json() as {releases:unknown[];configuration_schema_json:string};
    assert.deepEqual(listed.releases,[release]);
    assert.ok(JSON.parse(listed.configuration_schema_json).properties.model);
    assert.deepEqual(await (await http(capabilities,bearer)).json(),{deployment_revision_id:submission.deployment_revision_id,
      release,required_capabilities:['new_session'],missing:[]});
    await sql`UPDATE harniqo.deployment_admissions SET required_features=ARRAY['tool_approval']
      WHERE project_id=${projectId} AND organization_id=${organizationId}`.execute(owner);
    assert.deepEqual(await (await http(capabilities,bearer)).json(),{deployment_revision_id:submission.deployment_revision_id,
      release,required_capabilities:['new_session','tool_approval'],missing:['tool_approval']});
    assert.equal((await http(history,bearer,{...submission,required_capabilities:[]},randomUUID())).status,422);
    await sql`UPDATE harniqo.deployment_admissions SET required_features='{}'
      WHERE project_id=${projectId} AND organization_id=${organizationId}`.execute(owner);
    for (const feature of ['tool_approval','files','strong_stop','usage','workspace_memory','mcp_tools']) {
      const rejected=await http(history,bearer,{...submission,required_capabilities:[feature]},randomUUID());
      assert.equal(rejected.status,422,feature);
      assert.partialDeepStrictEqual(await rejected.json(),{code:'CAPABILITY_UNSUPPORTED'});
    }
    await checkBudget(otherPrincipal,0,0);
    const deployments = await (await http(list, bearer)).json() as { deployments: { id: string; session_id: string }[] };
    assert.equal(deployments.deployments[0]?.session_id, sessionId);
    assert.partialDeepStrictEqual(deployments, { deployments: [{ can_upload: false }] });
    assert.deepEqual(await (await http(readableList, bearer)).json(), {
      deployments: deployments.deployments.map(target => ({ ...target, handoff_mode: 'fresh', can_submit: true, can_stop: true, can_upload: false })),
    });
    assert.deepEqual(await (await http(history, bearer)).json(), { runs: [], next_cursor: null });
    assert.equal((await http(history)).status, 401);
    assert.equal((await http(history, denied)).status, 403);
    assert.equal((await http(history, otherPrincipal)).status, 404);
    const unrelatedProject = `/v1/organizations/${organizationId}/projects/${randomUUID()}`;
    assert.equal((await http(`${unrelatedProject}/sessions/${sessionId}/runs`, bearer)).status, 403);
    if (!liveCredentials) {
      const metadata={filename:'input.txt',media_type:'text/plain',size_bytes:inputBytes.length,
        sha256:createHash('sha256').update(inputBytes).digest('hex'),purpose:'input'};
      const uploadKey=randomUUID();
      const prepare=await http(projectPath+'/uploads',bearer,metadata,uploadKey);
      assert.equal(prepare.status,201);
      const ticket=await prepare.json() as {upload_id:string;upload_path:string};
      assert.deepEqual(await (await http(projectPath+'/uploads',bearer,metadata,uploadKey)).json(),ticket);
      assert.equal((await http(projectPath+'/uploads',bearer,{...metadata,filename:'different.txt'},uploadKey)).status,409);
      const complete=projectPath+'/uploads/'+ticket.upload_id+'/complete';
      const proof={sha256:metadata.sha256,size_bytes:metadata.size_bytes};
      assert.equal((await http(complete,bearer,proof)).status,409);
      const transfer=(token:string,bytes:Buffer)=>fetch(origin+ticket.upload_path,{method:'PUT',
        headers:{authorization:'Bearer '+token,'content-type':'application/octet-stream','content-length':String(bytes.length)},
        body:new Uint8Array(bytes),signal:AbortSignal.timeout(5000)});
      assert.equal((await transfer(otherPrincipal,inputBytes)).status,404);
      await sql`UPDATE harniqo.workbench_uploads SET state='uploading', transfer_id=${randomUUID()},
        transfer_until=now()+interval '1 minute' WHERE id=${ticket.upload_id}`.execute(owner);
      const busyUpload=await transfer(bearer,inputBytes);assert.equal(busyUpload.status,503);
      assert.partialDeepStrictEqual(await busyUpload.json(),{code:'UPSTREAM_UNAVAILABLE',retry_class:'idempotent_transport'});
      await sql`UPDATE harniqo.workbench_uploads SET state='prepared', transfer_id=NULL, transfer_until=NULL
        WHERE id=${ticket.upload_id}`.execute(owner);
      assert.equal((await transfer(bearer,Buffer.alloc(inputBytes.length,1))).status,400);
      assert.equal((await transfer(bearer,inputBytes)).status,204);
      assert.equal((await transfer(bearer,inputBytes)).status,204);
      const ready=await http(complete,bearer,proof);assert.equal(ready.status,200);
      const file=(await ready.json() as {file:{file_object_id:string}}).file;
      inputFileId=file.file_object_id;
      const snapshotKey=randomUUID();
      const snapshotRequest={upload_ids:[file.file_object_id]};
      const frozen=await http(projectPath+'/input-snapshots',bearer,snapshotRequest,snapshotKey);assert.equal(frozen.status,201);
      const snapshot=await frozen.json() as {id:string;files:unknown[]};
      assert.deepEqual(await (await http(projectPath+'/input-snapshots',bearer,snapshotRequest,snapshotKey)).json(),snapshot);
      assert.equal((await http(projectPath+'/input-snapshots',otherPrincipal,snapshotRequest,randomUUID())).status,403);
      submission.input_snapshot_id=snapshot.id;
      const expiryKey=randomUUID();
      const expiring=await (await http(projectPath+'/uploads',bearer,metadata,expiryKey)).json() as {upload_id:string;upload_path:string};
      await sql`UPDATE harniqo.workbench_uploads SET expires_at=now()-interval '1 second' WHERE id=${expiring.upload_id}`.execute(owner);
      for (const expired of [
        await http(projectPath+'/uploads',bearer,metadata,expiryKey),
        await http(projectPath+'/uploads/'+expiring.upload_id+'/complete',bearer,proof),
        await http(projectPath+'/input-snapshots',bearer,{upload_ids:[expiring.upload_id]},randomUUID()),
      ]) {assert.equal(expired.status,410);assert.partialDeepStrictEqual(await expired.json(),{code:'UPLOAD_EXPIRED'});}
      assert.equal((await http(sessionPath+'/runs',bearer,submission,randomUUID())).status,422);
      const newer = JSON.parse(await readFile(configPath,'utf8'));
      newer.platform.minimum_component_versions.execution_agent = '0.1.1';
      const higherMinimum = join(temp,'higher-minimum.json');
      await writeFile(higherMinimum,JSON.stringify(newer));
      const readiness = async () => (await sql<{ready: boolean}>
        `SELECT ready_until IS NOT NULL AND ready_until > now() AS ready
         FROM harniqo.hermes_execution_bindings WHERE runtime_instance_id=${runtimeInstanceId}`.execute(owner)).rows[0]?.ready;
      assert.equal(await readiness(),true);
      for (const file of [higherMinimum,configPath]) {
        process.env.HARNIQO_WORKBENCH_FILE = file;
        const worker = await loadHermesWorker(workerFile, workerDatabase);
        try { assert.equal(await readiness(),file===configPath); }
        finally { await worker.stop(); }
      }
      assert.equal(starts,0);
      for (const directory of [list, readableList]) {
        assert.partialDeepStrictEqual(await (await http(directory, bearer)).json(), {
          deployments: [{ session_id: sessionId, can_upload: true }],
        });
      }
    }
    const desktopRecovery = !liveCredentials && process.env.HARNIQO_TEST_DESKTOP_RECOVERY === '1';
    const desktopDir = join(temp, 'desktop-profile');
    async function desktopPhase(phase: {apiRecovery:string} | {key: string; quota?:true; disconnect?:boolean} | {expected: {id: string; reply: string}} |
      {history:{runId:string;attemptId:string} & ({state:'waiting_input';question:string} |
        {state:'waiting_approval'} | {state:'succeeded';reply:string;nativeRunId:string;nativeSessionId:string})} |
      {datasetCheck:{project:string;v1:string;v2:string;judged:string;reader:boolean}} |
      {pauseExperiment:{project:string;id:string;runId:string}} |
      {mixedExperiment:MixedDesktopPhase} |
      {fixedExperiment:{project:string;id:string;blocked:boolean}} |
      {experiment:{project:string;id:string;runId:string;attemptId:string;receipt:unknown;output:string;trace:string;reader:boolean}} |
      {comparisonRerun:{id:string;expectedId:string|null}} |
      {comparison:{project:string;id:string;output:string}} |
      {rerun:{runId:string;revision:number;key:string}} | {cancellation:{runId:string;phase:'stop'|'reopen'}} |
      {stream:{runId:string;lastSeq:number}} |
      {approval: {id: string; runId: string; attemptId: string; digest: string; action: 'inspect'|'verifyDenial'|'allow'}}) {
      const file = fileURLToPath(new URL('../desktop/.test-build/tests/receipt-process.js', import.meta.url));
      // A new desktop process represents a new login. Reuse the principal,
      // not the fixture token issued before the earlier lease-expiry tests.
      const projectMember='stream' in phase || 'approval' in phase || 'rerun' in phase || 'cancellation' in phase ||
        'comparison' in phase || ('datasetCheck' in phase && phase.datasetCheck.reader);
      const reader=projectMember || ('experiment' in phase && phase.experiment.reader);
      const auth={certPath,bearer:await jwt(reader?'other-principal':'authorized')};
      const child = spawn(process.execPath, [file], {
        stdio: ['pipe', 'inherit', 'inherit'], timeout: 15_000, env: { PATH: process.env.PATH },
      });
      child.stdin.end(JSON.stringify('mixedExperiment' in phase || 'experiment' in phase
        ? {...auth,...phase}
        : projectMember
        ? {...auth,organizationId,projectId,...phase}
        : 'history' in phase || 'apiRecovery' in phase
        ? {...auth,sessionId,prompt:submission.prompt,...phase}
        : {dir: desktopDir,...auth,issuer,clientId:desktopClientId,
          sessionId, prompt: submission.prompt, ...phase}));
      const [code] = await once(child, 'close');
      assert.equal(code, 0, 'desktop receipt process failed');
    }
    const key = randomUUID();
    assert.equal((await http(sessionPath + '/runs', denied, submission, key)).status, 403);
    await sql`UPDATE harniqo.hermes_execution_bindings SET platform_epoch = ${randomUUID()}`.execute(owner);
    assert.deepEqual(await (await http(list, bearer)).json(), { deployments: [] });
    assert.deepEqual(await (await http(readableList, bearer)).json(), {
      deployments: deployments.deployments.map(target => ({ ...target, handoff_mode: 'fresh', can_submit: false, can_stop: true, can_upload: false })),
    });
    assert.equal((await http(sessionPath + '/runs', bearer, submission, key)).status, 503);
    assert.equal((await http(sessionPath + '/run-submissions:lookup', bearer, undefined, key)).status, 404);
    await sql`UPDATE harniqo.hermes_execution_bindings SET platform_epoch = ${epoch}`.execute(owner);
    async function verifySubmitRestart() {
      const base = 'https://127.0.0.1:10087';
      const lookup = () => http(sessionPath + '/run-submissions:lookup', bearer, undefined, key, base);
      const send = (body = submission) => http(sessionPath + '/runs', bearer, body, key, base);
      const empty = { commands: 0, runs: 0, events: 0, jobs: 0, holds: 0 };
      const single = { commands: 1, runs: 1, events: 1, jobs: 1, holds: 1 };
      let aborted: string | undefined;
      let receipt: {run_id:string; command_id:string} | undefined;
      let committedPage: unknown;
      for (const phase of ['before', 'after', 'restart'] as const) {
        const child = spawn(process.execPath, [fileURLToPath(new URL('./workbench-submit-crash.integration.ts', import.meta.url))], {
          stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: certPath },
        });
        const message = async () => (await once(child, 'message', {signal:AbortSignal.timeout(10_000)}))[0];
        try {
          const ready = message();
          child.send({ phase, discovery, configPath, urlPath, assetsFile, temp, certPath, keyPath });
          assert.equal(await ready, 'ready');
          if (phase === 'restart') {
            assert.ok(receipt);
            const found = await lookup();
            assert.equal(found.status, 200);
            assert.deepEqual(await found.json(), receipt);
            await desktopPhase({apiRecovery:receipt.run_id});
            const replay = await send();
            assert.equal(replay.status, 202);
            assert.deepEqual(await replay.json(), receipt);
            const conflict = await send({...submission, prompt:'different instruction'});
            assert.equal(conflict.status, 409);
            assert.partialDeepStrictEqual(await conflict.json(), {code:'IDEMPOTENCY_CONFLICT'});
            const events = await http(projectPath + '/runs/' + receipt.run_id + '/events?after=0&limit=4', bearer, undefined, undefined, base);
            assert.equal(events.status, 200);
            assert.deepEqual(await events.json(), committedPage);
            assert.deepEqual(await submissionCounts(), single);
            continue;
          }
          if (phase === 'after') {
            assert.equal((await lookup()).status, 404);
            assert.deepEqual(await submissionCounts(), empty);
          }
          const boundary = message();
          const result = send().then(r => r.status, e => e instanceof TypeError ? 'dropped' : 'unexpected');
          const marker = await boundary;
          assert.equal(marker.phase, phase);
          if (phase === 'before') {
            aborted = marker.runId;
            assert.ok(aborted);
            assert.deepEqual(await submissionCounts(), empty);
          } else {
            receipt = marker.receipt;
            assert.ok(receipt?.command_id && receipt.run_id);
            assert.notEqual(receipt.run_id, aborted);
            assert.deepEqual(await submissionCounts(), single);
            // Independent reader proves durability before the response leaves the child.
            const page = await http(projectPath + '/runs/' + receipt.run_id + '/events?after=0&limit=4', bearer);
            assert.equal(page.status, 200);
            committedPage = await page.json();
            assert.partialDeepStrictEqual(committedPage, {run_id:receipt.run_id, next_after:1,
              events:[{seq:1, platform:{type:'run.status_changed', payload:{state:'accepted'}}}]});
          }
          await stopChild(child, 'SIGKILL');
          assert.equal(child.signalCode, 'SIGKILL');
          assert.equal(await result, 'dropped');
        } finally {
          await stopChild(child, 'SIGTERM');
        }
      }
      console.log(JSON.stringify({scope:'M8-03 API crash', killed:['before_commit','before_reply'], lostReplies:2,
        lookup:[404,200], rolledBack:empty, committed:single, replay:202, conflict:409, identicalEvents:true, desktop:'accepted'}));
    }
    let recovered: unknown;
    if (!liveCredentials) {
      if (!apiCrash) dropSubmission = key;
      if (desktopRecovery) {
        await mkdir(desktopDir, {mode: 0o700});
        await writeFile(join(desktopDir,'input.txt'), inputBytes);
        // Exhaust this principal's pending file slots, without touching Run limits.
        const slots: string[] = [];
        for (let i=0; i<16; i++) {
          const res = await http(projectPath+'/uploads',bearer,{filename:'pending.txt',media_type:'text/plain',
            size_bytes:inputBytes.length,sha256:createHash('sha256').update(inputBytes).digest('hex'),purpose:'input'},randomUUID());
          assert.equal(res.status,201);
          slots.push((await res.json() as {upload_id:string}).upload_id);
        }
        const blockedKey = randomUUID();
        await desktopPhase({key:blockedKey,quota:true});
        const missing = await http(sessionPath+'/run-submissions:lookup',bearer,undefined,blockedKey);
        assert.equal(missing.status,404);
        const expired = await sql`UPDATE harniqo.workbench_uploads SET expires_at=clock_timestamp()-interval '1 second'
          WHERE id IN (${sql.join(slots)}) AND state='prepared'`.execute(owner);
        assert.equal(expired.numAffectedRows,16n);
        console.log(JSON.stringify({scope:'M3-04 attachment quota',pending:slots.length,editable:true,lookup:missing.status}));
        if(disconnectTest) {
          // Only the disposable route-test database. At COMMIT all writers have
          // returned, including the queue. Disconnect this backend exactly once.
          await sql`CREATE SEQUENCE harniqo.disconnect_fixture`.execute(owner);
          await sql`GRANT USAGE ON SEQUENCE harniqo.disconnect_fixture TO harniqo_control`.execute(owner);
          await sql`CREATE FUNCTION harniqo.disconnect_before_commit() RETURNS trigger LANGUAGE plpgsql AS $body$
            BEGIN
              IF current_database()='harniqo_workbench_route_test' AND current_user='harniqo_control'
                AND nextval('harniqo.disconnect_fixture')=1 THEN
                PERFORM pg_terminate_backend(pg_backend_pid());
              END IF;
              RETURN NEW;
            END $body$`.execute(owner);
          await sql`CREATE CONSTRAINT TRIGGER disconnect_submission AFTER INSERT ON harniqo.runs
            DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION harniqo.disconnect_before_commit()`.execute(owner);
          try {
            await desktopPhase({key,disconnect:true});
            assert.deepEqual(beforeRetry,[{status:503,code:'UPSTREAM_UNAVAILABLE',retry_class:'idempotent_transport',
              commands:0,runs:0,events:0,jobs:0,holds:0},{lookup:404}]);
          } finally {
            await sql`DROP TRIGGER disconnect_submission ON harniqo.runs`.execute(owner);
            await sql`DROP FUNCTION harniqo.disconnect_before_commit()`.execute(owner);
            await sql`DROP SEQUENCE harniqo.disconnect_fixture`.execute(owner);
          }
        } else await desktopPhase({key});
      } else if (apiCrash) await verifySubmitRestart();
      else await assert.rejects(http(sessionPath + '/runs', bearer, submission, key), TypeError);
      assert.equal(dropSubmission, undefined);
      const lookup = await http(sessionPath + '/run-submissions:lookup', bearer, undefined, key);
      assert.equal(lookup.status, 200);
      recovered = await lookup.json();
      if (desktopRecovery) {
        // Reproduce the same POST with the immutable snapshot uploaded by the desktop.
        const {rows} = await sql<{input_snapshot_id:string}>`SELECT input_snapshot_id FROM harniqo.runs
          WHERE id = ${(recovered as {run_id:string}).run_id}`.execute(owner);
        submission.input_snapshot_id = rows[0]!.input_snapshot_id;
      }
    }
    const accepted = await http(sessionPath + '/runs', bearer, submission, key);
    const receipt = await accepted.json() as { run_id?: string; command_id?: string; code?: string };
    assert.equal(accepted.status, 202, receipt.code);
    assert.ok(receipt.run_id);
    if (!liveCredentials) {
      assert.deepEqual(receipt, recovered);
      const pooled = database(runtimeUrl, 1);
      try {
        await verifyConnectionScope(pooled, receipt.run_id, { organizationId, projectId, principalId },
          { organizationId: foreignOrg, projectId, principalId: foreignMember },
          { organizationId, projectId: siblingProject, principalId: siblingMember });
      } finally {
        await pooled.destroy();
      }
      const conflict = await http(sessionPath + '/runs', bearer, { ...submission, prompt: 'different instruction' }, key);
      assert.equal(conflict.status, 409);
      assert.partialDeepStrictEqual(await conflict.json(), { code: 'IDEMPOTENCY_CONFLICT' });
      const committed=await submissionCounts();
      assert.deepEqual(committed, { commands: 1, runs: 1, events: 1, jobs: 1, holds: 1 });
      console.log(JSON.stringify({scope:'AC-04',lostReply:true,lookupBeforeRetry:true,conflict:409,...committed}));
      if(disconnectTest) console.log(JSON.stringify({scope:'M8-03 precommit disconnect',beforeRetry,committed}));
    }
    const requestId = accepted.headers.get('x-request-id');
    assert.match(requestId ?? '', /^[a-f0-9-]{36}$/);
    assert.notEqual(requestId, injectedId);
    const submitLog = diagnostics.find(d=>d.request_id===requestId);
    assert.ok(submitLog);
    assert.deepEqual(submitLog,{time:submitLog.time, event:'command_receipt', request_id:requestId, operation:'submit',
      organization_id:organizationId,project_id:projectId,run_id:receipt.run_id,command_id:receipt.command_id});
    if (!liveCredentials) await verifyAdmissionHttp(owner, { organizationId, projectId, principalId: otherPrincipalId },
      origin + projectPath + '/deployments/' + deployments.deployments[0]!.id + '/admission', bearer, otherPrincipal,
      () => http(sessionPath + '/runs', bearer, submission, randomUUID()));
    const lookup = await http(sessionPath + '/run-submissions:lookup', bearer, undefined, key);
    assert.equal(lookup.status, 200);
    assert.deepEqual(await lookup.json(), receipt);
    assert.notEqual(lookup.headers.get('x-request-id'),requestId);
    const found = diagnostics.find(d=>d.request_id===lookup.headers.get('x-request-id'));
    assert.ok(found);
    assert.deepEqual(found,{...submitLog, time:found.time, request_id:lookup.headers.get('x-request-id'),operation:'lookup'});
    // The foreign organization deliberately reuses the project UUID. A valid
    // principal with submit rights elsewhere must never acquire this Run.
    const sibling = await jwt('sibling-project');
    const foreign = await jwt('foreign-org');
    const checkIsolation = async (attempts: [string, unknown?, string?][]) => {
      for (const [path, body, requestKey] of attempts) {
        for (const [target, token] of [
          [path, foreign], [path.replace(organizationId, foreignOrg), bearer],
          [path, sibling], [path.replace(projectId, siblingProject), sibling],
        ] as const) {
          const response = await http(target, token, body, requestKey);
          assert.ok(response.status === 403 || response.status === 404, target + ' ' + response.status);
          assert.equal(response.headers.get('cache-control'), 'no-store');
          for (const name of ['etag', 'content-range', 'content-disposition', 'location']) {
            assert.equal(response.headers.get(name), null);
          }
          const problem = await response.json() as { request_id: string };
          assert.match(problem.request_id, /^[a-f0-9-]{36}$/);
          assert.equal(problem.request_id,response.headers.get('x-request-id'));
          // A child API writes diagnostics on stdout, separately from the TLS response.
          const failureLog = () => diagnostics.find(d=>d.request_id===problem.request_id);
          for (let i=0; apiProcess && !failureLog() && i<100; i++) await new Promise(resolve=>setTimeout(resolve,10));
          const failure = failureLog();
          assert.ok(failure);
          assert.deepEqual(failure,{time:failure.time,event:'workbench_error',request_id:problem.request_id,
            status:response.status,code:response.status===403?'FORBIDDEN':'NOT_FOUND'});
          const forbidden = response.status === 403;
          assert.deepEqual(problem, {
            code: forbidden ? 'FORBIDDEN' : 'NOT_FOUND', request_id: problem.request_id,
            message: forbidden ? 'Access is not granted.' : 'The requested resource is unavailable.',
            retry_class: 'never',
          });
        }
      }
    };
    if (!liveCredentials) {
      const run = runPath(receipt.run_id);
      await checkIsolation([
        [history], [history, submission, randomUUID()],
        [sessionPath + '/run-submissions:lookup', undefined, key],
        [run + '?include_prompt=true&include_output=true'], [run + '/events'], [run + '/stream'],
        [run + '/usage'], [run + '/read', { revision: 1 }],
        [run + '/stop', { reason: 'user_requested', expected_run_revision: 1 }, randomUUID()],
      ]);
      assert.deepEqual(await (await http(list, sibling)).json(), { deployments: [] });
      const hidden = await http('/v1/workbench/tasks/search', sibling, { text: receipt.run_id });
      assert.deepEqual(await hidden.json(), { items: [], unread_count: 0, alerts: [] });
    }
    await checkBudget(otherPrincipal, 1, 1);
    const taskUrl = '/v1/workbench/tasks';
    const readUrl = runPath(receipt.run_id)+'/read';
    const taskPage = await http(taskUrl,bearer);
    assert.equal(taskPage.status,200);
    const tag = taskPage.headers.get('etag')!;
    assert.match(tag,/^"[0-9a-f]{64}"$/u);
    const tasks = await taskPage.json() as {items:{id:string;revision:number;unread:boolean;target:{can_stop:boolean}}[]; unread_count:number; next_cursor?:string};
    assert.equal(tasks.unread_count,1);
    assert.equal(tasks.items[0]?.id,receipt.run_id);
    const selectedProject='?project_id='+projectId;
    const excludedProject='?project_id='+randomUUID();
    const filtered=await http(taskUrl+selectedProject,bearer);
    assert.equal(filtered.status,200);
    assert.notEqual(filtered.headers.get('etag'),tag);
    assert.deepEqual(await filtered.json(),tasks);
    const emptyTasks={items:[],unread_count:0,alerts:[]};
    assert.deepEqual(await (await http(taskUrl+excludedProject,bearer)).json(),emptyTasks);
    assert.deepEqual(await (await http(taskUrl+'/search'+excludedProject,bearer,{text:receipt.run_id})).json(),emptyTasks);
    assert.equal((await http(taskUrl+'?project_id=all',bearer)).status,400);
    for(const [name,key] of [['deployments','deployments'],['deployment-projects','projects'],
      ['evaluation-projects','items'],['comparisons','items']] as const) {
      const response=await http('/v1/workbench/'+name+excludedProject,bearer);
      assert.equal(response.status,200);
      assert.deepEqual((await response.json() as Record<string,unknown>)[key],[]);
    }
    const conditional = (token:string,cachedTag=tag)=>fetch(origin+taskUrl,{headers:{authorization:'Bearer '+token,'if-none-match':cachedTag}});
    assert.equal((await conditional(bearer)).status,304);
    assert.equal((await conditional(otherPrincipal)).status,200);
    const read = {revision:tasks.items[0]!.revision};
    assert.equal((await http(readUrl,otherPrincipal,read)).status,404);
    assert.equal((await http(readUrl.replace(projectId,randomUUID()),bearer,read)).status,404);
    for (const token of [denied,otherPrincipal]) {
      const hidden = await http(taskUrl+'/search',token,{text:receipt.run_id});
      assert.deepEqual(await hidden.json(),{items:[],unread_count:0,alerts:[]});
    }
    assert.equal((await http(taskUrl+'?filter=bogus',bearer)).status,400);
    assert.equal((await http(taskUrl+'/search',bearer,{text:'%',principal_id:principalId})).status,400);
    assert.equal((await http(taskUrl+'/search',bearer,{text:receipt.run_id,filter:'active'})).status,200);
    for (let i=0;i<2;i++) assert.equal((await http(readUrl,bearer,read)).status,200);
    assert.equal((await conditional(bearer)).status,200);
    assert.deepEqual(await (await http(taskUrl+'?filter=unread',bearer)).json(),{items:[],unread_count:0,alerts:[]});
    const usagePath = runPath(receipt.run_id) + '/usage';
    assert.deepEqual(await (await http(usagePath, bearer)).json(), { run_id: receipt.run_id, records: [], next_cursor: null });
    assert.equal((await http(usagePath)).status, 401);
    assert.equal((await http(usagePath, otherPrincipal)).status, 404);
    assert.equal((await http(usagePath, denied)).status, 403);
    assert.equal((await http(usagePath + '?limit=51', bearer)).status, 400);
    assert.equal((await http(usagePath + '?cursor=bad-cursor', bearer)).status, 400);
    assert.equal((await http(projectPath + '/runs/' + receipt.run_id, bearer)).status, 200);
    assert.equal((await http(projectPath + '/runs/' + receipt.run_id, denied)).status, 403);
    const events = await (await http(projectPath + '/runs/' + receipt.run_id + '/events?after=0&limit=4', bearer)).json() as { next_after: number };
    assert.equal(events.next_after, 1);
    const queued = await sql<{ jobs: number; holds: number }>`
      SELECT (SELECT count(*) FROM harniqo_queue.job)::int AS jobs,
        (SELECT count(*) FROM harniqo.workbench_budget_reservations)::int AS holds`.execute(owner);
    assert.deepEqual(queued.rows[0], { jobs: 1, holds: 1 });

    if (!liveCredentials) {
      // Force one actual publication rollback after the S3 object exists.
      // A sequence survives the failed transaction; no production schema uses this fixture trigger.
      await sql`CREATE SEQUENCE harniqo.publication_failure_fixture`.execute(owner);
      await sql`GRANT USAGE ON SEQUENCE harniqo.publication_failure_fixture TO harniqo_worker`.execute(owner);
      await sql`CREATE FUNCTION harniqo.fail_publication_once() RETURNS trigger LANGUAGE plpgsql AS $body$
        BEGIN IF nextval('harniqo.publication_failure_fixture')=1 THEN RAISE EXCEPTION 'publication fixture failure'; END IF;
        RETURN NEW; END $body$`.execute(owner);
      await sql`CREATE TRIGGER fail_publication_once BEFORE INSERT ON harniqo.workbench_artifacts
        FOR EACH ROW EXECUTE FUNCTION harniqo.fail_publication_once()`.execute(owner);
    }
    if (liveCredentials) backgroundWorker = await loadHermesWorker(workerFile, workerDatabase);
    else {
      const bindings: Record<string,unknown>[] = [];
      const startWorkerProcess = () => {
        const child = spawn(process.execPath, [fileURLToPath(new URL('./main-worker.ts', import.meta.url))], {
          env: { ...process.env, HARNIQO_WORKER_FILE: workerFile,
            HARNIQO_WORKER_DATABASE_URL_FILE: workerDatabase, HARNIQO_ASSETS_FILE: assetsFile },
          stdio: ['ignore','pipe','ignore'],
        });
        createInterface({input:child.stdout}).on('line',line=>{
          if (!line.startsWith('{')) return;
          const record = JSON.parse(line);
          if (record.event==='execution_binding') bindings.push(record);
        });
        workerProcess = child;
        return child;
      };
      // Run the actual API executable across both approval crash boundaries.
      // Only the disposable service files go to the child, never admin credentials.
      const discoveryPath = join(temp, 'discovery.json');
      await writeFile(discoveryPath, JSON.stringify(discovery), {mode:0o600});
      const startApi = async () => {
        const child = spawn(process.execPath, [fileURLToPath(new URL('./main.ts', import.meta.url))], {
          stdio: ['ignore','pipe','inherit'], env: {
            PATH: process.env.PATH, NODE_EXTRA_CA_CERTS: certPath,
            HARNIQO_CONTROL_HOST: host, HARNIQO_CONTROL_PORT: new URL(origin).port,
            HARNIQO_TLS_KEY_FILE: keyPath, HARNIQO_TLS_CERT_FILE: certPath,
            HARNIQO_DISCOVERY_FILE: discoveryPath, HARNIQO_WORKBENCH_FILE: configPath,
            HARNIQO_WORKBENCH_DATABASE_URL_FILE: urlPath, HARNIQO_ASSETS_FILE: assetsFile,
            HARNIQO_MCP_CONSENT_DIRECTORY: temp,
          },
        });
        apiProcess = child;
        const output = createInterface({input:child.stdout});
        output.on('line', line => { if (line.startsWith('{')) diagnostics.push(JSON.parse(line)); });
        const signal = AbortSignal.timeout(10_000);
        await Promise.race([
          once(output, 'line', {signal}).then(([line]) => assert.equal(line,'Harniqo HTTPS workbench ready')),
          once(child, 'exit', {signal}).then(() => { throw Error('api_exited_before_ready'); }),
        ]);
      };
      const crashApi = async () => {
        assert.ok(apiProcess && apiProcess.exitCode === null && apiProcess.signalCode === null);
        await stopChild(apiProcess, 'SIGKILL');
        assert.equal(apiProcess.signalCode, 'SIGKILL');
        apiProcess = undefined;
      };
      const approver = async (enabled: boolean, actor = otherPrincipalId) => sql`UPDATE harniqo.project_memberships SET can_approve=${enabled}
        WHERE principal_id=${actor}::uuid AND project_id=${projectId}::uuid`.execute(owner);
      const inbox = '/v1/workbench/approvals';
      await approver(true);
      startWorkerProcess();
      type Pending = { id: string; run_id: string; attempt_id: string; parameters_sha256: string; action_summary: string;
        binding: { platform_epoch: string; lease_generation: number }; revision: number; state: string };
      const desktopApproval = (request:Pending, action:'inspect'|'verifyDenial'|'allow') =>
        desktopPhase({approval:{id:request.id, runId:request.run_id, attemptId:request.attempt_id,
          digest:request.parameters_sha256, action}});
      const pollApproval = async () => {
        for (let i = 0; i < 90; i++) {
          const result = await http(inbox, otherPrincipal);
          assert.equal(result.status, 200);
          const { items } = await result.json() as { items: { request: Pending }[] };
          const current = items.find(item => item.request.state === 'pending');
          if (current) return current.request;
          await new Promise(resolve => setTimeout(resolve, 100));
        }
        throw new Error('approval_missing');
      };
      const inputInbox='/v1/workbench/input-requests';
      const getQuestions=async(token:string)=>{
        const page=await http(inputInbox,token);
        assert.equal(page.status,200);
        return (await page.json() as {items:{request:Pick<Pending,'id'|'attempt_id'|'binding'|'revision'> &
          {questions:[{id:string}]};delivery:string;takeover:boolean}[]}).items;
      };
      for(let i=0;i<90 && !(await getQuestions(bearer)).length;i++) await new Promise(resolve=>setTimeout(resolve,100));
      const current=(await getQuestions(bearer))[0]!;
      assert.ok(current,'question missing');
      assert.deepEqual(await (await http(inputInbox+excludedProject,bearer)).json(),{items:[]});
      assert.deepEqual(await (await http(inputInbox+selectedProject,bearer)).json(),{items:await getQuestions(bearer)});
      assert.deepEqual(await (await http(taskUrl+excludedProject,bearer)).json(),emptyTasks);
      await stopWorkerProcess('SIGKILL');
      const q=current.request;
      const linked=bindings.filter(d=>d.run_id===receipt.run_id);
      assert.equal(linked.length,1);
      assert.deepEqual(linked[0],{time:linked[0]!.time,event:'execution_binding',organization_id:organizationId,
        project_id:projectId,run_id:receipt.run_id,command_id:receipt.command_id,attempt_id:q.attempt_id,
        runtime_instance_id:runtimeInstanceId});
      console.log(JSON.stringify({scope:'command diagnostics',serverRequestId:true,receiptLookup:true,
        attemptAndRuntime:true,exactFields:true}));
      if(desktopRecovery&&!recoveryRoot) {
        // The native file tool is a separate live process. Expire only the Worker's readiness
        // by waiting through the real renewal window, without changing a timestamp in SQL.
        assert.equal(workerProcess?.signalCode,'SIGKILL');
        const checkWriter=async(ready:boolean)=>{
          const deadline=Date.now()+15_000;
          for(;;) {
            const result=await sql<{ready:boolean}>`SELECT coalesce(enabled AND ready_until>clock_timestamp(),false) AS ready
              FROM harniqo.hermes_execution_bindings WHERE runtime_instance_id=${runtimeInstanceId}`.execute(owner);
            if(result.rows[0]?.ready===ready) break;
            assert.ok(Date.now()<deadline,'binding readiness did not change');
            await new Promise(resolve=>setTimeout(resolve,100));
          }
          const report=await operate(owner,workbench!.assets!,false);
          assert.partialDeepStrictEqual(report,{direct_binding_unavailable:ready?0:1,
            lost_assignments:0,unmatched_writers:0,writers:1,reserved:1});
          const attempts=await sql`SELECT attempt_id,native_run_id,workspace_id,released_at
            FROM harniqo.hermes_attempts WHERE run_id=${receipt.run_id}`.execute(owner);
          assert.deepEqual(attempts.rows,[{attempt_id:q.attempt_id,native_run_id:nativeRunId,
            workspace_id:workspaceId,released_at:null}]);
          assert.ok(outputTool&&outputTool.exitCode===null&&outputTool.signalCode===null);
          assert.equal(starts,1);
          await checkBudget(bearer,1,1);
          assert.deepEqual((await getQuestions(bearer))[0],current);
        };
        await checkWriter(false);
        startWorkerProcess();
        await checkWriter(true);
        // Leave the original API restart scenario with no Worker delivering decisions.
        await stopWorkerProcess('SIGKILL');
        console.log(JSON.stringify({scope:'M7-06 direct Worker loss',naturalExpiry:true,toolAlive:true,
          heartbeatRecovered:true,activeWriters:1,activeReservations:1,starts}));
      }
      await server.close();
      server = undefined;
      await startApi();
      assert.deepEqual((await getQuestions(bearer))[0],current);
      if (desktopRecovery) await desktopPhase({history:{state:'waiting_input',runId:receipt.run_id,
        attemptId:q.attempt_id,question:q.id}});
      assert.equal(current.takeover,false);
      assert.deepEqual(await getQuestions(otherPrincipal),[]);
      assert.partialDeepStrictEqual(await (await http(runPath(receipt.run_id), bearer)).json(),
        {run:{state:'waiting_input'},pending_inputs:[q]});
      const respond=projectPath+'/input-requests/'+q.id+'/responses';
      const response={attempt_id:q.attempt_id,binding:q.binding,expected_request_revision:q.revision,
        answers:[{question_id:q.questions[0].id,value:['文本','PDF']}]};
      assert.equal((await http(respond,otherPrincipal,response,randomUUID())).status,403);
      const manage=async(enabled:boolean)=>sql`UPDATE harniqo.project_memberships SET can_manage_deployments=${enabled}
        WHERE principal_id=${otherPrincipalId}::uuid AND project_id=${projectId}::uuid`.execute(owner);
      await manage(true);
      assert.equal((await getQuestions(otherPrincipal))[0]!.takeover,true);
      assert.equal((await http(respond,otherPrincipal,response,randomUUID())).status,400);
      // Keep the worker offline while checking takeover and invalidation against the same question.
      await owner.transaction().execute(async tx => {
        await sql`SELECT set_config('app.organization_id',${organizationId},true),
          set_config('app.principal_id',${otherPrincipalId},true)`.execute(tx);
        for (const scenario of ['expiry','revocation','changed','stop','takeover','attempt']) {
          await sql`SAVEPOINT question_fence`.execute(tx);
          if (scenario === 'expiry') await sql`UPDATE harniqo.input_requests SET expires_at=clock_timestamp()-interval '1 second'
            WHERE id=${q.id}`.execute(tx);
          const payload = JSON.stringify({...response,takeover_reason:'值班交接'});
          const result = await sql<{value:unknown}>`SELECT harniqo.answer_input(${projectId},${q.id},
            ${randomUUID()},${payload}::jsonb) AS value`.execute(tx);
          if (scenario === 'expiry') assert.equal(result.rows[0]!.value,'INTERACTION_EXPIRED');
          else {
            assert.partialDeepStrictEqual(result.rows[0]!.value,{decision_status:'accepted'});
            if (scenario === 'revocation') {
              for (const value of [false,true]) await sql`UPDATE harniqo.project_memberships SET can_manage_deployments=${value}
                WHERE principal_id=${otherPrincipalId}::uuid AND project_id=${projectId}::uuid`.execute(tx);
            }
            if (scenario === 'stop') await sql`UPDATE harniqo.runs SET state='stopping' WHERE id=${receipt.run_id}`.execute(tx);
            if (scenario === 'attempt') {
              await sql`UPDATE harniqo.runs SET active_attempt_id=${randomUUID()} WHERE id=${receipt.run_id}`.execute(tx);
              const stale = await sql<{value:string}>`SELECT harniqo.answer_input(${projectId},${q.id},
                ${randomUUID()},${payload}::jsonb) AS value`.execute(tx);
              assert.equal(stale.rows[0]!.value,'INTERACTION_EXPIRED');
              const inactive = await sql<{state:string}>`SELECT state FROM harniqo.input_requests
                WHERE id=${q.id} AND claimed_at IS NULL`.execute(tx);
              assert.equal(inactive.rows[0]!.state,'superseded');
            }
          }
          const observed = scenario === 'changed' ? {...question,choices:['PDF','CSV']} : question;
          const dispatch = async () => (await sql<{value:unknown}>`SELECT harniqo.sync_input(${receipt.run_id},
            ${q.attempt_id},${nativeRunId},${JSON.stringify(observed)}::jsonb,NULL) AS value`.execute(tx)).rows[0]!.value;
          if (scenario === 'takeover') {
            assert.partialDeepStrictEqual(await dispatch(),{answer:['文本','PDF']});
            const audit = await sql<{actor:string;takeover_reason:string}>`SELECT actor,takeover_reason FROM harniqo.input_audit
              WHERE request_id=${q.id} AND action='dispatched'`.execute(tx);
            assert.deepEqual(audit.rows,[{actor:otherPrincipalId,takeover_reason:'值班交接'}]);
          }
          assert.equal(await dispatch(),null);
          if (scenario === 'attempt') console.log(JSON.stringify({scope:'M3-04 replaced attempt',
            state:'superseded',lateResponse:'INTERACTION_EXPIRED',dispatch:null}));
          await sql`ROLLBACK TO SAVEPOINT question_fence`.execute(tx);
        }
      });
      await manage(false);
      for(const mismatch of [{attempt_id:randomUUID()},{binding:{...q.binding,lease_generation:q.binding.lease_generation+1}},
          {answers:[{question_id:randomUUID(),value:['PDF']}]}])
        assert.equal((await http(respond,bearer,{...response,...mismatch},randomUUID())).status,410);
      for(const value of ['文本',['invalid'],['PDF','PDF']])
        assert.equal((await http(respond,bearer,{...response,answers:[{question_id:q.questions[0].id,value}]},randomUUID())).status,400);
      const inputKey=randomUUID();
      const accepted=await http(respond,bearer,response,inputKey);
      assert.equal(accepted.status,202);
      assert.deepEqual(await (await http(respond,bearer,response,inputKey)).json(),await accepted.json());
      assert.equal((await http(respond,bearer,response,randomUUID())).status,410);
      assert.equal((await getQuestions(bearer))[0]!.delivery,'accepted');
      startWorkerProcess();
      const firstApproval = await pollApproval();
      assert.deepEqual(await (await http(inbox+excludedProject,otherPrincipal)).json(),{items:[]});
      const activeInbox=await (await http(inbox+selectedProject,otherPrincipal)).json() as {items:{request:Pending}[]};
      assert.ok(activeInbox.items.some(row=>row.request.id===firstApproval.id));
      assert.deepEqual(await (await http(taskUrl+excludedProject,otherPrincipal)).json(),emptyTasks);
      assert.equal((await getQuestions(bearer))[0]!.delivery,'received');
      await stopWorkerProcess('SIGKILL');
      assert.equal(workerProcess?.signalCode, 'SIGKILL');
      assert.equal(firstApproval.attempt_id,q.attempt_id);
      // AC-06/07: leave one persisted event unacknowledged on a live connection.
      const runUrl = runPath(receipt.run_id);
      const pendingPage = await (await http(runUrl+'/events?after=0&limit=16',bearer)).json() as {events:{seq:number}[]};
      const last = pendingPage.events.at(-1)!;
      assert.ok(last.seq > 1);
      const interrupted = await openEventProbe(origin + runUrl + '/stream', bearer);
      for (const event of pendingPage.events.slice(0,-1)) assert.deepEqual(await interrupted.event(),event);
      await crashApi();
      await interrupted.close().catch(() => {});
      await startApi();
      const resumed = await openEventProbe(origin + runUrl + '/stream', bearer, String(last.seq-1));
      try { assert.deepEqual(await resumed.event(),last); }
      finally { await resumed.close(); }
      assert.deepEqual(await pollApproval(), firstApproval);
      if (desktopRecovery) {
        await desktopPhase({history:{state:'waiting_approval',runId:receipt.run_id,attemptId:q.attempt_id}});
        await desktopApproval(firstApproval,'inspect');
      }
      assert.deepEqual(await (await http(inbox, bearer)).json(), { items: [] });
      assert.equal(firstApproval.run_id, receipt.run_id);
      assert.deepEqual(await (await http(taskUrl,otherPrincipal)).json(),{items:[],unread_count:0,alerts:[
        {event_id:firstApproval.id,run_id:receipt.run_id,project_id:projectId,state:'waiting_approval',revision:1}]});
      const waitingTasks=await (await http(taskUrl+'?filter=waiting',bearer)).json() as typeof tasks;
      assert.equal(waitingTasks.items[0]?.unread,true);
      assert.equal((await http(readUrl,bearer,read)).status,409);
      assert.match(firstApproval.action_summary, /result\.txt/);
      assert.partialDeepStrictEqual(await (await http(runPath(receipt.run_id), bearer)).json(),
        { run: { state: 'waiting_approval' }, pending_approvals: [firstApproval] });
      assert.equal((await http(runPath(receipt.run_id), otherPrincipal)).status, 404);
      const answer = (a: Pending, decision: string) => ({ attempt_id: a.attempt_id, binding: a.binding,
        expected_request_revision: a.revision, parameters_sha256: a.parameters_sha256, decision });
      const respondPath = (a: Pending) => projectPath + '/approvals/' + a.id + '/responses';
      const url = respondPath(firstApproval);
      const denial = answer(firstApproval, 'deny');
      assert.deepEqual(await (await http(inbox, sibling)).json(), { items: [] });
      await checkIsolation([[url, denial, randomUUID()]]);
      assert.equal((await http(url, bearer, denial, randomUUID())).status, 403);
      await approver(false);
      assert.equal((await http(url, otherPrincipal, denial, randomUUID())).status, 403);
      await approver(true);
      assert.equal((await http(url.replace(projectId, randomUUID()), otherPrincipal, denial, randomUUID())).status, 403);
      for (const mismatch of [{ attempt_id: randomUUID() }, { parameters_sha256: '0'.repeat(64) },
        { binding: { ...denial.binding, lease_generation: denial.binding.lease_generation + 1 } }, { expected_request_revision: 2 }]) {
        assert.equal((await http(url, otherPrincipal, { ...denial, ...mismatch }, randomUUID())).status, 410);
      }
      // Roll each fence back against the same parked writer. No synthetic
      // decision can reach the connector while the worker is offline.
      await owner.transaction().execute(async tx => {
        await sql`SELECT set_config('app.organization_id',${organizationId},true),
          set_config('app.principal_id',${otherPrincipalId},true)`.execute(tx);
        const submit = async () => (await sql<{ value: unknown }>`SELECT harniqo.decide_output(
          ${projectId},${firstApproval.id},${randomUUID()},${JSON.stringify(answer(firstApproval,'allow'))}::jsonb) AS value`
          .execute(tx)).rows[0]!.value;
        for (const scenario of ['expire', 'stop', 'revoke', 'changed', 'attempt', 'generation']) {
          await sql`SAVEPOINT approval_fence`.execute(tx);
          if (scenario === 'expire') {
            await sql`UPDATE harniqo.output_approvals SET expires_at=clock_timestamp()-interval '1 second'
              WHERE id=${firstApproval.id}`.execute(tx);
            assert.equal(await submit(), 'INTERACTION_EXPIRED');
          } else {
            assert.partialDeepStrictEqual(await submit(), { decision_status: 'accepted' });
            if (scenario === 'stop') {
              await sql`UPDATE harniqo.runs SET state='stopping' WHERE id=${receipt.run_id}`.execute(tx);
            } else if (scenario === 'attempt') {
              await sql`UPDATE harniqo.runs SET active_attempt_id=${randomUUID()} WHERE id=${receipt.run_id}`.execute(tx);
              assert.equal(await submit(), 'INTERACTION_EXPIRED');
            } else if (scenario === 'revoke') {
              for (const value of [false, true]) await sql`UPDATE harniqo.project_memberships SET can_approve=${value}
                WHERE principal_id=${otherPrincipalId}::uuid AND project_id=${projectId}::uuid`.execute(tx);
            }
          }
          const observed = scenario === 'changed' ? { ...waiting, parametersSha256: '1'.repeat(64) }
            : scenario === 'generation' ? { ...waiting, generation: waiting!.generation + 1 } : waiting;
          const result = await sql<{ dispatch: unknown }>`SELECT harniqo.sync_output(${receipt.run_id},
            ${firstApproval.attempt_id},${nativeRunId},${JSON.stringify(observed)}::jsonb,NULL) AS dispatch`.execute(tx);
          assert.equal(result.rows[0]!.dispatch, null);
          const state = await sql<{state: string}>`SELECT state FROM harniqo.output_approvals WHERE id=${firstApproval.id}`.execute(tx);
          assert.equal(state.rows[0]!.state, scenario === 'expire' ? 'expired' : 'superseded');
          await sql`ROLLBACK TO SAVEPOINT approval_fence`.execute(tx);
        }
      });
      const keys = [randomUUID(), randomUUID()];
      await approver(true, principalId);
      assert.partialDeepStrictEqual(await (await http(inbox, bearer)).json(),
        { items: [{ request: firstApproval, delivery: 'waiting' }] });
      // Hold the run while both actors submit. Queue denial first so the subsequent
      // real tool retry is deterministic, independent of HTTP scheduling.
      const rivalKey = randomUUID();
      const allow = answer(firstApproval, 'allow');
      const pendingResponses: Promise<Response>[] = [];
      await owner.transaction().execute(async tx => {
        await sql`SELECT id FROM harniqo.runs WHERE id=${receipt.run_id} FOR UPDATE`.execute(tx);
        const deadline = Date.now() + 4000;
        async function queue(response: Promise<Response>) {
          pendingResponses.push(response);
          for (;;) {
            const waiting = await sql<{n:number}>`SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%decide_output%'`.execute(admin);
            if (waiting.rows[0]?.n === pendingResponses.length) return;
            assert.ok(Date.now() < deadline, 'approval requests did not overlap at the run lock');
            await new Promise(resolve => setTimeout(resolve, 20));
          }
        }
        await queue(http(url, otherPrincipal, denial, keys[0]));
        await queue(http(url, bearer, allow, rivalKey));
        await queue(http(url, otherPrincipal, denial, keys[1]));
      });
      const [first, rival, duplicate] = await Promise.all(pendingResponses);
      const responses = [first!, duplicate!];
      assert.equal(rival!.status, 410);
      assert.equal((await http(url, bearer, allow, rivalKey)).status, 410);
      assert.partialDeepStrictEqual(await (await http(inbox, bearer)).json(),
        { items: [{ request: { id:firstApproval.id }, delivery:'accepted', decision:'deny', decided_by:otherPrincipalId }] });
      await approver(false, principalId);
      assert.deepEqual(await (await http(inbox, bearer)).json(), { items: [] });
      assert.equal((await http(url, bearer, allow, rivalKey)).status, 403);
      assert.deepEqual(responses.map(r => r.status).sort(), [202, 410]);
      const winner = responses.findIndex(r => r.status === 202);
      const decisionReceipt = await responses[winner]!.json();
      assert.deepEqual(deliveries,[]);
      // The approval transaction committed, but no worker could deliver the decision.
      await crashApi();
      workbench = await loadWorkbench(discovery, configPath, urlPath, assetsFile,temp);
      workbench.writeDiagnostic = line => diagnostics.push(JSON.parse(line));
      server = createControlPlane(discovery, tls, workbench);
      await server.listen({host, port:Number(new URL(origin).port)});
      const replay = await http(url, otherPrincipal, denial, keys[winner]);
      assert.equal(replay.status,202);
      assert.deepEqual(await replay.json(),decisionReceipt);
      if (desktopRecovery) await desktopApproval(firstApproval,'verifyDenial');
      assert.equal((await http(url, otherPrincipal, { ...denial, decision: 'allow' }, keys[winner])).status, 409);
      const initialWorker = startWorkerProcess();
      const nextApproval = await pollApproval();
      assert.notEqual(nextApproval.id, firstApproval.id);
      assert.notEqual(nextApproval.parameters_sha256, firstApproval.parameters_sha256);
      const stale = await http(respondPath(nextApproval), otherPrincipal, answer(firstApproval,'allow'), randomUUID());
      assert.equal(stale.status, 410);
      assert.deepEqual(await pollApproval(), nextApproval);
      assert.deepEqual(deliveries, ['deny']);
      if (desktopRecovery) await desktopApproval(nextApproval,'allow');
      else assert.equal((await http(respondPath(nextApproval), otherPrincipal, answer(nextApproval, 'allow'), randomUUID())).status, 202);
      await Promise.race([
        artifactPutPending,
        once(initialWorker, 'exit', { signal: AbortSignal.timeout(10_000) }).then(() => {
          throw new Error('fixture_worker_exited_before_artifact_write');
        }),
      ]);
      assert.deepEqual(deliveries, ['deny', 'allow']);
      assert.equal(nextApproval.attempt_id,firstApproval.attempt_id);
      for (const [request, action] of [[firstApproval,'denied'],[nextApproval,'allowed']] as const) {
        const audit = await sql<{action:string; actor:string|null; command_id:string|null}>`
          SELECT action,actor,command_id FROM harniqo.output_approval_audit
          WHERE approval_id=${request.id} ORDER BY seq`.execute(owner);
        assert.deepEqual(audit.rows.filter(row=>row.action!=='rejected').map(row=>row.action),
          ['pending',action,'dispatched','received']);
        assert.ok(audit.rows.some(row=>row.action==='rejected' && row.actor===otherPrincipalId));
        if (request === firstApproval) assert.ok(audit.rows.some(row => row.action === 'rejected' && row.actor === principalId));
        const command = audit.rows.at(-1)!.command_id;
        assert.ok(command);
        assert.ok(audit.rows.filter(row=>[action,'dispatched','received'].includes(row.action))
          .every(row=>row.command_id===command && row.actor===otherPrincipalId));
      }
      console.log(JSON.stringify({scope:'AC-10', tool:'harniqo_write_output', gateway:'controlled',
        concurrentActors:2, rivalAllow:rival!.status, revoked:403, deniedFiles:0, stalePrompt:'conflict', expiredDecision:'invalid_input', staleResponse:stale.status, writtenBytes:outputBytes.length, auditedDecisions:2}));
      assert.equal(starts,1);
      console.log(JSON.stringify({scope:'approval process recovery', apiKills:2, pendingRestored:true,
        cursorResumed:true, decisionReplayed:true, desktopApprover:desktopRecovery, starts, deliveries}));
      const seen = await (await http(inbox, otherPrincipal)).json() as { items: { delivery: string; decided_by: string }[] };
      assert.equal(seen.items.length, 2);
      assert.ok(seen.items.every(item => item.delivery === 'received' && item.decided_by === otherPrincipalId));
      await approver(false);
      assert.equal(writerStopped, true, 'the exact native writer must stop before any artifact PUT');
      const beforeCrash = await (await http(runPath(receipt.run_id), bearer)).json() as {
        run: { id: string; state: string; active_attempt_id: string };
      };
      recoveredAttemptId = beforeCrash.run.active_attempt_id;
      assert.equal(beforeCrash.run.id, receipt.run_id);
      assert.match(recoveredAttemptId, /^[0-9a-f-]{36}$/u);
      assert.notEqual(beforeCrash.run.state, 'succeeded');
      assert.deepEqual(await (await http(runPath(receipt.run_id) + '/artifacts', bearer)).json(), { artifacts: [] });
      assert.ok((await readdir(workspaceDirectory)).includes('harniqo-run-' + recoveredAttemptId),
        'no publication ACK means the stopped writer cache is still present');
      assert.ok((await readdir(stateDirectory)).includes('artifacts-' + recoveredAttemptId));
      await stopWorkerProcess('SIGKILL');
      assert.equal(initialWorker.signalCode, 'SIGKILL', 'this is a real process death, not a caught exception');
      const abandoned = await sql<{ token: string; claimed: boolean }>`SELECT writer_token AS token,
        claim_until > statement_timestamp() AS claimed FROM harniqo.workbench_objects
        WHERE run_id=${receipt.run_id}::uuid AND attempt_id=${recoveredAttemptId}::uuid AND purpose='artifact'`.execute(owner);
      assert.equal(abandoned.rows.length, 1);
      assert.match(abandoned.rows[0]!.token, /^[0-9a-f-]{36}$/u);
      assert.equal(abandoned.rows[0]!.claimed, true, 'SIGKILL left its live persistent publication claim');
      // Restart the connector too: succeeding now must use persisted result and
      // stop proof, not any surviving in-memory native object.
      await connector.close();
      executionExpired = true;
      connector = openHermesConnector(connectorOptions);
      await new Promise<void>((resolve, reject) => {
        connector!.server.once('error', reject);
        connector!.server.listen(10076, host, resolve);
      });
      await sql`UPDATE harniqo.hermes_execution_bindings SET ready_until=NULL`.execute(owner);
      // Owner-only test clock advance, not a claim about waiting through a real
      // 60-second outage. Preserve the independent 15-minute object GC grace.
      await sql`UPDATE harniqo.workbench_objects SET claim_until=statement_timestamp()-interval '1 second'
        WHERE run_id=${receipt.run_id}::uuid AND attempt_id=${recoveredAttemptId}::uuid AND purpose='artifact'`.execute(owner);
      startWorkerProcess();
    }
    const deadline = Date.now() + (liveCredentials ? 90_000 : 10_000);
    for (;;) {
      const response = await http(projectPath + '/runs/' + receipt.run_id, bearer);
      const snapshot = await response.json() as { run: { state: string } };
      if (snapshot.run.state === 'succeeded') break;
      if (workerProcess) {
        assert.equal(workerProcess.exitCode, null, 'restarted Worker must remain alive');
        assert.equal(workerProcess.signalCode, null);
      }
      assert.ok(Date.now() < deadline, 'background workbench task must finish');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!liveCredentials) assert.equal(starts, 1);
    if (!liveCredentials) {
      const usageWriter = database(workerUrl);
      try {
        await verifyRunUsage(usageWriter, { organizationId, projectId, principalId, runId: receipt.run_id, attemptId: recoveredAttemptId! },
          nativeRunId, () => http(usagePath, bearer));
        assert.deepEqual(await (await http(usagePath + '?cursor=' + recoveredAttemptId, bearer)).json(),
          { run_id: receipt.run_id, records: [], next_cursor: null });
      } finally { await usageWriter.destroy(); }
    }
    await checkBudget(bearer, 1, 0);
    const finished = await http(projectPath + '/runs/' + receipt.run_id, bearer);
    assert.equal(finished.status, 200);
    assert.equal((await finished.json() as { run: { state: string } }).run.state, 'succeeded');
    const inputsUrl = projectPath + '/runs/' + receipt.run_id + '/branch-inputs';
    const branchInputs = await http(inputsUrl,bearer);
    assert.equal(branchInputs.status,200);
    assert.partialDeepStrictEqual(await branchInputs.json(),{id:submission.input_snapshot_id,files:[{size_bytes:inputBytes.length}]});
    assert.equal((await http(inputsUrl,otherPrincipal)).status,404);
    const finalPage = await http(projectPath + '/runs/' + receipt.run_id + '/events?after=0&limit=16', bearer);
    assert.equal(finalPage.status, 200);
    const page = await finalPage.json() as { events: { source?: { type: string; payload: { text?: string } } }[] };
    assert.equal(page.events.find(event => event.source?.type === 'text.delta')?.source?.payload.text, fixtureReply);
    if (!liveCredentials) {
      assert.ok(page.events.every(event => !('native_log' in event)));
      const logPath = runPath(receipt.run_id) + '/events?after=0&limit=16&include_native=true';
      assert.equal((await http(logPath, otherPrincipal)).status, 404);
      assert.equal((await http(logPath, denied)).status, 403);
      const logPage = await http(logPath, bearer);
      assert.equal(logPage.status, 200);
      const logs = await logPage.json() as { events: {native_log?:object}[] };
      assert.deepEqual(logs.events.map(e=>e.native_log).filter(Boolean),[
        {run_id:nativeRunId,seq:0,event:'message.delta'},
        {run_id:nativeRunId,seq:1,event:'tool.started',tool:'read_file',tool_call_id:'call_read'},
        {run_id:nativeRunId,seq:2,event:'tool.completed',tool_call_id:'call_read',error:false,duration:0.05},
      ]);
      assert.deepEqual(page.events.filter(event => event.source?.type === 'text.preview_delta')
        .map(event => event.source?.payload.text), ['Inspecting input']);
      assert.deepEqual(page.events.find(event => event.source?.type === 'tool.started')?.source?.payload,
        { tool_call_id: 'call_read', tool_name: 'read_file', parameters_observed: false });
      assert.deepEqual(page.events.find(event => event.source?.type === 'tool.completed')?.source?.payload,
        { tool_call_id: 'call_read', outcome: 'succeeded', elapsed_ms: 50 });
    }
    const streamPath = runPath(receipt.run_id) + '/stream';
    const streamUrl = origin + streamPath;
    assert.equal((await http(streamPath)).status, 401);
    assert.equal((await http(streamPath, otherPrincipal)).status, 404);
    assert.equal((await http(streamPath, denied)).status, 403);
    for (const [query, lastId] of [['?after=1', '2'], ['', '01'], ['', '9007199254740992'], ['?after=1&after=2', '1']]) {
      const invalid = await fetch(streamUrl + query, {
        headers: { authorization: 'Bearer ' + bearer, 'last-event-id': lastId! }, signal: AbortSignal.timeout(3000),
      });
      assert.equal(invalid.status, 400);
      assert.partialDeepStrictEqual(await invalid.json(), { code: 'VALIDATION_FAILED' });
    }
    const replayStream = await openEventProbe(streamUrl + '?after=1', bearer, '1');
    try {
      for (const event of page.events.slice(1)) assert.deepEqual(await replayStream.event(), event);
    } finally { await replayStream.close(); }
    if (liveCredentials) {
      const native = await sql<{ native_run_id: string; native_session_id: string }>`
        SELECT native_run_id, native_session_id FROM harniqo.hermes_attempts WHERE run_id = ${receipt.run_id}::uuid`.execute(owner);
      console.log(JSON.stringify({ liveHarness: true, runId: receipt.run_id, ...native.rows[0],
        requestedModel, replyMatched: true, terminalWriterStopped: true, servedModelReported: false }));
    }
    if (!liveCredentials) {
      const artifactsResponse=await http(runPath(receipt.run_id)+'/artifacts',bearer);assert.equal(artifactsResponse.status,200);
      const {artifacts}=await artifactsResponse.json() as {artifacts:{id:string;owner:{kind:string;run_id:string;attempt_id:string};file:{sha256:string}}[]};
      assert.equal(artifacts.length,1);assert.equal(artifacts[0]!.owner.kind,'agent_attempt');
      artifactId=artifacts[0]!.id;
      assert.equal(artifactPuts,1,'hard exit and publication rollback must reuse the original artifact object');
      assert.equal(artifacts[0]!.owner.attempt_id,recoveredAttemptId);
      assert.equal(authorizeCallsAfterExpiry,0,'recovery must not allocate or renew execution authorization');
      assert.equal(artifacts[0]!.owner.run_id,receipt.run_id);
      const path=projectPath+'/artifacts/'+artifacts[0]!.id+'/content';
      assert.equal((await http(path,otherPrincipal)).status,404);
      await checkIsolation([[runPath(receipt.run_id) + '/artifacts'], [path]]);
      // Comparison viewers use these same endpoints. A project grant alone is
      // insufficient before team sharing starts or after membership is lost.
      const filesPath=runPath(receipt.run_id)+'/artifacts';
      assert.equal((await http(filesPath,otherPrincipal)).status,404);
      await sql`INSERT INTO harniqo.teams(organization_id,name,issuer) VALUES(${organizationId},'shared files',${issuer})`.execute(owner);
      await sql`INSERT INTO harniqo.team_projects VALUES(${organizationId},${projectId},'shared project')`.execute(owner);
      await sql`INSERT INTO harniqo.team_members VALUES(${organizationId},${otherPrincipalId},'member')`.execute(owner);
      try {
        const listed=await http(filesPath,otherPrincipal);
        assert.equal(listed.status,200);
        assert.deepEqual(await listed.json(),{artifacts});
        const shared=await http(path,otherPrincipal);
        assert.equal(shared.status,200);
        assert.deepEqual(Buffer.from(await shared.arrayBuffer()),outputBytes);
        await checkIsolation([[filesPath],[path]]);
        await downloads.verify(origin + path, otherPrincipal, shared.headers.get('etag')!, async () => {
          await sql`DELETE FROM harniqo.team_members WHERE organization_id=${organizationId}
            AND principal_id=${otherPrincipalId}`.execute(owner);
        });
      } finally {
        await sql`DELETE FROM harniqo.team_members WHERE organization_id=${organizationId} AND principal_id=${otherPrincipalId}`.execute(owner);
        await sql`DELETE FROM harniqo.team_projects WHERE organization_id=${organizationId} AND project_id=${projectId}`.execute(owner);
        await sql`DELETE FROM harniqo.teams WHERE organization_id=${organizationId}`.execute(owner);
      }
      assert.equal((await http(filesPath,otherPrincipal)).status,404);
      assert.equal((await http(path,otherPrincipal)).status,404);
      await downloads.verifyIntegrity(origin + path, bearer);
      const download=await http(path,bearer);assert.equal(download.status,200);
      assert.deepEqual(Buffer.from(await download.arrayBuffer()),outputBytes);
      const range=await fetch(origin+path,{headers:{authorization:'Bearer '+bearer,range:'bytes=2-7'}});
      assert.equal(range.status,206);assert.deepEqual(Buffer.from(await range.arrayBuffer()),outputBytes.subarray(2,8));
      assert.ok(download.headers.get('content-disposition')?.startsWith('attachment;'));
      await sql`UPDATE harniqo.workbench_uploads SET expires_at=now()-interval '2 hours'`.execute(owner);
      await sql`UPDATE harniqo.workbench_objects SET gc_after=now()-interval '2 hours',writer_until=now()-interval '2 hours'`.execute(owner);
      const reclaimed=await reconcileAssets(owner,workbench!.assets!,{organizationId,projectId,principalId},{apply:true});
      assert.equal(reclaimed.failedDeletes,0);
      const afterCleanup=await http(path,bearer);assert.equal(afterCleanup.status,200);
      assert.deepEqual(Buffer.from(await afterCleanup.arrayBuffer()),outputBytes);
      assert.equal((await http(projectPath+'/input-snapshots',bearer,{upload_ids:[
        (await sql<{file_id:string}>`SELECT file_id FROM harniqo.input_snapshot_files WHERE snapshot_id=${submission.input_snapshot_id}`.execute(owner)).rows[0]!.file_id,
      ]},randomUUID())).status,201);
      const retainedFiles=(await readdir(workspaceDirectory)).filter(name=>name.startsWith('harniqo-run-'));
      assert.deepEqual(retainedFiles,[], 'published and stopped attempt files have been reclaimed');
    }
    await backgroundWorker?.stop();
    backgroundWorker = undefined;
    await stopWorkerProcess();
    workerProcess = undefined;
    await verifyRuntimeRun(url=>http(url,bearer),{organizationId,projectId,sessionId,runId:receipt.run_id,
      harness:'hermes',state:'succeeded',releaseId:release.id});
    if (recoveryRoot) {
      // Stop at the first completed task, before later suites synthesize objects.
      const {capture}=await import(new URL('../desktop/scripts/recovery-drill.mjs',import.meta.url).href);
      const config=JSON.parse(await readFile(configPath,'utf8'));
      const target={api:origin,issuer,clientId:desktopClientId,subjectSha256:createHash('sha256').update('authorized').digest('hex'),
        platform:config.platform.platform_id,epoch,revision:config.platform.build_id,organization:organizationId,
        project:projectId,run:receipt.run_id,artifact:artifactId};
      const proof=await capture(target,{login:async()=>({account:{issuer,subject:'authorized'},accessToken:bearer,expiresAt:Date.now()+60000})});
      assert.equal(proof.session,sessionId);
      assert.equal(proof.inputs,1);
      assert.equal(proof.artifacts,1);
      if (process.env.HARNIQO_TEST_RESTORE_MODE === 'saas') {
        // The common route fixture also seeds an unrelated organization for
        // negative checks. Retire only its two synthetic rows before binding.
        await owner.transaction().execute(async tx => {
          await sql`DELETE FROM harniqo.external_identities WHERE organization_id=${foreignOrg}
            AND principal_id=${foreignMember}`.execute(tx);
          await sql`DELETE FROM harniqo.project_memberships WHERE organization_id=${foreignOrg}
            AND principal_id=${foreignMember} AND project_id=${projectId}`.execute(tx);
          await sql`SELECT harniqo.change_organization_admission(${organizationId},'register',0,'restore-register',600,100)`.execute(tx);
          await sql`SELECT harniqo.bind_saas_site(${organizationId},${target.platform},${epoch})`.execute(tx);
          await sql`SELECT harniqo.change_organization_admission(${organizationId},'activate',1,'restore-activate',NULL,NULL)`.execute(tx);
        });
        config.access.admission='saas';
      }
      await writeFile(join(recoveryRoot,'expected.json'),JSON.stringify({
        target,proof,config,discovery,
        owner:ownerUrl.href, control:runtimeUrl.href, scope:{organizationId,projectId,principalId},
        otherPrincipalId, run:receipt.run_id, attempt:recoveredAttemptId, snapshot:submission.input_snapshot_id,
        inputFileId, artifactId,
        input:inputBytes.toString('base64'), output:outputBytes.toString('base64'),
      }),{mode:0o600,flag:'wx'});
      return;
    }
    // A late stop is an audited no-op; stale revisions cannot rewrite a terminal result.
    const lateStopKey = randomUUID();
    const lateStop = { reason: 'user_requested', expected_run_revision: 1 };
    const lateResponse = await http(runPath(receipt.run_id) + '/stop', bearer, lateStop, lateStopKey);
    assert.equal(lateResponse.status, 202);
    const lateReceipt = await lateResponse.json();
    assert.partialDeepStrictEqual(lateReceipt, { run_id: receipt.run_id, state: 'succeeded', stop_confirmed: false });
    assert.deepEqual(await (await http(runPath(receipt.run_id) + '/stop', bearer, lateStop, lateStopKey)).json(), lateReceipt);
    await sql`UPDATE harniqo.hermes_execution_bindings SET ready_until = now() - interval '1 second'`.execute(owner);
    assert.deepEqual(await (await http(list, bearer)).json(), { deployments: [] });
    const fixturePrompt = '🧪'.repeat(201);
    const sameTimeLowId = '10000000-0000-4000-8000-000000000001';
    const sameTimeHighId = '10000000-0000-4000-8000-000000000002';
    const olderHighId = '10000000-0000-4000-8000-000000000003';
    await sql`INSERT INTO harniqo.runs (
      organization_id, project_id, principal_id, id, session_id, workspace_id, deployment_revision_id,
      configuration_revision_id, input_snapshot_id, budget_policy_id, execution_target_id, required_capabilities,
      prompt, state, revision, last_seq, accepted_at, ended_at
    ) SELECT r.organization_id, r.project_id, r.principal_id, previous.id, r.session_id, r.workspace_id,
      r.deployment_revision_id, r.configuration_revision_id, r.input_snapshot_id, r.budget_policy_id,
      r.execution_target_id, ARRAY[]::text[], ${fixturePrompt}, 'failed', 1, 1, previous.accepted_at, previous.accepted_at
    FROM harniqo.runs r CROSS JOIN (VALUES
      (${sameTimeLowId}::uuid, '2024-01-01T00:00:00.123456Z'::timestamptz),
      (${sameTimeHighId}::uuid, '2024-01-01T00:00:00.123456Z'::timestamptz),
      (${olderHighId}::uuid, '2024-01-01T00:00:00.123455Z'::timestamptz)
    ) previous(id, accepted_at) WHERE r.id = ${receipt.run_id}::uuid`.execute(owner);

    // A page stays readable with no live worker lease and without submit permission.
    await sql`UPDATE harniqo.project_memberships SET can_submit = false
      WHERE principal_id = ${principalId}::uuid`.execute(owner);
    // Read-only access still permits recovery of the caller's own receipt, never a replay.
    assert.equal((await http(sessionPath + '/runs', bearer, submission, key)).status, 403);
    const firstTasks=await (await http(taskUrl+'?limit=2',bearer)).json() as typeof tasks;
    assert.deepEqual(firstTasks.items.map(t=>t.id),[receipt.run_id,sameTimeHighId]);
    const lastTasks=await (await http(taskUrl+'?limit=2&cursor='+firstTasks.next_cursor,bearer)).json() as typeof tasks;
    assert.deepEqual(lastTasks.items.map(t=>t.id),[sameTimeLowId,olderHighId]);
    assert.equal((await http(taskUrl+'?filter=unread&cursor='+firstTasks.next_cursor,bearer)).status,400);
    assert.equal((await http(taskUrl+selectedProject+'&cursor='+firstTasks.next_cursor,bearer)).status,400);
    const matchTasks=await (await http(taskUrl+'/search',bearer,{text:'🧪'})).json() as typeof tasks;
    assert.ok(matchTasks.items.some(t=>t.id===sameTimeHighId));
    const historyResponse = await http(history + '?limit=2', bearer);
    assert.equal(historyResponse.status, 200);
    assert.equal(historyResponse.headers.get('cache-control'), 'no-store');
    const historyPage = await historyResponse.json() as {
      runs: { id: string; state: string; prompt_preview: string }[]; next_cursor: string;
    };
    assert.deepEqual(historyPage.runs.map(run => run.id), [receipt.run_id, sameTimeHighId]);
    assert.equal(historyPage.runs[0]?.state, 'succeeded');
    assert.equal(historyPage.runs[1]?.prompt_preview, '🧪'.repeat(200));
    assert.match(historyPage.next_cursor, /^[A-Za-z0-9_-]+$/u);
    const next = await http(`${history}?limit=2&cursor=${historyPage.next_cursor}`, bearer);
    assert.equal(next.status, 200);
    const lastHistoryPage = await next.json() as typeof historyPage;
    assert.deepEqual(lastHistoryPage.runs.map(run => run.id), [sameTimeLowId, olderHighId]);
    assert.equal(lastHistoryPage.next_cursor, null);
    assert.equal((await http(`${history}?limit=51`, bearer)).status, 400);
    assert.equal((await http(`${history}?cursor=invalid`, bearer)).status, 400);
    const anotherSessionHistory = `${projectPath}/sessions/${randomUUID()}/runs`;
    assert.equal((await http(`${anotherSessionHistory}?cursor=${historyPage.next_cursor}`, bearer)).status, 400);
    assert.equal((await http(anotherSessionHistory, bearer)).status, 404);

    const defaultSnapshot = await (await http(runPath(sameTimeLowId), bearer)).json() as object;
    assert.equal(Object.hasOwn(defaultSnapshot, 'prompt'), false);
    const fullSnapshot = await http(runPath(sameTimeLowId) + '?include_prompt=true', bearer);
    assert.equal(fullSnapshot.status, 200);
    assert.equal((await fullSnapshot.json() as { prompt: string }).prompt, fixturePrompt);
    assert.equal((await http(runPath(sameTimeLowId) + '?include_prompt=true', otherPrincipal)).status, 404);

    // Expired replay cursors recover the exact persisted reply even when the
    // native runtime is offline and this principal only has read permission.
    const outputPath = runPath(receipt.run_id) + '?include_prompt=true&include_output=true';
    const outputResponse = await http(outputPath, bearer);
    assert.equal(outputResponse.status, 200);
    const outputSnapshot = await outputResponse.json() as {
      run: { id: string; state: string }; prompt: string; last_seq: number; output: { text: string; through_seq: number };
    };
    const bound = await sql<{attempt_id:string;native_run_id:string;native_session_id:string}>`
      SELECT attempt_id,native_run_id,native_session_id FROM harniqo.hermes_attempts
      WHERE run_id=${receipt.run_id}::uuid`.execute(owner);
    const {attempt_id,native_run_id,native_session_id} = bound.rows[0]!;
    assert.ok(native_run_id && native_session_id);
    assert.deepEqual((outputSnapshot as {execution?:object}).execution,{attempt_id,native_run_id});
    assert.partialDeepStrictEqual(outputSnapshot.run,{native_session:{native_id:native_session_id}});
    assert.partialDeepStrictEqual(outputSnapshot, {
      events_pruned_through: 0,
      run: { id: receipt.run_id, state: 'succeeded' }, prompt: submission.prompt,
      output: { text: fixtureReply, through_seq: outputSnapshot.last_seq },
    });
    assert.equal(Object.hasOwn(await (await http(runPath(receipt.run_id), bearer)).json(), 'output'), false);
    assert.equal((await http(outputPath, otherPrincipal)).status, 404);
    assert.equal((await http(runPath(receipt.run_id) + '?include_output=false', bearer)).status, 400);
    assert.equal((await http(outputPath + '&unexpected=true', bearer)).status, 400);
    const unprojected = await (await http(runPath(sameTimeLowId) + '?include_output=true', bearer)).json() as object;
    assert.equal(Object.hasOwn(unprojected, 'output'), false, 'an incomplete legacy history has no fabricated output');
    const atDiagnosticPicker=async(change:'prune'|'revoke',mutate:()=>Promise<void>)=>{
      if(!desktopRecovery||recoveryRoot) return mutate();
      const fixture=new URL('../desktop/.test-build/tests/diagnostic-retention.js',import.meta.url);
      const {checkDiagnosticRetention}=await import(fixture.href);
      await checkDiagnosticRetention(origin,bearer,temp,receipt.run_id,
        [organizationId,projectId,principalId,sessionId,attempt_id,native_run_id,native_session_id,
          submission.prompt,fixtureReply,'read_file'],change,mutate);
    };
    await atDiagnosticPicker('prune',()=>owner.transaction().execute(async tx => {
      await sql`SELECT id FROM harniqo.runs WHERE id = ${receipt.run_id}::uuid FOR UPDATE`.execute(tx);
      await sql`UPDATE harniqo.runs SET events_pruned_through = last_seq WHERE id = ${receipt.run_id}::uuid`.execute(tx);
      await sql`DELETE FROM harniqo.run_events WHERE run_id = ${receipt.run_id}::uuid`.execute(tx);
    }));
    const expiredPath = runPath(receipt.run_id) + '/events?after=0&limit=4';
    const expired = await http(expiredPath, bearer);
    assert.equal(expired.status, 410);
    assert.equal(expired.headers.get('cache-control'), 'no-store');
    assert.partialDeepStrictEqual(await expired.json(), { code: 'CURSOR_EXPIRED', retry_class: 'after_reconciliation' });
    const expiredStream = await http(streamPath + '?after=0', bearer);
    assert.equal(expiredStream.status, 410);
    assert.partialDeepStrictEqual(await expiredStream.json(), { code: 'CURSOR_EXPIRED', retry_class: 'after_reconciliation' });
    const resynced = await (await http(outputPath, bearer)).json();
    assert.partialDeepStrictEqual(resynced, {
      events_pruned_through: outputSnapshot.last_seq,
      activity: { pruned: true, tools: [], has_earlier: false },
      run: outputSnapshot.run, prompt: submission.prompt, last_seq: outputSnapshot.last_seq, output: outputSnapshot.output,
    });
    const tail = await http(runPath(receipt.run_id) + '/events?after=' + outputSnapshot.last_seq, bearer);
    assert.equal(tail.status, 200);
    assert.deepEqual(await tail.json(), { run_id: receipt.run_id, events: [], next_after: outputSnapshot.last_seq, has_more: false });
    assert.equal((await http(expiredPath, otherPrincipal)).status, 404, 'retention metadata must not disclose another principal Run');
    if (desktopRecovery) {
      // A clean profile with no submission ticket must recover even after pruning.
      await desktopPhase({history:{state:'succeeded',runId:receipt.run_id,attemptId:attempt_id,
        reply:fixtureReply,nativeRunId:native_run_id,nativeSessionId:native_session_id}});
      await desktopPhase({expected: {id: receipt.run_id, reply: fixtureReply}});
      assert.equal(starts, 1);
      console.log(JSON.stringify({scope:'desktop receipt recovery',processes:2,readOnly:true,pruned:true,starts}));
    }
    assert.equal((await http(sessionPath + '/run-submissions:lookup', otherPrincipal, undefined, key)).status, 404);
    const readOnlyReceipt = await http(sessionPath + '/run-submissions:lookup', bearer, undefined, key);
    assert.equal(readOnlyReceipt.status, 200);
    assert.deepEqual(await readOnlyReceipt.json(), receipt);
    const revocableStream = await openEventProbe(streamUrl, bearer, String(outputSnapshot.last_seq));
    const shortSession = await jwt('authorized', 'Bearer', '3 seconds');
    const expiringStream = await openEventProbe(streamUrl, shortSession, String(outputSnapshot.last_seq));
    await expiringStream.expectClosed();
    assert.equal((await http(streamPath + '?after=' + outputSnapshot.last_seq, shortSession)).status, 401);
    const beforeRevoke=await http(taskUrl,bearer);
    const lastTaskTag=beforeRevoke.headers.get('etag')!;
    assert.match(lastTaskTag,/^"[0-9a-f]{64}"$/u);
    const snapshot=await beforeRevoke.json() as typeof tasks;
    assert.ok(snapshot.unread_count>0 && snapshot.items[0]?.id===receipt.run_id);
    assert.equal((await conditional(bearer,lastTaskTag)).status,304);
    let revokedAt=0;
    await atDiagnosticPicker('revoke',async()=>{
      await sql`UPDATE harniqo.project_memberships SET can_read = false
        WHERE principal_id = ${principalId}::uuid`.execute(owner);
      revokedAt=performance.now();
    });
    await revocableStream.expectClosed();
    assert.ok(performance.now() - revokedAt < 5000, 'active stream observes revocation inside the 5s window');
    assert.equal((await http(sessionPath + '/run-submissions:lookup', bearer, undefined, key)).status, 403);
    const revokedTasks=await conditional(bearer,lastTaskTag);
    assert.equal(revokedTasks.status,200);
    assert.notEqual(revokedTasks.headers.get('etag'),lastTaskTag);
    assert.deepEqual(await revokedTasks.json(),emptyTasks);
    for (const response of [
      await http(taskUrl+'?limit=2&cursor='+firstTasks.next_cursor,bearer),
      await http(taskUrl+'/search'+selectedProject,bearer,{text:'session:'+sessionId}),
      await http(taskUrl+'/search',bearer,{text:receipt.run_id}),
    ]) {
      assert.equal(response.status,200);
      assert.deepEqual(await response.json(),emptyTasks);
    }
    const revokedRead=await http(readUrl,bearer,{revision:snapshot.items[0]!.revision});
    // mark_task_read conceals inaccessible records exactly like an unknown run.
    assert.equal(revokedRead.status,404);
    assert.deepEqual(await revokedRead.json(),{
      code:'NOT_FOUND',request_id:revokedRead.headers.get('x-request-id'),
      message:'The requested resource is unavailable.',retry_class:'never',
    });
    console.log(JSON.stringify({scope:'M3-06 task revocation',conditional:[304,200],cursor:0,search:0,unread:0,alerts:0,mark:revokedRead.status}));
    assert.equal((await http(streamPath, bearer)).status, 403);
    assert.equal((await http(usagePath, bearer)).status, 403);
    assert.equal((await http(budgetPath, bearer)).status, 403);
    assert.equal((await http(`${history}?cursor=${historyPage.next_cursor}`, bearer)).status, 403);
    assert.equal((await http(runPath(sameTimeLowId) + '?include_prompt=true', bearer)).status, 403);
    assert.equal((await http(outputPath, bearer)).status, 403);
    assert.equal((await http(expiredPath, bearer)).status, 403);
    assert.deepEqual(await (await http(readableList, bearer)).json(), { deployments: [] });

    if (!liveCredentials) {
      await sql`UPDATE harniqo.project_memberships SET can_read = true
        WHERE principal_id = ${principalId}::uuid`.execute(owner);
      const restoredTasks=await (await http(taskUrl+selectedProject,bearer)).json() as typeof tasks;
      assert.deepEqual(restoredTasks.items,snapshot.items);
      assert.equal(restoredTasks.unread_count,snapshot.unread_count);
      assert.equal(restoredTasks.items[0]!.unread,true,'denied mark must not advance the read receipt');
      await sql`UPDATE harniqo.project_memberships SET can_submit = true
        WHERE principal_id = ${principalId}::uuid`.execute(owner);
      assert.ok(restoredTasks.items.every(item=>item.target.can_stop===false));
      const allowed=await (await http(taskUrl+selectedProject,bearer)).json() as typeof tasks;
      assert.deepEqual(allowed.items,restoredTasks.items.map(item=>({...item,target:{...item.target,can_stop:true}})));
      console.log(JSON.stringify({scope:'M3-06 task restoration',unchangedReadReceipts:true,readOnly:true,submitRestored:true}));
      // Exercise cancellation intake with a real DB/HTTPS boundary while the worker is offline.
      await sql`UPDATE harniqo.workbench_organization_budgets SET run_limit = 2`.execute(owner);
      await sql`UPDATE harniqo.workbench_project_budgets SET run_limit = 2`.execute(owner);
      await sql`UPDATE harniqo.hermes_execution_bindings SET ready_until = now() + interval '30 seconds'`.execute(owner);
      // This separate intake fixture declares an available file-capable target.
      // The expired Worker correctly removed that capability during recovery.
      await sql`UPDATE harniqo.run_targets SET accepts_files=true WHERE session_id=${sessionId}`.execute(owner);
      const nextRunResponse = await http(history, bearer, submission, randomUUID());
      assert.equal(nextRunResponse.status, 202);
      const nextRun = await nextRunResponse.json() as { run_id: string };
      const stopPath = runPath(nextRun.run_id) + '/stop';
      const stop = { reason: 'user_requested', expected_run_revision: 1 };
      const stopKey = randomUUID();
      await sql`UPDATE harniqo.hermes_execution_bindings SET ready_until = now() - interval '1 second'`.execute(owner);
      assert.deepEqual(await (await http(readableList, bearer)).json(), {
        deployments: deployments.deployments.map(target => ({ ...target, handoff_mode: 'unavailable', can_submit: false, can_stop: true, can_upload: false })),
      });
      assert.equal((await http(stopPath, undefined, stop, stopKey)).status, 401);
      assert.equal((await http(stopPath, denied, stop, stopKey)).status, 403);
      assert.equal((await http(stopPath, otherPrincipal, stop, stopKey)).status, 403);
      assert.equal((await http(stopPath, bearer, stop)).status, 400);
      assert.equal((await http(stopPath, bearer, { ...stop, expected_run_revision: 0 }, stopKey)).status, 400);
      assert.equal((await http(stopPath, bearer, { ...stop, expected_run_revision: 2 }, stopKey)).status, 400);
      assert.equal((await http(stopPath, bearer, { ...stop, reason: 'administrator_requested' }, stopKey)).status, 400);
      assert.equal((await http(stopPath, bearer, { ...stop, reason: 'administrator_requested',
        administrator_reason:'Not a team maintainer' }, stopKey)).status, 403);
      assert.equal((await http(stopPath, bearer, { ...stop, reason: 'budget_limit' }, stopKey)).status, 403);
      assert.equal((await http(runPath(randomUUID()) + '/stop', bearer, stop, stopKey)).status, 404);
      await sql`CREATE FUNCTION harniqo.reject_stop_event() RETURNS trigger LANGUAGE plpgsql AS $body$
        BEGIN IF NEW.platform #>> '{payload,state}' = 'stopping' THEN RAISE EXCEPTION 'stop event unavailable'; END IF;
        RETURN NEW; END $body$`.execute(owner);
      await sql`CREATE TRIGGER reject_stop_event BEFORE INSERT ON harniqo.run_events
        FOR EACH ROW EXECUTE FUNCTION harniqo.reject_stop_event()`.execute(owner);
      assert.equal((await http(stopPath, bearer, stop, stopKey)).status, 500);
      assert.partialDeepStrictEqual(await (await http(runPath(nextRun.run_id), bearer)).json(), {
        run: { state: 'accepted', revision: 1 }, last_seq: 1,
      });
      await sql`DROP TRIGGER reject_stop_event ON harniqo.run_events`.execute(owner);
      await sql`DROP FUNCTION harniqo.reject_stop_event()`.execute(owner);
      const followStop = await openEventProbe(origin + runPath(nextRun.run_id) + '/stream', bearer, '1');
      const stopped = await Promise.all([http(stopPath, bearer, stop, stopKey), http(stopPath, bearer, stop, stopKey)]);
      assert.deepEqual(stopped.map(response => response.status), [202, 202]);
      const [stopReceipt, replay] = await Promise.all(stopped.map(response => response.json()));
      assert.deepEqual(stopReceipt, replay);
      assert.partialDeepStrictEqual(stopReceipt, { run_id: nextRun.run_id, state: 'stopping', stop_confirmed: false });
      assert.equal((await http(stopPath, bearer, { ...stop, expected_run_revision: 2 }, stopKey)).status, 409);
      assert.equal((await http(stopPath, bearer, stop, randomUUID())).status, 400);
      const pending = await (await http(runPath(nextRun.run_id), bearer)).json() as {
        run: unknown; last_seq: number; pending_approvals: unknown[]; pending_inputs: unknown[];
      };
      assert.partialDeepStrictEqual(pending, { run: { state: 'stopping', revision: 2, active_attempt_id: null }, last_seq: 2 });
      const stoppedEvents = await (await http(runPath(nextRun.run_id) + '/events', bearer)).json() as {
        events: { platform?: { payload: { state?: string } } }[];
      };
      assert.deepEqual(stoppedEvents.events.map(event => event.platform?.payload.state), ['accepted', 'stopping']);
      try { assert.deepEqual(await followStop.event(), stoppedEvents.events[1]); }
      finally { await followStop.close(); }
      // Revocation applies to retries too; no stale command receipt is disclosed.
      await sql`UPDATE harniqo.project_memberships SET can_submit = false WHERE principal_id = ${principalId}::uuid`.execute(owner);
      assert.equal((await http(stopPath, bearer, stop, stopKey)).status, 403);
      assert.deepEqual(await (await http(readableList, bearer)).json(), {
        deployments: deployments.deployments.map(target => ({ ...target, handoff_mode: 'unavailable', can_submit: false, can_stop: false, can_upload: false })),
      });
      assert.partialDeepStrictEqual(await (await http(runPath(nextRun.run_id), bearer)).json(), {
        run: pending.run, last_seq: pending.last_seq,
        pending_approvals: pending.pending_approvals, pending_inputs: pending.pending_inputs,
      });
      assert.equal(starts, 1, 'accepting stop while offline must not execute another native run');
      const initialRunId=receipt.run_id;
      managed=async()=>{
        const bearer=await jwt('authorized'),otherPrincipal=await jwt('other-principal');
        const rolloutWorker=database(workerUrl);
        try {
          await verifyConfigurationHttp(owner, rolloutWorker, { organizationId, projectId, principalId: otherPrincipalId },
            origin + projectPath, deployments.deployments[0]!.id, sessionId, initialRunId,
            bearer, otherPrincipal, principalId, epoch, ownerUrl, provisionerUrl, temp, tls.cert, longStream);
        } finally { await rolloutWorker.destroy(); }
        await verifyManagedPreparationHttp(owner, { organizationId, projectId, principalId: otherPrincipalId,
          platformEpoch: epoch, deploymentId: deployments.deployments[0]!.id, executionTargetId: executionId },
          { projectUrl: origin + projectPath, token: otherPrincipal, temp, certPath, keyPath, workerDatabase, provisionerUrl, gatewayUrl,
            ...(desktopRecovery && {desktopRerun:(runId:string, revision:number, retryKey:string) =>
              desktopPhase({rerun:{runId,revision,key:retryKey}})}) });
        await verifySupervisorHttp({ organizationId,projectId,principalId: otherPrincipalId,deploymentId: deployments.deployments[0]!.id,
          executionTargetId: executionId,platformEpoch: epoch }, { projectUrl: origin + projectPath,token: otherPrincipal,temp,
            ...(longStream && {desktopStream:(runId:string,lastSeq:number)=>desktopPhase({stream:{runId,lastSeq}})}),
            ...(desktopRecovery && {desktopCancellation:(runId:string,phase:'stop'|'reopen') =>
              desktopPhase({cancellation:{runId,phase}})}),
            settlePendingStop: async () => {
            const worker = database(workerUrl);
            try {
              const { rows } = await sql<{id:string}>`SELECT id FROM harniqo.commands WHERE resource_id=${nextRun.run_id}
                AND operation='submit_run'`.execute(owner);
              assert.equal(await assignHermesJob(worker, {organizationId, projectId, principalId,
                runId:nextRun.run_id,commandId:rows[0]!.id}), 'terminal');
              assert.partialDeepStrictEqual(await (await http(runPath(nextRun.run_id),bearer)).json(),
                {run:{state:'cancelled'},last_seq:3});
            } finally { await worker.destroy(); }
          },
          certPath,keyPath,ownerUrl,runnerUrl,operatorUrl,gatewayUrl,runtimeUrl,platform: JSON.parse(await readFile(configPath,'utf8')).platform });
        // After a real grading lease the initial tokens may have expired. Exercise
        // project permissions with live identities, including the denied actors.
        await verifyTrialReviews(owner,projectPath,projectId,otherPrincipalId,await jwt('other-principal'),await jwt('no-project'),http);
        assert.deepEqual(revoked.slice(0,2),['test-renew','test-access']);
        assert.ok([...memberKv.values()].some(entry=>'revoked' in entry.data && !('tokens' in entry.data)));
        nativeAdapters=checkNative;
      };
      async function checkNative() {
        await verifyOpenClaw(owner,{organizationId,principalId,epoch,ownerUrl,temp,certPath,keyPath,workerDatabase,
          bearer:await jwt('authorized'),other:await jwt('other-principal'),http});
        const handoffSource=await verifyOctop(owner,{organizationId,principalId,epoch,ownerUrl,temp,certPath,keyPath,workerDatabase,
          bearer:await jwt('authorized'),other:await jwt('other-principal'),http});
        await verifyOpenCode(owner,{organizationId,principalId,epoch,ownerUrl,temp,certPath,keyPath,workerDatabase,
          ...(desktopRecovery && {desktopExperiment:(project:string,id:string,runId:string,attemptId:string,receipt:unknown,reader=false)=>
            desktopPhase({experiment:{project,id,runId,attemptId,receipt,reader,
              output:join(temp,reader?'shared-experiment.json':'experiment.json'),trace:join(temp,reader?'shared-trial.json':'trial.json')}}),
            desktopPauseExperiment:(project:string,id:string,runId:string)=>desktopPhase({pauseExperiment:{project,id,runId}}),
            desktopRerunExperiment:(project:string,id:string,blocked:boolean)=>desktopPhase({fixedExperiment:{project,id,blocked}}),
            desktopDataset:(project:string,v1:string,v2:string,judged:string,reader:boolean)=>
              desktopPhase({datasetCheck:{project,v1,v2,judged,reader}}),
            desktopComparisonRerun:(id:string,expectedId:string|null)=>desktopPhase({comparisonRerun:{id,expectedId}}),
            desktopComparison:(project:string,id:string)=>
            desktopPhase({comparison:{project,id,output:join(temp,'comparison.json')}})}),
          bearer:await jwt('authorized'),other:await jwt('other-principal'),http},handoffSource);
        mixed=async()=>verifyPluginTrials(owner,{organizationId,principalId,epoch,ownerUrl,temp,certPath,keyPath,workerDatabase,
          bearer:await jwt('authorized'),other:await jwt('other-principal'),http},runnerUrl,
          desktopRecovery?mixedExperiment=>desktopPhase({mixedExperiment}):undefined);
      }
      shutdown=async()=>{
        await verifyStreamShutdown(origin + runPath(nextRun.run_id) + '/stream?after=3', await jwt('authorized'), () => server!.close());
        server = undefined;
      };
    }
  }
  try {
    await t.test(installedPair?'Installed OpenClaw and LangGraph experiment':'Workbench routes and recovery',
      { timeout: routeTimeout }, routes);
    if (managed) await t.test('Managed configuration, worker recovery and grading', { timeout: routeTimeout }, managed);
    if (nativeAdapters) await t.test('Native connector recovery, handoff and comparison', { timeout: routeTimeout }, nativeAdapters);
    if (mixed) await t.test('Plugin and native comparison, grading and report recovery', { timeout: mixedTimeout }, mixed);
    await shutdown?.();
  } finally {
    for(const [i,key] of ['HARNIQO_HARBOR_PYTHON','HARNIQO_HARBOR_SCRATCH'].entries()){
      if(originalHarbor[i]===undefined) delete process.env[key]; else process.env[key]=originalHarbor[i];
    }
    if(originalPlatformFile===undefined) delete process.env.HARNIQO_WORKBENCH_FILE;
    else process.env.HARNIQO_WORKBENCH_FILE=originalPlatformFile;
    if(originalAssetsFile===undefined) delete process.env.HARNIQO_ASSETS_FILE;
    else process.env.HARNIQO_ASSETS_FILE=originalAssetsFile;
    await stopWorkerProcess();
    await stopChild(apiProcess, 'SIGKILL');
    await stopChild(outputTool, 'SIGKILL');
    await server?.close();
    await workbench?.close?.();
    await backgroundWorker?.stop();
    await connector?.close();
    if (liveContainer) {
      execFileSync('docker', ['container', 'rm', '-f', liveContainer], { stdio: 'ignore', timeout: 15_000 });
    }
    if (provider) {
      const instance = provider;
      await new Promise<void>(resolve => { instance.close(() => resolve()); instance.closeAllConnections(); });
    }
    if(storage) await new Promise<void>(resolve=>{storage!.close(()=>resolve());storage!.closeAllConnections();});
    setDefaultCACertificates(ca);
    await Promise.all([owner.destroy(), admin.destroy()]);
    await removeDisposableRuntime(temp);
  }
});
