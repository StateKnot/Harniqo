import { chmodSync, closeSync, lstatSync, openSync, readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isNativeDiagnostic, type NativeDiagnostic, type HermesRun } from '../../../packages/adapters/hermes/adapter.ts';
import {
  HermesConnectorError, parseAssignmentIdentity, sameAssignment,
} from '../../control-plane/workbench-connector/protocol.ts';
import type { ConnectorTerminalProof } from '../../control-plane/workbench-connector/protocol.ts';
import type { AssignmentIdentity } from '../../control-plane/workbench-execution/index.ts';

const applicationId = 0x48484331;
const databaseName = 'connector.sqlite';
const pendingReclamation = "phase = 'terminal' AND terminal_proof IS NOT NULL AND files_reclaimed = 0";
type Phase = 'admitted' | 'attaching' | 'attached' | 'starting' | 'running' | 'terminal';
export type ConnectorRecord = {
  assignment: AssignmentIdentity;
  phase: Phase;
  startHash?: string;
  nativeRunId?: string;
  observedRun?: HermesRun;
  reply?: string;
  terminalProof?: ConnectorTerminalProof;
  stopRequested?: boolean;
  refusal?: NativeDiagnostic;
};

function privateDirectory(path: string): string {
  const directory = resolve(path);
  const stat = lstatSync(directory);
  if (realpathSync(directory) !== directory || !stat.isDirectory() || stat.isSymbolicLink()
    || (process.platform !== 'win32' && (stat.mode & 0o077 || stat.uid !== process.getuid?.()))) {
    throw new HermesConnectorError('invalid_configuration');
  }
  return directory;
}

function openDatabase(path: string): DatabaseSync {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1
    || (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()))) {
    throw new HermesConnectorError('invalid_configuration');
  }
  return new DatabaseSync(path, { enableForeignKeyConstraints: true });
}

export function initializeConnectorState(stateDirectory: string): void {
  const directory = privateDirectory(stateDirectory);
  if (readdirSync(directory).length !== 0) throw new HermesConnectorError('invalid_configuration');
  const path = join(directory, databaseName);
  const descriptor = openSync(path, 'wx', 0o600);
  closeSync(descriptor);
  const database = openDatabase(path);
  try {
    database.exec(`PRAGMA application_id = ${applicationId}; PRAGMA user_version = 1;
      PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
      CREATE TABLE assignments (
        attempt_id TEXT PRIMARY KEY,
        assignment TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('admitted','attaching','attached','starting','running','terminal')),
        start_hash TEXT, native_run_id TEXT UNIQUE, observed_run TEXT, reply TEXT, terminal_proof TEXT
      );
      CREATE UNIQUE INDEX one_active_assignment ON assignments ((1)) WHERE phase <> 'terminal';`);
  } finally {
    database.close();
    chmodSync(path, 0o600);
  }
}

// Offline maintenance must not migrate a live connector's journal or race
// admission. Hold the same exclusive lock as the connector until release.
export function lockIdleJournal(directory: string): () => void {
  const db = openDatabase(join(privateDirectory(directory), databaseName));
  try {
    db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;');
    if (db.prepare('PRAGMA application_id').get()?.application_id !== applicationId
      || ![1,2,3,4].includes(Number(db.prepare('PRAGMA user_version').get()?.user_version))
      || db.prepare("SELECT 1 FROM assignments WHERE phase <> 'terminal' LIMIT 1").get()) {
      throw new HermesConnectorError('unavailable');
    }
    return () => db.close();
  } catch (error) { db.close(); throw error; }
}

export class ConnectorJournal {
  private readonly db: DatabaseSync;

