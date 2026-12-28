import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeDrill, SmokeSubmissions, switchTurns } from '../src/main/smoke';
import { randomUUID } from 'node:crypto';

test('switches require distinct available deployments and complete turns before the first submission', () => {
  const first = randomUUID();
  const second = { deploymentId: randomUUID(), prompt: 'a', expected: 'A' };
  const third = { deploymentId: randomUUID(), prompt: 'b', expected: 'B' };
  const available = [first, second.deploymentId, third.deploymentId];
  const check = (list:unknown[]) => switchTurns(JSON.stringify(list), first, available);
  assert.deepEqual(check([second, third]), [second, third]);
  for (const invalid of [[], [second, second], [second, null], [second, {...third, prompt: ' '}],
    [{...second, deploymentId: first}], [second, {...third, deploymentId: randomUUID()}], [{...second, expected: ''}]]) {
    assert.throws(() => check(invalid), /HARNESS_SMOKE_CONFIGURATION_INVALID/);
  }
});

const session = 'https://platform.invalid/v1/organizations/o/projects/p/sessions/s';
const runs = session + '/runs';

test('Hermes drill is opt-in, constrained to synthetic prompts and a named deployment', () => {
  const env = { HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID: randomUUID() };
  const drill = (action: string, other = {}) =>
    nativeDrill({...env, HARNIQO_SMOKE_HERMES_DRILL: action + '-ae123456', ...other});
  assert.equal(nativeDrill(env), undefined);
  assert.equal(drill('cancel')?.harness, 'hermes');
  assert.equal(drill('cancel')?.followup, 'APPROVAL-hermes-again-ae123456');
  for (const action of ['deny','allow','revoke']) {
    assert.equal(drill(action)?.followup, undefined);
    assert.equal(drill(action)?.expected, 'done-APPROVAL-hermes-' + action + '-ae123456');
  }
  for (const key of ['DEPLOYMENT_ID','PROMPT','SWITCH','RESTORE_RUN_ID','EXIT_AFTER_ACCEPT','FOLLOWUP_PROMPT']) {
    assert.throws(() => drill('cancel', {['HARNIQO_SMOKE_HARNESS_' + key]:'x'}), /CONFIGURATION_INVALID/);
  }
  assert.throws(() => drill('other'), /CONFIGURATION_INVALID/);
});

test('stop drills name the exact runtime and cannot mix with approval or ordinary submissions', () => {
  const env = { HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID: randomUUID() };
  const drill = (tag:string,extra={}) => nativeDrill({...env,HARNIQO_SMOKE_STOP_DRILL:tag,...extra});
  for (const harness of ['opencode','openclaw']) {
    const tag = harness + '-aabbccdd';
    const result = drill(tag);
    assert.equal(result?.action,'cancel');
    assert.equal(result?.harness,harness);
    assert.equal(result?.prompt,'APPROVAL-' + harness + '-cancel-aabbccdd');
    assert.equal(result?.followupExpected,'done-APPROVAL-' + harness + '-again-aabbccdd');
    for (const extra of [{HARNIQO_SMOKE_HERMES_DRILL:'allow-aabbccdd'}, {HARNIQO_SMOKE_HARNESS_PROMPT:'other'},
      {HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID:''}, {HARNIQO_SMOKE_WORKBENCH_EXPECT_DENIED:'1'}])
      assert.throws(()=>drill(tag,extra),/CONFIGURATION_INVALID/);
  }
  for (const tag of ['','opencode','other-aabbccdd','openclaw-allow-aabbccdd','hermes-aabbccdd'])
    assert.throws(()=>drill(tag),/CONFIGURATION_INVALID/);
});

function fixture() {
  const guard = new SmokeSubmissions();
  let sent = 0;
  const send = guard.observe(async () => {
    sent++;
    return new Response(null, {status:202});
  });
  return {guard,send,sent:()=>sent};
}

test('real request count excludes history reads and receipts, requires one start per turn', async () => {
  const {guard,send,sent} = fixture();
  await send(new URL(runs+'?limit=25'));
  await send(session+'/run-submissions:lookup');
  assert.equal(guard.count(),0);
  guard.allowTurn();
  assert.throws(()=>guard.count(),/HARNESS_SUBMISSION_COUNT_MISMATCH/);
  await send(new URL(runs),{method:'POST'});
  guard.allowTurn();
  await send(new Request(runs,{method:'POST'}));
  assert.equal(guard.count(),2);
  assert.equal(sent(),4);
  await assert.rejects(send(runs,{method:'POST'}),/HARNESS_SUBMISSION_COUNT_MISMATCH/);
  assert.throws(()=>guard.count(),/HARNESS_SUBMISSION_COUNT_MISMATCH/);
  assert.equal(sent(),4);
});

test('no submission or rerun reaches the network on reopen even if renderer catches the rejection', async () => {
  for (const route of [runs+'/?retry=1', 'https://platform.invalid/v1/organizations/o/projects/p/runs/r/rerun']) {
    const {guard,send,sent} = fixture();
    await assert.rejects(send(route,{method:'post'}),/HARNESS_SUBMISSION_COUNT_MISMATCH/);
    assert.equal(sent(),0);
    assert.throws(()=>guard.count(),/HARNESS_SUBMISSION_COUNT_MISMATCH/);
  }
});
