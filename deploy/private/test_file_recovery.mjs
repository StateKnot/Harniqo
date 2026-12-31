// Verify the recovered task through the normal application role, separately
// from the maintenance role that scans every published business reference.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { once } from 'node:events';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { createControlPlane } from '../../apps/control-plane/discovery.ts';
import { loadWorkbench } from '../../apps/control-plane/workbench-runtime.ts';
import { capture } from '../../apps/desktop/scripts/recovery-drill.mjs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { loadS3ObjectStore } from '../../apps/control-plane/workbench-assets/object-store.ts';
import { checkRestoredFiles } from '../../apps/control-plane/workbench-assets/recovery.ts';
import { checkedBytes, listArtifacts, listRunInputs, readArtifact, readRunInput } from '../../apps/control-plane/workbench-assets/store.ts';
import { guardConnection } from '../../apps/control-plane/release-schema.ts';

const require = createRequire(new URL('../../apps/control-plane/package.json', import.meta.url));
const { Kysely, PostgresDialect } = require('kysely');
const { Pool } = require('pg');
const root = process.argv[2];
const data = JSON.parse(await readFile(join(root,'expected.json'),'utf8'));
const { scope, run } = data;
const mode = process.argv[3] ?? 'private';
assert.ok(['private','saas'].includes(mode));
assert.equal(data.config.access.admission ?? 'private',mode);
const site = {organizationId:scope.organizationId,platformId:data.target.platform,platformEpoch:data.target.epoch};
for (const [url, role] of [[data.owner,'harniqo_migrator'],[data.control,'harniqo_control']]) {
  const db = new URL(url);
  assert.equal(db.host,'127.0.0.1:10092');
  assert.equal(db.pathname,'/harniqo_workbench_route_test');
  assert.equal(db.username,role);
}
async function checkSharing(project, token) {
  const files = [
    ['/runs/'+run+'/inputs/'+data.inputFileId+'/content', data.input],
    ['/artifacts/'+data.artifactId+'/content', data.output],
  ];
  const get = (path, etag) => fetch(project+path, {
    headers: {authorization:'Bearer '+token, ...(etag ? {range:'bytes=2-', 'if-range':etag} : {})},
    redirect:'error', signal:AbortSignal.timeout(5000),
  });
  const deny = async (path, status, etag) => {
    const response = await get(path,etag);
    assert.equal(response.status,status);
    for (const header of ['content-disposition','content-range','etag','accept-ranges']) {
      assert.equal(response.headers.get(header),null);
    }
    assert.partialDeepStrictEqual(await response.json(),{code:status===403 ? 'FORBIDDEN' : 'NOT_FOUND'});
  };
  for (const [path] of files) await deny(path,404);

  // Only change the disposable restored database. Keep the very same token
  // and ETags across the permission change, including on resume.
  const owner = new Pool({connectionString:data.owner,max:1,onConnect:guardConnection});
  const {organizationId,projectId} = scope;
  const tags = new Map();
  try {
    await owner.query("SELECT harniqo.initialize_team($1,$2,'shared files')",[organizationId,scope.principalId]);
    for (const [path, encoded] of files) {
      const expected = Buffer.from(encoded,'base64');
      const response = await get(path);
      assert.equal(response.status,200);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()),expected);
      const etag = response.headers.get('etag');
      assert.ok(etag);
      tags.set(path,etag);
      const partial = await get(path,etag);
      assert.equal(partial.status,206);
      assert.equal(partial.headers.get('content-range'),`bytes 2-${expected.length-1}/${expected.length}`);
      assert.deepEqual(Buffer.from(await partial.arrayBuffer()),expected.subarray(2));
    }
    await owner.query("SELECT harniqo.team_apply($1,$2,$3,'{}'::text[])",
      [organizationId,projectId,data.otherPrincipalId]);
    for (const [path,etag] of tags) {
      await deny(path,403);
      await deny(path,403,etag);
    }
  } finally {
    await owner.end();
  }
}

