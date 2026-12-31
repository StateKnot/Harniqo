import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';

export type RunnerScope = {
  organizationId: string; projectId: string; executionTargetId: string; poolId: string; platformEpoch: string;
};
export type SignedLeaf = { certificatePem: string; fingerprint: string; expiresAt: Date };
export type CredentialReceipt = { runner_id: string; certificate_pem: string; expires_at: string };
type CredentialRequest = { request_id: string; csr_pem: string };
type StoreCode = 'RUNNER_UNAUTHORIZED' | 'RUNNER_HANDSHAKE_REQUIRED' | 'INVALID_CAPACITY';

export class RunnerStoreError extends Error {
  readonly code: StoreCode;
  constructor(code: StoreCode) {
    super(code);
    this.code = code;
  }
}
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
function translate(error: unknown): never {
  const code = (error as { code?: string })?.code;
  if (code === '28000') throw new RunnerStoreError('RUNNER_UNAUTHORIZED');
  if (code === '55000') throw new RunnerStoreError('RUNNER_HANDSHAKE_REQUIRED');
  throw error;
}
function parameters(s: RunnerScope) {
  return [s.organizationId, s.projectId, s.executionTargetId, s.poolId, s.platformEpoch];
}

// The operator writes the returned secret to a private recipient file. Only its digest enters SQL.
export async function mintEnrollment(client: Pick<PoolClient,'query'>, scope: RunnerScope, maxCapacity: number) {
  if (!Number.isInteger(maxCapacity) || maxCapacity < 1 || maxCapacity > 128) throw new RunnerStoreError('INVALID_CAPACITY');
  const token = randomBytes(32).toString('base64url');
  const { rows } = await client.query<{runner_id: string; token_expires_at: Date}>(`
    INSERT INTO harniqo.runner_registrations
      (organization_id,project_id,execution_target_id,pool_id,platform_epoch,max_capacity,token_hash)
    VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING runner_id,token_expires_at`, [...parameters(scope), maxCapacity, sha256(token)]);
  return { runnerId: rows[0]!.runner_id, token, expiresAt: rows[0]!.token_expires_at.toISOString() };
}
export async function revokeRunner(client: Pick<PoolClient,'query'>, runnerId: string, scope: RunnerScope) {
  const { rows } = await client.query<{revoked: boolean}>('SELECT harniqo.revoke_runner($1,$2,$3,$4,$5,$6) AS revoked',
    [runnerId, ...parameters(scope)]);
  return rows[0]!.revoked;
}

export async function credential(db: Pool, mode: 'enroll'|'rotate', proof: string, epoch: string,
  request: CredentialRequest, sign: (runnerId: string) => Promise<SignedLeaf>): Promise<CredentialReceipt> {
  if (!(mode === 'enroll' ? /^[A-Za-z0-9_-]{43}$/u : /^[a-f0-9]{64}$/u).test(proof)) {
    throw new RunnerStoreError('RUNNER_UNAUTHORIZED');
  }
  const auth = mode === 'enroll' ? sha256(proof) : proof;
  const immutable = [mode, auth, epoch, request.request_id, sha256(request.csr_pem)];
  const client = await db.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const authorize = async (leaf?: SignedLeaf) => {
      const { rows } = await client.query<{ receipt: { runner_id: string; certificate_pem?: string; expires_at?: string } }>(
        'SELECT harniqo.runner_credential($1,$2,$3,$4,$5,$6,$7,$8) AS receipt',
        [...immutable, leaf?.fingerprint ?? null, leaf?.certificatePem ?? null, leaf?.expiresAt ?? null]);
      return rows[0]!.receipt;
    };
    let receipt = await authorize();
    if (!receipt.certificate_pem) receipt = await authorize(await sign(receipt.runner_id));
    if (!receipt.certificate_pem || !receipt.expires_at) throw new Error('invalid_runner_issuance_receipt');
    const result = { runner_id: receipt.runner_id, certificate_pem: receipt.certificate_pem,
      expires_at: new Date(receipt.expires_at).toISOString() };
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { discard = true; }
    translate(error);
  } finally { client.release(discard); }
}
export async function handshake(db: Pool, fp: string, epoch: string, buildId: string, policyId: string, compatible = true) {
  try { await db.query('SELECT harniqo.runner_handshake($1,$2,$3,$4,$5)', [fp, epoch, buildId, policyId, compatible]); }
  catch (error) { translate(error); }
}
export async function heartbeat(db: Pool, fp: string, epoch: string, buildId: string, policyId: string, capacity: number) {
  if (!Number.isInteger(capacity) || capacity < 0 || capacity > 128) throw new RunnerStoreError('INVALID_CAPACITY');
  try { await db.query('SELECT harniqo.runner_heartbeat($1,$2,$3,$4,$5)', [fp, epoch, buildId, policyId, capacity]); }
  catch (error) {
    if ((error as {code?: string})?.code === '22023') throw new RunnerStoreError('INVALID_CAPACITY');
    translate(error);
  }
}
