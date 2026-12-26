import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

// Exercise the actual packaged renderer twice. Never automatically retry a submission.
export async function dialogueRecovery(deployment, run) {
  assert.match(deployment,/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  const marker = randomUUID().slice(0,8);
  const answer = 'OK-' + marker;
  const first = await run('dialogue', {
    PROMPT:'记住本轮编号 ' + marker + '。只回复该编号，不带标点，不调用工具。',
    EXPECT_REPLY:marker,
    FOLLOWUP_PROMPT:'只回复 OK- 后紧接上一轮编号，不带其他字符，不调用工具。',
    FOLLOWUP_EXPECT_REPLY:answer,
  });
  const dialogue = first.probe.workbench;
  assert.equal(first.status,'passed');
  assert.ok(first.installed?.asarSha256 && first.installed.installerSha256);
  assert.equal(first.probe.browserLogin,true);
  assert.equal(dialogue.deploymentId,deployment);
  assert.equal(dialogue.runs.length,2);
  assert.equal(dialogue.submittedRuns,2);
  for (const turn of dialogue.runs) {
    assert.equal(turn.state,'succeeded');
    assert.equal(turn.replyMatched,true);
    assert.match(turn.runId,/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  }
  const [older,latest] = dialogue.runs;
  assert.notEqual(older.runId,latest.runId);
  const reopened = await run('reopen', {
    RESTORE_RUN_ID:latest.runId, EXPECT_REPLY:answer,
    RESTORE_OLDER_RUN_ID:older.runId, RESTORE_OLDER_EXPECT_REPLY:marker, RESTORE_RECONNECT:'1',
  });
  assert.equal(reopened.status,'passed');
  assert.deepEqual(reopened.installed,first.installed);
  assert.equal(reopened.probe.browserLogin,true);
  const restored = reopened.probe.workbench;
  assert.equal(restored.deploymentId,deployment);
  assert.equal(restored.latestRestoredAutomatically,true);
  assert.equal(restored.reconnected,true);
  assert.equal(restored.submittedRuns,0);
  assert.deepEqual(restored.restoredRuns,[latest,older]);
}

if (import.meta.main) {
  const [app,receipt,installer,directory] = process.argv.slice(2);
  assert.ok(app && receipt && installer && directory && process.argv.length === 6);
  const env = {...process.env};
  const deployment = env.HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID;
  assert.ok(env.HARNIQO_SMOKE_LOGIN_ORIGIN && deployment);
  for (const name of Object.keys(env)) {
    if (name.toUpperCase().startsWith('HARNIQO_SMOKE_HARNESS_') || name.toUpperCase()==='HARNIQO_SMOKE_WORKBENCH_EXPECT_DENIED') delete env[name];
  }
  env.HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID = deployment;
  await mkdir(directory,{mode:0o700});
  await dialogueRecovery(deployment,async (step,inputs) => {
    const output = path.join(directory,step+'.json');
    const settings = {...env};
    for (const [key,value] of Object.entries(inputs)) settings['HARNIQO_SMOKE_HARNESS_'+key] = value;
    execFileSync(process.execPath,[path.join(import.meta.dirname,'smoke.mjs'),'--app',app,'--release-receipt',receipt,
      '--installer',installer,'--receipt',output],{env:settings,stdio:['ignore','ignore','inherit']});
    return JSON.parse(await readFile(output,'utf8'));
  });
  console.log('Installed dialogue and history recovery passed. Check native session and server run counts separately.');
}
