import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { constants } from 'node:fs';
import { lstat, open, readFile, realpath, stat, statfs } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { ConnectorBinding } from './index.ts';
import { HermesConnectorError } from '../../control-plane/workbench-connector/protocol.ts';

const denied = () => new HermesConnectorError('invalid_configuration');
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const sha = /^[a-f0-9]{64}$/u;
const MiB = 1024 * 1024;
type Skill = Readonly<{ name: string; version: string; sha256: string }>;
export type McpPin = Readonly<{ installation_id: string; manifest_sha256: string; name: string; version: string; tools: readonly string[] }>;

export function validMcpPins(value: unknown): value is readonly McpPin[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 4
    && value.every(p => p && typeof p === 'object' && Object.keys(p).length === 5
      && typeof p.installation_id === 'string' && uuid.test(p.installation_id)
      && typeof p.manifest_sha256 === 'string' && sha.test(p.manifest_sha256)
      && typeof p.name === 'string' && /^[A-Za-z0-9_@][A-Za-z0-9_@./-]{0,95}$/u.test(p.name)
      && typeof p.version === 'string' && /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/u.test(p.version)
      && Array.isArray(p.tools) && p.tools.length >= 1 && p.tools.length <= 32
      && p.tools.every((t: unknown) => typeof t === 'string' && /^[A-Za-z0-9_.-]{1,128}$/u.test(t))
      && new Set(p.tools).size === p.tools.length)
    && new Set(value.map(p => p.installation_id)).size === value.length;
}

export type MaterializedConfiguration = {
  mcp?: readonly McpPin[];
  memoryPolicy?: 'disabled' | 'workspace';
  skills?: readonly Skill[];
  toolPolicy?: Readonly<{ read_inputs: boolean; write_output: 'disabled' | 'approval'; clarify: boolean }>;
  deploymentId: string; optionId: string; endpointRef: string; secretRef: string; adapterReleaseId: string;
  referenceDirectory: string; configurationSha256: string; diskMiB: number; maxOutputBytes: number;
};

export function parseMaterialization(input: unknown): MaterializedConfiguration {
  const ids = ['deploymentId', 'optionId', 'endpointRef', 'secretRef', 'adapterReleaseId'] as const;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw denied();
  const p = input as MaterializedConfiguration;
  const policy = p.toolPolicy;
  if (policy !== undefined && (!policy || typeof policy !== 'object' || Array.isArray(policy)
      || Object.keys(policy).length !== 3 || typeof policy.read_inputs !== 'boolean'
      || typeof policy.clarify !== 'boolean' || !['disabled','approval'].includes(policy.write_output))) throw denied();
  if (p.memoryPolicy !== undefined && (!policy || !['disabled','workspace'].includes(p.memoryPolicy))) throw denied();
  if (p.mcp !== undefined && (!policy || !validMcpPins(p.mcp))) throw denied();
  const skills = p.skills;
  if (skills !== undefined && (!policy || !Array.isArray(skills) || skills.length < 1 || skills.length > 8
      || skills.some(s => !s || typeof s !== 'object' || Object.keys(s).length !== 3
        || typeof s.name !== 'string' || !/^[a-z][a-z0-9-]{0,62}$/u.test(s.name)
        || typeof s.version !== 'string' || !/^[0-9]{1,6}[.][0-9]{1,6}[.][0-9]{1,6}$/u.test(s.version)
        || typeof s.sha256 !== 'string' || !sha.test(s.sha256))
      || new Set(skills.map(s=>s.name)).size !== skills.length)) throw denied();
  if (Object.keys(p).length !== 9 + Number(!!policy) + Number(!!skills) + Number(!!p.memoryPolicy) + Number(!!p.mcp) || !ids.every(k => typeof p[k] === 'string' && uuid.test(p[k]))
      || typeof p.referenceDirectory !== 'string' || !isAbsolute(p.referenceDirectory)
      || typeof p.configurationSha256 !== 'string' || !sha.test(p.configurationSha256)
      || !Number.isSafeInteger(p.diskMiB) || p.diskMiB < 1024 || p.diskMiB > 10485760
      || !Number.isSafeInteger(p.maxOutputBytes) || p.maxOutputBytes < 1 || p.maxOutputBytes > 1099511627776) throw denied();
  return Object.freeze({ ...p,
    ...(p.mcp ? { mcp:Object.freeze(p.mcp.map(s=>Object.freeze({...s, tools:Object.freeze([...s.tools])}))) } : {}),
    ...(policy ? {toolPolicy:Object.freeze({...policy})} : {}),
    ...(skills ? {skills:Object.freeze(skills.map(s=>Object.freeze({...s})))} : {}) });
}

export function verifySkillDocuments(refs: readonly Skill[] | undefined, documents: unknown) {
  if (!refs && documents === undefined) return;
  if (!refs || !Array.isArray(documents) || refs.length !== documents.length) throw denied();
  let bytes=0;
  for (const [i,ref] of refs.entries()) {
    const doc=documents[i];
    if (!doc || typeof doc.content !== 'string' || !isDeepStrictEqual(doc,{...ref,content:doc.content})
      || Buffer.byteLength(doc.content)>8192 || createHash('sha256').update(doc.content).digest('hex')!==ref.sha256) throw denied();
    bytes+=Buffer.byteLength(doc.content);
  }
  if (bytes>16384) throw denied();
}

