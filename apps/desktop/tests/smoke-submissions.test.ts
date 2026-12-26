import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SmokeSubmissions } from '../src/main/smoke';

const session = 'https://platform.invalid/v1/organizations/o/projects/p/sessions/s';
const runs = session + '/runs';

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
