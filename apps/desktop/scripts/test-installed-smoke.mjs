import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { releaseIdentity, verifyFiles } from './installed-smoke.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const common = {appId:'org.harniqo.desktop', appName:'Harniqo', version:'1.0.0', sourceDirty:false,
  sbomSha256:hash('components'), noticeSha256:hash('licenses'),
  sourceCommit:'a'.repeat(40), sourceInputHash:hash('inputs'), sha256:hash('package')};
const updatePolicy = {origin:'https://example.invalid',channel:'preview',
  publicKey:generateKeyPairSync('ed25519').publicKey.export({format:'der',type:'spki'}).toString('base64')};
const windows = {...common,updatePolicy,platform:'win32',arch:'x64',packageFormat:'msix',file:'Harniqo-1.0.0-windows-x64.msix',
  checkOnly:false,timestampVerified:true,packageName:'StateKnot.Harniqo',packageVersion:'1.0.0.0',asarSha256:hash('archive')};
const ubuntu = {...common,platform:'linux',arch:'x64',packageFormat:'deb',commit:common.sourceCommit,
  inReleaseSha256:hash('signed snapshot'),asarSha256:hash('archive')};
const mac = arch => ({...common,updatePolicy,platform:'darwin',arch,packageFormat:'pkg',file:'Harniqo-1.0.0-macos-'+arch+'.pkg',
  appSubmission:randomUUID(),installerSubmission:randomUUID(),asarHash:hash('archive')});

for (const receipt of [mac('arm64'),mac('x64'),windows,ubuntu]) {
  test('installed identity and two independent hashes for '+receipt.platform+' '+receipt.arch, async t => {
    const {platform,arch} = receipt;
    const expected = releaseIdentity(receipt,platform,arch);
    assert.equal(expected.updateChannel,receipt.updatePolicy?.channel);
    assert.equal(expected.sourceInputHash,common.sourceInputHash);
    assert.throws(()=>releaseIdentity({...receipt,sourceDirty:true},platform,arch));
    assert.throws(()=>releaseIdentity(receipt,platform,arch==='x64'?'arm64':'x64'));
    const dir = await mkdtemp(path.join(os.tmpdir(),'installed-check-'));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const installer = path.join(dir,'installer'), archive = path.join(dir,'archive');
    await writeFile(installer,'package');
    await writeFile(archive,'archive');
    assert.deepEqual(await verifyFiles(receipt,installer,archive),{installerSha256:hash('package'),asarSha256:hash('archive')});
    await assert.rejects(verifyFiles(receipt,installer,installer),/Installed application differs/);
    await assert.rejects(verifyFiles(receipt,archive,archive),/Installer differs/);
  });
}
test('internal, incomplete and mismatched native receipts are denied', () => {
  assert.throws(()=>releaseIdentity({...ubuntu,sbomSha256:undefined},'linux','x64'));
  assert.throws(()=>releaseIdentity({...windows,checkOnly:true},'win32','x64'));
  assert.throws(()=>releaseIdentity({...windows,timestampVerified:false},'win32','x64'));
  assert.throws(()=>releaseIdentity({...mac('x64'),installerSubmission:undefined},'darwin','x64'));
  assert.throws(()=>releaseIdentity({...ubuntu,commit:'b'.repeat(40)},'linux','x64'));
});

import { dialogueRecovery } from './installed-dialogue.mjs';

test('two launches use distinct runs, read-only recovery and identical installer identity', async () => {
  const deploymentId = randomUUID();
  const installed = {asarSha256:hash('archive'),installerSha256:hash('package')};
  const runs = [randomUUID(),randomUUID()].map(runId=>({runId,state:'succeeded',replyMatched:true}));
  const first = {status:'passed',installed,probe:{browserLogin:true,workbench:{deploymentId,runs,submittedRuns:2}}};
  let calls = 0, previous;
  async function run(step, inputs) {
    calls++;
    if (step==='dialogue') {
      previous = inputs;
      assert.ok(!inputs.FOLLOWUP_PROMPT.includes(inputs.EXPECT_REPLY));
      return first;
    }
    assert.equal(step,'reopen');
    assert.equal(inputs.PROMPT,undefined);
    assert.equal(inputs.FOLLOWUP_PROMPT,undefined);
    assert.equal(inputs.RESTORE_RUN_ID,runs[1].runId);
    assert.equal(inputs.EXPECT_REPLY,previous.FOLLOWUP_EXPECT_REPLY);
    assert.equal(inputs.RESTORE_OLDER_EXPECT_REPLY,previous.EXPECT_REPLY);
    return {status:'passed',installed,probe:{browserLogin:true,workbench:{deploymentId,
      latestRestoredAutomatically:true,reconnected:true,submittedRuns:0,restoredRuns:runs.toReversed()}}};
  }
  await dialogueRecovery(deploymentId,run);
  assert.equal(calls,2);
  for (const submittedRuns of [undefined,0,1,3]) {
    calls=0;
    await assert.rejects(dialogueRecovery(deploymentId,async(step,inputs)=>{
      const value=structuredClone(await run(step,inputs));
      if (step==='dialogue') value.probe.workbench.submittedRuns=submittedRuns;
      return value;
    }));
    assert.equal(calls,1);
  }
  for (const failure of ['resubmitted','changed','swapped']) {
    await assert.rejects(dialogueRecovery(deploymentId,async (step,inputs)=>{
      const value=await run(step,inputs);
      if (step==='reopen') {
        if (failure==='resubmitted') value.probe.workbench.submittedRuns=1;
        if (failure==='changed') value.installed={...installed,asarSha256:hash('different')};
        if (failure==='swapped') value.probe.workbench.restoredRuns=runs;
      }
      return value;
    }));
  }
  calls=0;
  await assert.rejects(dialogueRecovery(deploymentId,async()=>{calls++;throw new Error('uncertain');}),/uncertain/);
  assert.equal(calls,1);
});