// Keep the framing in sync with harniqo.configuration_digest. Both host and guest
// reconstruct the same snapshot from the actual resources before accepting it.
export function configurationDigest(p: MaterializedConfiguration, b: ConnectorBinding,
  image: string, model: string, cpu: number, memory: number, deadlineSeconds: number): string {
  const t = p.toolPolicy;
  return createHash('sha256').update([p.mcp ? 'harniqo.configuration.v5' : p.memoryPolicy ? 'harniqo.configuration.v4' : p.skills ? 'harniqo.configuration.v3' : t ? 'harniqo.configuration.v2' : 'harniqo.configuration.v1',
    b.organizationId,b.projectId,p.deploymentId,p.optionId,b.executionTargetId,b.harnessReleaseId,
    p.adapterReleaseId,image,model,p.endpointRef,p.secretRef,b.budgetPolicyId,cpu,memory,p.diskMiB,
    deadlineSeconds,p.maxOutputBytes,...(t ? [t.read_inputs,t.write_output,t.clarify] : []),
    ...(p.skills ?? []).map(s=>s.name+'@'+s.version+':'+s.sha256),...(p.memoryPolicy ? [p.memoryPolicy] : []),
    ...(p.mcp ?? []).map(s=>[s.installation_id,s.manifest_sha256,s.name,s.version,s.tools.join(',')].join(':'))].join('\n')).digest('hex');
}

type MemoryBinding = Pick<ConnectorBinding,'organizationId'|'projectId'|'principalId'|'workspaceId'|'deploymentRevisionId'>;

export function modelFileName(option: string, mode: MaterializedConfiguration['memoryPolicy'], workspace: string) {
  return mode === 'workspace' ? option+'.'+workspace+'.json' : option+'.json';
}

// An immutable option can serve many members. Each writable store belongs to one
// personal workspace and revision, including after container or VM replacement.
export function memoryBinding(mode: MaterializedConfiguration['memoryPolicy'], b: MemoryBinding) {
  if (mode === undefined) return undefined;
  if (mode === 'disabled') return {mode};
  const ids = [b.organizationId,b.projectId,b.principalId,b.workspaceId,b.deploymentRevisionId];
  if (mode !== 'workspace' || !ids.every(id=>uuid.test(id))) throw denied();
  return {mode,scope:createHash('sha256').update(['harniqo.memory.v1',...ids].join('\n')).digest('hex')};
}

async function privateFile(path: string, read: boolean, maximum = 8192) {
  if (await realpath(path) !== path) throw denied();
  const f = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await f.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077)
        || stat.size < 1 || stat.size > maximum) throw denied();
    return read ? await f.readFile('utf8') : '';
  } finally { await f.close(); }
}

export const gatewayEnvironment = ['SSL_CERT_FILE=/run/config/gateway-ca.pem','REQUESTS_CA_BUNDLE=/run/config/gateway-ca.pem'] as const;