  constructor(stateDirectory: string) {
    this.db = openDatabase(join(privateDirectory(stateDirectory), databaseName));
    try {
      const version = this.db.prepare('PRAGMA user_version').get()?.user_version;
      if (this.db.prepare('PRAGMA application_id').get()?.application_id !== applicationId
        || (version !== 1 && version !== 2 && version !== 3 && version !== 4)) {
        throw new HermesConnectorError('invalid_configuration');
      }
      this.db.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; BEGIN EXCLUSIVE; COMMIT;');
      if (version === 1) this.db.exec(`BEGIN EXCLUSIVE;
        ALTER TABLE assignments ADD COLUMN stop_requested INTEGER NOT NULL DEFAULT 0 CHECK (stop_requested IN (0,1));
        PRAGMA user_version = 2; COMMIT;`);
      if (version === 1 || version === 2) this.db.exec(`BEGIN EXCLUSIVE;
        ALTER TABLE assignments ADD COLUMN files_reclaimed INTEGER NOT NULL DEFAULT 0 CHECK (files_reclaimed IN (0,1));
        CREATE INDEX pending_file_reclamation ON assignments(attempt_id) WHERE ${pendingReclamation};
        CREATE TABLE reclamation_cursor (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), after_id TEXT NOT NULL);
        INSERT INTO reclamation_cursor VALUES (1, '');
        PRAGMA user_version = 3; COMMIT;`);
      if (version !== 4) this.db.exec(`BEGIN EXCLUSIVE;
        ALTER TABLE assignments ADD COLUMN refusal TEXT;
        PRAGMA user_version = 4; COMMIT;`);
      if (this.db.prepare('PRAGMA locking_mode').get()?.locking_mode !== 'exclusive'
        || this.db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal'
        || this.db.prepare('PRAGMA synchronous').get()?.synchronous !== 2) {
        throw new HermesConnectorError('invalid_configuration');
      }
      this.db.prepare('SELECT attempt_id, stop_requested, files_reclaimed FROM assignments LIMIT 0').get();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  read(assignment: AssignmentIdentity): ConnectorRecord | undefined {
    const row = this.db.prepare('SELECT * FROM assignments WHERE attempt_id = ?').get(assignment.attemptId);
    if (!row) return;
    if (row.refusal!==null && !isNativeDiagnostic(row.refusal)) throw new HermesConnectorError('invalid_configuration');
    const original = parseAssignmentIdentity(JSON.parse(String(row.assignment)));
    if (!sameAssignment(assignment, original)) throw new HermesConnectorError('identity_mismatch');
    return {
      assignment: original,
      ...(row.refusal ? {refusal:row.refusal} : {}),
      phase: row.phase as Phase,
      ...(row.start_hash ? { startHash: String(row.start_hash) } : {}),
      ...(row.native_run_id ? { nativeRunId: String(row.native_run_id) } : {}),
      ...(row.observed_run ? { observedRun: JSON.parse(String(row.observed_run)) as HermesRun } : {}),
      ...(row.reply !== null ? { reply: String(row.reply) } : {}),
      ...(row.terminal_proof ? { terminalProof: JSON.parse(String(row.terminal_proof)) as ConnectorTerminalProof } : {}),
      ...(row.stop_requested === 1 ? { stopRequested: true } : {}),
    };
  }

  admit(assignment: AssignmentIdentity): boolean {
    if (this.read(assignment)) return true;
    if (this.db.prepare("SELECT 1 FROM assignments WHERE phase <> 'terminal'").get()) return false;
    const latest = this.db.prepare('SELECT assignment FROM assignments ORDER BY rowid DESC LIMIT 1').get();
    if (latest && parseAssignmentIdentity(JSON.parse(String(latest.assignment))).leaseGeneration >= assignment.leaseGeneration) return false;
    this.db.prepare('INSERT INTO assignments (attempt_id, assignment, phase) VALUES (?, ?, ?)')
      .run(assignment.attemptId, JSON.stringify(assignment), 'admitted');
    return true;
  }

  update(record: ConnectorRecord): void {
    if (!this.read(record.assignment)) throw new HermesConnectorError('access_denied');
    this.db.prepare(`UPDATE assignments SET phase = ?, start_hash = ?, native_run_id = ?,
      observed_run = ?, reply = ?, terminal_proof = ?, stop_requested = ?, refusal = ? WHERE attempt_id = ?`)
      .run(record.phase, record.startHash ?? null, record.nativeRunId ?? null,
        record.observedRun ? JSON.stringify(record.observedRun) : null, record.reply ?? null,
        record.terminalProof ? JSON.stringify(record.terminalProof) : null, record.stopRequested ? 1 : 0, record.refusal??null, record.assignment.attemptId);
  }

  *priorTurns(assignment: AssignmentIdentity) {
    const next=this.db.prepare(`SELECT rowid AS seq, assignment FROM assignments
      WHERE rowid > ? AND phase='terminal' AND native_run_id IS NOT NULL
        AND json_extract(assignment,'$.nativeSessionId')=?
      ORDER BY rowid LIMIT 1`);
    let seq=0;
    for (;;) {
      const row=next.get(seq,assignment.nativeSessionId);
      if (!row) return;
      seq=Number(row.seq);
      const prior=parseAssignmentIdentity(JSON.parse(String(row.assignment)));
      if (prior.workspaceId!==assignment.workspaceId || prior.organizationId!==assignment.organizationId
        || prior.projectId!==assignment.projectId) throw new HermesConnectorError('identity_mismatch');
      yield this.read(prior)!;
    }
  }

  reclamationCandidates(): AssignmentIdentity[] {
    const after = this.db.prepare('SELECT after_id FROM reclamation_cursor WHERE singleton = 1').get()?.after_id;
    if (typeof after !== 'string') throw new HermesConnectorError('invalid_configuration');
    const page = this.db.prepare(`SELECT assignment FROM assignments WHERE ${pendingReclamation}
      AND attempt_id > ? ORDER BY attempt_id LIMIT 8`);
    const rows = page.all(after);
    if (!rows.length && after !== '') rows.push(...page.all(''));
    return rows.map(row => parseAssignmentIdentity(JSON.parse(String(row.assignment))));
  }

  recordReclamation(assignment: AssignmentIdentity, reclaimed: boolean): void {
    // The file receipt becomes complete first. An interrupted journal update merely retries that idempotent receipt.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (reclaimed) this.db.prepare(`UPDATE assignments SET files_reclaimed = 1 WHERE attempt_id = ? AND ${pendingReclamation}`)
        .run(assignment.attemptId);
      this.db.prepare('UPDATE reclamation_cursor SET after_id = ? WHERE singleton = 1 AND after_id <> ?')
        .run(assignment.attemptId, assignment.attemptId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}
