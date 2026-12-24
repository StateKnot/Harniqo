import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ConnectorJournal, initializeConnectorState, type ConnectorRecord } from './journal.ts';

const binding = {
  organizationId: randomUUID(), projectId: randomUUID(), principalId: randomUUID(), workspaceId: randomUUID(),
  executionTargetId: randomUUID(), deploymentRevisionId: randomUUID(), configurationRevisionId: randomUUID(),
  inputSnapshotId: randomUUID(), budgetPolicyId: randomUUID(), runtimeInstanceId: randomUUID(),
  harnessReleaseId: randomUUID(), platformEpoch: randomUUID(), instanceGeneration: 1,
};
function attempt(leaseGeneration: number) {
  return { ...binding, leaseGeneration, nativeSessionId: 'persisted-session', attemptId: randomUUID(), commandId: randomUUID(), runId: randomUUID() };
}
function terminal(leaseGeneration: number): ConnectorRecord {
  const assignment = attempt(leaseGeneration);
  const nativeRunId = 'run_' + randomUUID().replaceAll('-', '');
  const output = leaseGeneration === 1 ? '' : 'reply for ' + leaseGeneration;
  return { assignment, phase: 'terminal', startHash: 'a'.repeat(64), nativeRunId, stopRequested: true,
    observedRun: { status: 'completed', nativeRunId, nativeSessionId: assignment.nativeSessionId, output }, reply: output,
    terminalProof: { nativeRunId, writerExited: true } };
}

test('a full v2 connector journal accepts new generations and retains historical receipts and fencing across restart', t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'harniqo-connector-journal-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  initializeConnectorState(directory);
  const legacy = new DatabaseSync(join(directory, 'connector.sqlite'));
  const history = Array.from({ length: 128 }, (_, index) => terminal(index + 1));
  try {
    legacy.exec('BEGIN; ALTER TABLE assignments ADD COLUMN stop_requested INTEGER NOT NULL DEFAULT 0 CHECK (stop_requested IN (0,1)); PRAGMA user_version = 2;');
    const put = legacy.prepare('INSERT INTO assignments VALUES (?,?,?,?,?,?,?,?,?)');
    for (const r of history) put.run(r.assignment.attemptId, JSON.stringify(r.assignment), r.phase, r.startHash!, r.nativeRunId!,
      JSON.stringify(r.observedRun), r.reply!, JSON.stringify(r.terminalProof), 1);
    legacy.exec('COMMIT');
  } finally { legacy.close(); }
  let journal = new ConnectorJournal(directory);
  t.after(() => journal.close());
  const first = history[0]!;
  assert.deepEqual(journal.read(first.assignment), first);
  assert.equal(journal.admit(attempt(127)), false, 'lower generations remain fenced after migration');
  const next = attempt(129);
  assert.equal(journal.admit(next), true);
  assert.equal(journal.admit(attempt(130)), false, 'a live writer fences later generations');
  assert.equal(journal.admit(first.assignment), true, 'historical replay is a lookup');
  assert.throws(() => journal.read({ ...first.assignment, commandId: randomUUID() }), { code: 'identity_mismatch' });
  journal.close();
  journal = new ConnectorJournal(directory);
  assert.equal(journal.read(next)?.phase, 'admitted');
  assert.equal(journal.admit(attempt(130)), false);
  const completed = { ...terminal(129), assignment: next };
  journal.update(completed);
  assert.equal(journal.admit(attempt(129)), false, 'reused generation cannot acquire a new writer');
  assert.equal(journal.admit(attempt(130)), true);
  assert.deepEqual(journal.read(completed.assignment), completed);
  assert.deepEqual(journal.read(history[127]!.assignment), history[127]);
});

test('reclamation pages resume after the last tried candidate, reach past 128 and revisit failed cleanup', t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'harniqo-connector-reclaim-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  initializeConnectorState(directory);
  let journal = new ConnectorJournal(directory);
  t.after(() => journal.close());
  const records = Array.from({ length: 141 }, (_, index) => terminal(index + 1));
  for (const record of records) {
    assert.equal(journal.admit(record.assignment), true);
    journal.update(record);
  }
  assert.ok(journal.admit(attempt(142)));
  const first = journal.reclamationCandidates();
  assert.equal(first.length, 8);
  const deferred = first[0]!;
  journal.recordReclamation(deferred, false);
  journal.close();
  journal = new ConnectorJournal(directory);
  assert.deepEqual(journal.reclamationCandidates()[0], first[1], 'a short sweep does not skip its unprocessed suffix');
  const visited = new Set([deferred.attemptId]);
  while (visited.size < records.length) {
    const candidates = journal.reclamationCandidates();
    assert.ok(candidates.length > 0 && candidates.length <= 8);
    for (const item of candidates) {
      assert.equal(visited.has(item.attemptId), false);
      visited.add(item.attemptId);
      journal.recordReclamation(item, true);
    }
  }
  assert.deepEqual(journal.reclamationCandidates(), [deferred], 'failed files are retried even across a full pass');
  journal.recordReclamation(deferred, true);
  assert.deepEqual(journal.reclamationCandidates(), []);
  assert.deepEqual(journal.read(deferred), records.find(r => r.assignment.attemptId === deferred.attemptId));
});
