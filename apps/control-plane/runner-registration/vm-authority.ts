import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { readServiceFile } from './authority.ts';
import type { LeaseBinding } from './dispatch.ts';

type Scalars = Record<string, string | number>;
type LeasePurpose = 'assignment' | 'renewal';
export type VmKeys = ReadonlyMap<string, Buffer>;
export type VmStop = Scalars & { signature: string };
export type VmInterruption = { unconfirmed: true } | { native_session_id: string; native_run_id: string };
export type InternalBrokerLease = { issuer: string; purpose: LeasePurpose; claims: Scalars };

export async function loadVmKeys(manifest?: string): Promise<VmKeys> {
  const keys = new Map<string, Buffer>();
  if (manifest === undefined) return keys;
  const paths: unknown = JSON.parse((await readServiceFile(manifest, true)).toString('utf8'));
  if (!Array.isArray(paths) || !paths.length || paths.length > 128) throw new Error('invalid_broker_key_manifest');
  for (const path of paths) {
    if (typeof path !== 'string') throw new Error('invalid_broker_key_path');
    const key = await readServiceFile(path, true);
    if (key.length !== 32) throw new Error('invalid_broker_key_length');
    const id = createHash('sha256').update(key).digest('hex');
    if (keys.has(id)) throw new Error('duplicate_broker_key');
    keys.set(id, key);
  }
  return keys;
}

function mac(key: Buffer, purpose: LeasePurpose | 'stopped', fields: Scalars) {
  // The Broker's compact sorted JSON contains only bounded ASCII identifiers and integral seconds.
  const canonical = JSON.stringify(fields, Object.keys(fields).sort());
  return createHmac('sha256',key).update('harniqo-resource-broker-v1\0' + purpose + '\0').update(canonical).digest();
}

export function signBrokerLease(envelope: InternalBrokerLease, keys: VmKeys): {
  purpose: LeasePurpose; claims: Scalars & {signature: string};
} {
  const { issuer, purpose, claims } = envelope;
  const key = keys.get(issuer);
  if (!key) throw Object.assign(new Error('broker_issuer_unavailable'),{code:'VM_ISSUER_UNAVAILABLE'});
  return { purpose, claims: { ...claims, signature: mac(key,purpose,claims).toString('hex') } };
}

export function verifyBrokerStop(proof: VmStop, keys: VmKeys) {
  const { signature, ...claims } = proof;
  if (/^[0-9a-f]{64}$/u.test(signature)) {
    const actual = Buffer.from(signature,'hex');
    for (const [issuer,key] of keys) if (timingSafeEqual(actual,mac(key,'stopped',claims))) return issuer;
  }
  throw Object.assign(new Error('invalid_broker_stop_signature'), {code:'42501'});
}

export async function recordVmStop(db: Pool, fp: string, epoch: string, build: string, policy: string,
  id: string, binding: LeaseBinding, proof: VmStop, abandon: boolean, keys: VmKeys, interruption?: VmInterruption) {
  const issuer = verifyBrokerStop(proof, keys);
  const { rows } = await db.query('SELECT harniqo.runner_vm_stopped($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS receipt',
    [fp,epoch,build,policy,id,JSON.stringify(binding),issuer,JSON.stringify(proof),abandon,JSON.stringify(interruption) ?? null]);
  return rows[0].receipt;
}
