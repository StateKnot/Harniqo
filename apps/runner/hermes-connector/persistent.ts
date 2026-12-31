import { NativeFault } from '../../../packages/adapters/hermes/adapter.ts';
import { execFile } from 'node:child_process';
import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { HermesConnectorError, parseAssignmentIdentity, sameAssignment } from '../../control-plane/workbench-connector/protocol.ts';
import type { AssignmentIdentity } from '../../control-plane/workbench-execution/index.ts';
import type { ConnectorAuthority, ConnectorBinding } from './index.ts';
import { createDockerHermesAuthority } from './docker-authority.ts';
import { installModelCredential, workspaceModelCredential } from './workspace-credential.ts';
import { readDeadline, readDeadlineRecord } from './deadline.ts';

const execute = promisify(execFile);
// Pinned Hermes agent/turn_facade_lease.py. A replacement PID namespace
// cannot prove the old PID dead. Leave the native lease intact until expiry.
const hermesTurnLeaseMs = 300_000;
const databaseName = 'persistent-runtime.sqlite';
const applicationId = 0x48504331;
type Grant = { assignment: AssignmentIdentity; expiresAt: number; phase: 'prepared' | 'running' | 'terminal' };
type DockerAuthority = ReturnType<typeof createDockerHermesAuthority>;

export type PersistentDockerOptions = {
  octop?: import('../../../packages/adapters/octop/adapter.ts').OctopAdapter;
  opencode?: import('../../../packages/adapters/opencode/adapter.ts').OpenCodeAdapter;
  openclaw?: import('../../../packages/adapters/openclaw/adapter.ts').OpenClawAdapter;
  binding: ConnectorBinding;
  configurationProfile?: import('./configuration.ts').MaterializedConfiguration;
  runDeadlineMs: number;
  containerId: string;
  imageId: string;
  nativeOrigin: string;
  nativeToken: string;
  nativeTokenFile?: string;
  stateDirectory: string;
  workspaceDirectory?: string;
  workspaceModelKey?: Buffer;
};

function stateDirectory(input: string): string {
  const directory = resolve(input);
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || realpathSync(directory) !== directory || stat.isSymbolicLink()
    || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new HermesConnectorError('invalid_configuration');
  return directory;
}

function openLedger(directory: string): DatabaseSync {
  const path = join(stateDirectory(directory), databaseName);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1
    || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw new HermesConnectorError('invalid_configuration');
  return new DatabaseSync(path);
}

export function initializePersistentDockerState(directory: string): void {
  const path = join(stateDirectory(directory), databaseName);
  closeSync(openSync(path, 'wx', 0o600));
  const db = openLedger(directory);
  try {
    db.exec(`PRAGMA application_id = ${applicationId}; PRAGMA user_version = 1;
      PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;
      CREATE TABLE grants (
        attempt_id TEXT PRIMARY KEY, assignment TEXT NOT NULL, expires_at INTEGER NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('prepared','running','terminal'))
      );
      CREATE UNIQUE INDEX one_active_grant ON grants ((1)) WHERE phase <> 'terminal';`);
  } finally { db.close(); }
}

async function readStoppedReceipt(directory: string, options: Pick<PersistentDockerOptions, 'containerId' | 'imageId'>, grant: Grant) {
  try {
    const receipt = await readDeadlineRecord(join(directory, 'grant-' + grant.assignment.attemptId, 'deadline-' + options.containerId + '.json.receipt.json')) as Record<string, unknown>;
    if (receipt.containerId === options.containerId && receipt.imageId === options.imageId
      && receipt.expiresAt === grant.expiresAt && receipt.state === 'stopped' && receipt.pid === 0 && receipt.running === false) return receipt;
  } catch { /* No usable stop evidence. */ }
}

async function hasStoppedReceipt(...args: Parameters<typeof readStoppedReceipt>): Promise<boolean> {
  return !!await readStoppedReceipt(...args);
}