// Issue fresh test tokens after the source API, signer and volumes are gone.
// Membership, scoped Run history and downloads all come from the restored services.
async function replay() {
  const {config,discovery,target,proof}=data;
  assert.equal(target.api,'https://127.0.0.1:10073');
  assert.equal(config.access.jwksUri,'https://127.0.0.1:10074/jwks');
  const {generateKeyPair,exportJWK,SignJWT}=require('jose');
  const {publicKey,privateKey}=await generateKeyPair('RS256');
  const jwks=JSON.stringify({keys:[{...await exportJWK(publicKey),kid:'restored',alg:'RS256',use:'sig'}]});
  const key=join(root,'probe.key'),cert=join(root,'probe.pem');
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',key,'-out',cert,
    '-days','1','-subj','/CN=recovery-test','-addext','subjectAltName=IP:127.0.0.1'],{stdio:'ignore'});
  const tls={key:await readFile(key),cert:await readFile(cert)};
  const ca=getCACertificates();
  const issuer=createServer(tls,(req,res)=>{
    if(req.url==='/jwks') res.writeHead(200,{'content-type':'application/json'}).end(jwks);
    else res.writeHead(404).end();
  });
  const file=join(root,'probe.json'),url=join(root,'probe.database-url');
  await writeFile(file,JSON.stringify(config),{mode:0o600,flag:'wx'});
  await writeFile(url,data.control,{mode:0o600,flag:'wx'});
  const wb=await loadWorkbench(discovery,file,url,join(root,'assets.json'));
  const api=createControlPlane(discovery,tls,wb);
  try {
    setDefaultCACertificates([...ca,tls.cert]);
    issuer.listen(10074,'127.0.0.1');
    await once(issuer,'listening');
    await api.listen({port:10073,host:'127.0.0.1'});
    const token=subject=>new SignJWT({typ:'Bearer',azp:target.clientId})
      .setProtectedHeader({kid:'restored',alg:'RS256',typ:'JWT'}).setIssuer(target.issuer)
      .setAudience(config.access.audience).setSubject(subject).setIssuedAt().setExpirationTime('1 minute').sign(privateKey);
    const login=async()=>({account:{issuer:target.issuer,subject:'authorized'},
      accessToken:await token('authorized'),expiresAt:Date.now()+60000});
    assert.deepEqual(await capture(target,{login}),proof);
    const other=await token('other-principal');
    const project=target.api+'/v1/organizations/'+target.organization+'/projects/'+target.project;
    await checkSharing(project,other);
    assert.deepEqual(await capture(target,{login}),proof);
  } finally {
    issuer.close();
    issuer.closeAllConnections();
    await api.close();
    await wb.close();
    setDefaultCACertificates(ca);
  }
}

const store = await loadS3ObjectStore(join(root,'assets.json'));
const pool = new Pool({connectionString:data.control,max:1,onConnect:guardConnection});
const db = new Kysely({dialect:new PostgresDialect({pool})});
try {
  const scan = await checkRestoredFiles(data.owner,store,mode==='saas' ? site : undefined);
  // The wrong restore procedure must fail before the first object read.
  const noReads = {get() {assert.fail('unexpected storage read');}};
  await assert.rejects(checkRestoredFiles(data.owner,noReads,mode==='saas' ? undefined : site),/RESTORED_SITE_MISMATCH/);
  if (mode==='saas') {
    await assert.rejects(checkRestoredFiles(data.owner,noReads,{...site,platformEpoch:run}),/RESTORED_SITE_MISMATCH/);
  }
  const bytes = Buffer.byteLength(data.input,'base64') + Buffer.byteLength(data.output,'base64');
  assert.deepEqual(scan,{inputs:1,artifacts:1,bytes:String(bytes)});
  await assert.rejects(checkRestoredFiles(data.control,store), /asset_lifecycle_owner_required/);
  const inputs = await listRunInputs(db,scope,run);
  assert.equal(inputs.snapshot.id,data.snapshot);
  assert.equal(inputs.snapshot.files.length,1);
  const file = inputs.snapshot.files[0].file_object_id;
  const { artifacts } = await listArtifacts(db,scope,run);
  assert.equal(artifacts.length,1);
  const artifact = artifacts[0];
  assert.equal(file,data.inputFileId);
  assert.equal(artifact.id,data.artifactId);
  assert.deepEqual(artifact.owner,{kind:'agent_attempt',run_id:run,attempt_id:data.attempt});
  const other = {...scope,principalId:data.otherPrincipalId};
  await assert.rejects(readRunInput(db,other,run,file),{code:'NOT_FOUND'});
  await assert.rejects(readArtifact(db,other,artifact.id),{code:'NOT_FOUND'});
  async function compare(row,expected) {
    const signal = AbortSignal.timeout(15000);
    const chunks = [];
    for await (const part of checkedBytes(await store.get(row.object_key,signal),row,signal)) chunks.push(part);
    assert.ok(Buffer.concat(chunks).equals(Buffer.from(expected,'base64')));
  }
  await compare(await readRunInput(db,scope,run,file),data.input);
  await compare(await readArtifact(db,scope,artifact.id),data.output);
  await replay();
  console.log(JSON.stringify({scope:'restored file task',scan,snapshot:true,attempt:true,
    mode,wrongModeRejected:true,restoredHttpsHistoryAndFiles:true,otherPrincipalHttpsDenied:true,
    sharedDownloads:true,sharedResume:true,revokedDownloadsDenied:true,revokedResumeDenied:true,
    otherPrincipalDenied:true,maintenanceRoleRequired:true,bytesMatched:true}));
} finally {
  await db.destroy();
  store.close();
}