export async function verifyMaterialization(p: MaterializedConfiguration, b: ConnectorBinding,
  facts: Record<string, unknown>, runDeadlineMs: number,
  paths: {workspaceDirectory:string;nativeTokenFile:string}, workspaceGateway = false): Promise<string> {
  const mounts = facts.mounts as { Source?: string; Destination?: string; Type?: string; RW?: boolean }[];
  const cpu = Number(facts.nanoCpus) / 1e9;
  const memory = Number(facts.memory) / MiB;
  if (!Array.isArray(mounts) || !Number.isInteger(cpu) || cpu < 1 || cpu > 128
      || !Number.isInteger(memory) || memory < 256 || memory > 1048576 || facts.swap !== facts.memory
      || runDeadlineMs % 1000 || runDeadlineMs < 1000 || runDeadlineMs > 120000) throw denied();
  const {workspaceDirectory,nativeTokenFile}=paths;
  if (!isAbsolute(workspaceDirectory) || basename(workspaceDirectory)!=='workspace'
      || !isAbsolute(nativeTokenFile) || new Set(mounts.map(m=>m.Destination)).size!==mounts.length) throw denied();
  const home=join(dirname(workspaceDirectory),'home');
  await privateFile(nativeTokenFile,false,1024);
  const reference = p.referenceDirectory;
  const root = await lstat(reference);
  if (await realpath(reference) !== reference || !root.isDirectory() || root.uid !== process.getuid?.() || (root.mode & 0o077)) throw denied();
  const endpoint = join(reference, 'endpoints', p.endpointRef);
  const modelFile = join(endpoint, modelFileName(p.optionId,p.memoryPolicy,b.workspaceId));
  const keyFile = join(reference, 'secrets', p.secretRef);
  const sealed = (dst: string, src: string) => mounts.some(m => m.Type === 'bind' && m.RW === false && m.Destination === dst && m.Source === src);
  const files = new Map([['/run/config/model.json',modelFile],['/run/secrets/model-api-key',keyFile],
    ['/run/secrets/api-token',nativeTokenFile]]);
  if (workspaceGateway) {
    const ca = join(reference,'gateway-ca.pem');
    await privateFile(ca,false);
    files.set('/run/config/gateway-ca.pem',ca);
  }
  for (const [destination,source] of files) if (!sealed(destination,source)) throw denied();
  if (facts.running === true) {
    // A running native process may retain an older inode or have loaded config
    // before an in-place edit. Verify the mounts inside its namespace and require
    // the private input files to predate this start. No key bytes are read.
    if (!Number.isSafeInteger(facts.pid) || Number(facts.pid) <= 0 || typeof facts.startedAt !== 'string') throw denied();
    const startMs = Date.parse(facts.startedAt);
    if (!Number.isFinite(startMs)) throw denied();
    for (const [destination,path] of files) {
      const [host, mounted] = await Promise.all([lstat(path, { bigint: true }), stat('/proc/' + facts.pid + '/root' + destination, { bigint: true })]);
      if (host.dev !== mounted.dev || host.ino !== mounted.ino || host.ctimeNs >= BigInt(startMs) * 1000000n) throw denied();
    }
  }
  const [modelText, base, adapter, adapterSource] = await Promise.all([
    privateFile(modelFile, true, p.mcp ? 131072 : p.skills ? 49152 : 8192), privateFile(join(endpoint, 'base-url'), true),
    privateFile(join(reference, 'adapters', p.adapterReleaseId), true),
    readFile(new URL('../../../packages/adapters/hermes/adapter.ts', import.meta.url)),
    privateFile(keyFile, false),
  ]);
  const model = JSON.parse(modelText) as Record<string, unknown>;
  if (!model || Object.keys(model).length !== (workspaceGateway ? 3 : 2) + (p.toolPolicy ? 1 : 0) + (p.skills ? 1 : 0) + (p.memoryPolicy ? 1 : 0) + (p.mcp ? 1 : 0)
      || (p.mcp && !workspaceGateway) || !isDeepStrictEqual(model.mcp,p.mcp)
      || !isDeepStrictEqual(model.memory,memoryBinding(p.memoryPolicy,b))
      || !isDeepStrictEqual(model.tool_policy,p.toolPolicy) || typeof facts.image !== 'string'
      || (workspaceGateway && model.tool_step_protocol !== 1) || typeof model.model !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/u.test(model.model) || model.model.includes('://')
      || model.base_url !== base.trim() || typeof model.base_url !== 'string'
      || createHash('sha256').update(adapterSource).digest('hex') !== adapter.trim()) throw denied();
  verifySkillDocuments(p.skills,model.skills);
  const url = new URL(model.base_url);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw denied();
  // A read-only root plus bounded filesystems for every writable bind. Multiple
  // directories on one device count once. tmpfs is charged to the memory cgroup.
  const devices = new Map<bigint, bigint>();
  const submounts = process.platform === 'linux' ? (await readFile('/proc/self/mountinfo','utf8')).split('\n')
    .map(line => (line.split(' ')[4] ?? '').replace(/\\([0-7]{3})/gu, (_, code: string) => String.fromCharCode(parseInt(code,8)))) : [];
  for (const mount of mounts) {
    if (mount.Type === 'tmpfs' && mount.Destination === '/tmp') continue;
    if (mount.Type !== 'bind' || typeof mount.RW !== 'boolean' || !mount.Source) throw denied();
    if (!mount.RW) {
      if (files.get(mount.Destination ?? '') !== mount.Source) throw denied();
      continue;
    }
    const expected = mount.Destination==='/data/workspace' ? workspaceDirectory : mount.Destination==='/data/hermes' ? home : null;
    if (mount.Source!==expected || await realpath(mount.Source)!==expected) throw denied();
    const [stat, fs] = await Promise.all([lstat(mount.Source, { bigint: true }), statfs(mount.Source, { bigint: true })]);
    if (submounts.some(path => path.startsWith(mount.Source + '/'))) throw denied();
    if (facts.running === true) {
      const mounted = await lstat('/proc/' + facts.pid + '/root' + mount.Destination, { bigint:true });
      if (mounted.ino !== stat.ino || mounted.dev !== stat.dev) throw denied();
    }
    if (!stat.isDirectory() || fs.blocks <= 0n || fs.bsize <= 0n) throw denied();
    devices.set(stat.dev, fs.blocks * fs.bsize);
  }
  if (!mounts.some(m => m.Destination === '/data/workspace' && m.RW) || !mounts.some(m => m.Destination === '/data/hermes' && m.RW)
      || [...devices.values()].reduce((sum, n) => sum + n, 0n) > BigInt(p.diskMiB) * BigInt(MiB)) throw denied();
  const digest = configurationDigest(p,b,facts.image,model.model,cpu,memory,runDeadlineMs/1000);
  if (digest !== p.configurationSha256) throw denied();
  return digest;
}