// Do not grant another assignment while the maintenance process reads HOME.
export async function lockIdleRuntime(options: Pick<PersistentDockerOptions, 'containerId' | 'imageId' | 'stateDirectory' | 'binding'>): Promise<() => void> {
  const db = openLedger(options.stateDirectory);
  try {
    db.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;');
    if (db.prepare('PRAGMA application_id').get()?.application_id !== applicationId
      || db.prepare('PRAGMA user_version').get()?.user_version !== 1
      || db.prepare("SELECT 1 FROM grants WHERE phase <> 'terminal' LIMIT 1").get()) {
      throw new HermesConnectorError('unavailable');
    }
    const row = db.prepare('SELECT * FROM grants ORDER BY rowid DESC LIMIT 1').get();
    if (row) {
      const assignment = parseAssignmentIdentity(JSON.parse(String(row.assignment)));
      if (assignment.attemptId !== row.attempt_id || Object.entries(options.binding).some(([key,value]) =>
        key !== 'inputSnapshotId' && assignment[key as keyof AssignmentIdentity] !== value)
        || !await hasStoppedReceipt(options.stateDirectory, options, { assignment, expiresAt: Number(row.expires_at), phase: 'terminal' })) {
        throw new HermesConnectorError('unavailable');
      }
    }
    return () => db.close();
  } catch (error) { db.close(); throw error; }
}

