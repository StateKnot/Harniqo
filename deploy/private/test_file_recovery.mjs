// Verify the recovered task through the normal application role, separately
// from the maintenance role that scans every published business reference.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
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
for (const [url, role] of [[data.owner,'harniqo_migrator'],[data.control,'harniqo_control']]) {
  const db = new URL(url);
  assert.equal(db.host,'127.0.0.1:10092');
  assert.equal(db.pathname,'/harniqo_workbench_route_test');
  assert.equal(db.username,role);
}
const store = await loadS3ObjectStore(join(root,'assets.json'));
const pool = new Pool({connectionString:data.control,max:1,onConnect:guardConnection});
const db = new Kysely({dialect:new PostgresDialect({pool})});
try {
  const scan = await checkRestoredFiles(data.owner,store);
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
  console.log(JSON.stringify({scope:'restored file task',scan,snapshot:true,attempt:true,
    otherPrincipalDenied:true,maintenanceRoleRequired:true,bytesMatched:true}));
} finally {
  await db.destroy();
  store.close();
}