export function createPersistentDockerAuthority(options: PersistentDockerOptions): ConnectorAuthority & {
  ready(signal: AbortSignal): Promise<boolean>;
  close(): void;
} {
  const directory = stateDirectory(options.stateDirectory);
  if (options.workspaceModelKey && (options.workspaceModelKey.length !== 32 || !options.configurationProfile || !options.workspaceDirectory)) {
    throw new HermesConnectorError('invalid_configuration');
  }
  if (!Number.isInteger(options.runDeadlineMs) || options.runDeadlineMs < 1000 || options.runDeadlineMs > 120_000) {
    throw new HermesConnectorError('invalid_configuration');
  }
  const binding = Object.freeze({ ...options.binding });
  const seed = parseAssignmentIdentity({ ...binding,
    inputSnapshotId: binding.inputSnapshotId ?? '00000000-0000-4000-8000-000000000004',
    runId: '00000000-0000-4000-8000-000000000001', commandId: '00000000-0000-4000-8000-000000000002',
    attemptId: '00000000-0000-4000-8000-000000000003', leaseGeneration: 1, nativeSessionId: 'configuration-validation',
  });
  const inspector = createDockerHermesAuthority({
    ...options, workspaceGateway:!!options.workspaceModelKey, assignment: seed, expiresAt: Date.now() + options.runDeadlineMs, deadlineDirectory: directory,
  });
  const db = openLedger(directory);
  try {
    if (db.prepare('PRAGMA application_id').get()?.application_id !== applicationId
      || db.prepare('PRAGMA user_version').get()?.user_version !== 1) throw new HermesConnectorError('invalid_configuration');
    db.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; BEGIN EXCLUSIVE; COMMIT;');
    if (db.prepare('PRAGMA synchronous').get()?.synchronous !== 2) throw new HermesConnectorError('invalid_configuration');
  } catch (error) { db.close(); throw error; }
  let loadingAuthority: { assignment: AssignmentIdentity; promise: Promise<DockerAuthority> } | undefined;
  let closed = false;

  function bound(identity: AssignmentIdentity): boolean {
    return Object.keys(binding).every(key => key === 'inputSnapshotId' || identity[key as keyof AssignmentIdentity] === binding[key as keyof ConnectorBinding]);
  }

  function parseGrant(row: Record<string, unknown>): Grant {
    return { assignment: parseAssignmentIdentity(JSON.parse(String(row.assignment))),
      expiresAt: Number(row.expires_at), phase: row.phase as Grant['phase'] };
  }

  function existing(identity: AssignmentIdentity): Grant | undefined {
    const row = db.prepare('SELECT * FROM grants WHERE attempt_id = ?').get(identity.attemptId);
    if (!row) return;
    const grant = parseGrant(row);
    if (!sameAssignment(grant.assignment, identity)) throw new HermesConnectorError('identity_mismatch');
    return grant;
  }

  function active(): Grant | undefined {
    const row = db.prepare("SELECT * FROM grants WHERE phase <> 'terminal'").get();
    return row ? parseGrant(row) : undefined;
  }

  function grantDirectory(identity: AssignmentIdentity): string {
    return join(directory, 'grant-' + identity.attemptId);
  }

  const stoppedReceipt = (grant: Grant) => hasStoppedReceipt(directory, options, grant);

  async function healthy(signal: AbortSignal): Promise<boolean> {
    try {
      if (options.octop) return await options.octop.healthy(signal);
      if (options.opencode) return await options.opencode.healthy(signal) && await options.opencode.requireModelGuard(signal);
      if (options.openclaw) return await options.openclaw.ready(signal);
      const response = await fetch(new URL('/health', options.nativeOrigin), {
        signal: AbortSignal.any([signal, AbortSignal.timeout(1000)]), redirect: 'error', credentials: 'omit',
      });
      await response.body?.cancel();
      return response.status === 200;
    } catch (error) {
      if (error instanceof NativeFault) throw error;
      return false;
    }
  }

  async function waitingForHermesLease(identity: AssignmentIdentity, wasCancelled?: (prior: AssignmentIdentity) => boolean): Promise<boolean> {
    if (options.opencode || options.openclaw || options.octop) return false;
    const row = db.prepare(`SELECT * FROM grants WHERE phase='terminal'
      AND json_extract(assignment,'$.nativeSessionId')=? ORDER BY rowid DESC LIMIT 1`).get(identity.nativeSessionId);
    if (!row) return false;
    const previous = parseGrant(row);
    const receipt = await readStoppedReceipt(directory, options, previous);
    // The guard only labels forced deadlines. For a user stop, consult the
    // exact terminal journal entry so a late stop after completion never waits.
    const cancelled = wasCancelled?.(previous.assignment);
    if (!cancelled && !(receipt?.reason === 'execution_deadline' && receipt.attemptId === previous.assignment.attemptId)) return false;
    return !Number.isSafeInteger(receipt?.observedAt) || Number(receipt?.observedAt) + hermesTurnLeaseMs > Date.now();
  }

  async function authority(identity: AssignmentIdentity, wasCancelled?: (prior: AssignmentIdentity) => boolean): Promise<DockerAuthority> {
    if (loadingAuthority) {
      if (!sameAssignment(loadingAuthority.assignment, identity)) throw new HermesConnectorError('access_denied');
      return loadingAuthority.promise;
    }
    const loading = (async () => {
      let grant = existing(identity);
      let created = false;
      if (!grant) {
        // Keep polling in provisioning, before allocating a writer or starting
        // its execution clock. A cancellation here is still an unstarted Run.
        if (active() || await waitingForHermesLease(identity, wasCancelled)) throw new HermesConnectorError('access_denied');
        const latest = db.prepare('SELECT * FROM grants ORDER BY rowid DESC LIMIT 1').get();
        if (latest) {
          const previous = parseGrant(latest);
          if (previous.assignment.leaseGeneration >= identity.leaseGeneration || !await stoppedReceipt(previous)) {
            throw new HermesConnectorError('access_denied');
          }
        }
        grant = { assignment: identity, expiresAt: Date.now() + options.runDeadlineMs, phase: 'prepared' };
        db.prepare("INSERT INTO grants VALUES (?, ?, ?, 'prepared')")
          .run(identity.attemptId, JSON.stringify(identity), grant.expiresAt);
        created = true;
      }
      if (grant.phase === 'terminal' || grant.expiresAt <= Date.now()) throw new HermesConnectorError('access_denied');
      const privateDirectory = grantDirectory(identity);
      if (created) await mkdir(privateDirectory, { mode: 0o700 });
      const current = createDockerHermesAuthority({ ...options, workspaceGateway:!!options.workspaceModelKey, assignment: identity,
        expiresAt: grant.expiresAt, deadlineDirectory: privateDirectory, awaitStart: true });
      const operation = AbortSignal.timeout(12_000);
      const state = await current.inspectRuntime(operation);
      if (created && (state.running || state.pid !== 0)) throw new HermesConnectorError('access_denied');
      if (!created && grant.phase === 'prepared' && !state.running) throw new HermesConnectorError('unavailable');
      if (!created && grant.phase === 'prepared') {
        const armed = await readDeadline(join(privateDirectory, 'deadline-' + options.containerId + '.json'));
        if (!sameAssignment(armed.assignment, identity) || armed.expiresAt !== grant.expiresAt || armed.awaitStart !== true) {
          throw new HermesConnectorError('access_denied');
        }
      }
      if (created && options.workspaceModelKey && options.configurationProfile) {
        const profile = options.configurationProfile;
        await installModelCredential(join(profile.referenceDirectory, 'secrets', profile.secretRef),
          workspaceModelCredential(options.workspaceModelKey, identity));
      }
      const guard = await current.prepareDeadline();
      if (created) {
        if (!guard.alive() || grant.expiresAt <= Date.now()) throw new HermesConnectorError('access_denied');
        await execute('/usr/bin/docker', ['--host', 'unix:///var/run/docker.sock', 'container', 'start', options.containerId],
          { timeout: 8000, maxBuffer: 1024, signal: operation, encoding: 'utf8' });
        const started = await current.inspectRuntime(operation);
        if (!started.running || started.pid <= 0) throw new HermesConnectorError('unavailable');
      }
      await guard.started();
      db.prepare("UPDATE grants SET phase = 'running' WHERE attempt_id = ?").run(identity.attemptId);
      return current;
    })();
    loadingAuthority = { assignment: identity, promise: loading };
    try { return await loading; }
    catch (error) { if (loadingAuthority?.promise === loading) loadingAuthority = undefined; throw error; }
  }

  function stopAuthority(identity: AssignmentIdentity): DockerAuthority | undefined {
    if (closed || !bound(identity)) return;
    const grant = existing(identity);
    const latest = db.prepare('SELECT * FROM grants ORDER BY rowid DESC LIMIT 1').get();
    // Never stop a reused container on behalf of an older assignment, including
    // terminal replay after the next writer has acquired it.
    if (!grant || !latest || !sameAssignment(parseGrant(latest).assignment, identity)) return;
    return createDockerHermesAuthority({ ...options, assignment: identity, expiresAt: grant.expiresAt,
      deadlineDirectory: grantDirectory(identity), stopOnly: true });
  }

  async function settle(grant: Grant, signal: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + 2500;
    while (!await stoppedReceipt(grant)) {
      if (Date.now() >= deadline) return false;
      await sleep(100, undefined, { signal });
    }
    // A workspace VM is powered off by the host after terminal acknowledgement.
    // HOME and workspace share the same mounted data filesystem.
    if (options.workspaceModelKey && options.workspaceDirectory) {
      await execute('/usr/bin/sync', ['-f', '--', options.workspaceDirectory], { signal, timeout: 5000 });
    }
    if (closed) return false;
    db.prepare("UPDATE grants SET phase = 'terminal' WHERE attempt_id = ?").run(grant.assignment.attemptId);
    if (loadingAuthority?.assignment.attemptId === grant.assignment.attemptId) loadingAuthority = undefined;
    return true;
  }

  return {
    async authorizeInteraction(actual, signal) {
      if (closed || existing(actual)?.phase !== 'running') return null;
      return this.authorize(actual, signal);
    },
    async deadlineStopped(actual, signal) {
      // Guest evidence cannot speak for its host. Never allocate or re-arm here.
      if (closed || options.workspaceModelKey) return false;
      const grant = existing(actual);
      if (!grant || grant.phase !== 'running' || grant.expiresAt > Date.now()) return false;
      const current = stopAuthority(actual);
      if (!current) return false;
      const receipt = await readStoppedReceipt(directory, options, grant);
      if (!receipt || receipt.version !== 1 || receipt.reason !== 'execution_deadline'
        || receipt.attemptId !== actual.attemptId || !Number.isSafeInteger(receipt.enforcedAt)
        || !Number.isSafeInteger(receipt.observedAt) || Number(receipt.enforcedAt) < grant.expiresAt
        || Number(receipt.observedAt) < Number(receipt.enforcedAt) || Number(receipt.observedAt) > Date.now()) return false;
      const armed = await readDeadline(join(grantDirectory(actual), 'deadline-' + options.containerId + '.json'));
      if (!sameAssignment(armed.assignment, actual) || armed.expiresAt !== grant.expiresAt || !armed.awaitStart
        || armed.containerId !== options.containerId || armed.imageId !== options.imageId) return false;
      const state = await current.inspectRuntime(signal);
      return !state.running && state.pid === 0 && !closed && active()?.assignment.attemptId === actual.attemptId;
    },
    async authorizeStop(actual, signal) {
      const current = stopAuthority(actual);
      return current ? current.authorizeStop(actual, signal) : null;
    },
    async requestStop(actual, nativeRunId, signal) {
      const current = stopAuthority(actual);
      if (!current) return null;
      const proof = await current.requestStop(actual, nativeRunId, signal);
      return proof && await settle(existing(actual)!, signal) ? proof : null;
    },
    async authorize(actual, signal, wasCancelled) {
      if (actual.configurationSha256 !== options.configurationProfile?.configurationSha256 || closed || !bound(actual)) return null;
      try {
        const current = await authority(actual, wasCancelled);
        const grant = await current.authorize(actual, signal);
        if (!grant) return null;
        return await healthy(signal) ? grant : null;
      } catch (error) {
        if (error instanceof NativeFault) throw error;
        return null;
      }
    },
    async retireUnstarted(actual, signal) {
      const current = stopAuthority(actual);
      if (!current) return false;
      const grant = existing(actual)!;
      if (grant.phase === 'terminal') return stoppedReceipt(grant);
      return !!await current.retireUnstarted?.(actual, signal) && await settle(grant, signal);
    },
    async hasNativeSession(actual, signal) {
      if (closed || !bound(actual) || active()?.assignment.attemptId !== actual.attemptId) throw new HermesConnectorError('unavailable');
      return (await authority(actual)).hasNativeSession(actual, signal);
    },
    async confirmTerminal(actual, nativeRunId, signal) {
      if (closed || !bound(actual) || active()?.assignment.attemptId !== actual.attemptId) return null;
      const proof = await (await authority(actual)).confirmTerminal(actual, nativeRunId, signal);
      if (!proof) return null;
      return await settle(existing(actual)!, signal) ? proof : null;
    },
    async configurationDigest(signal) {
      return options.configurationProfile ? (await inspector.inspectRuntime(signal)).configurationSha256 : undefined;
    },
    async ready(signal) {
      if (closed) return false;
      try {
        const state = await inspector.inspectRuntime(signal);
        const grant = active();
        if (!grant) {
          if (state.running || state.pid !== 0) return false;
          const latest = db.prepare('SELECT * FROM grants ORDER BY rowid DESC LIMIT 1').get();
          return !latest || await stoppedReceipt(parseGrant(latest));
        }
        if (grant.expiresAt <= Date.now()) return false;
        return state.running && await healthy(signal);
      } catch { return false; }
    },
    close() {
      if (closed) return;
      closed=true;
      options.octop?.close();
      options.opencode?.close();
      options.openclaw?.close();
      db.close();
    },
  };
}
