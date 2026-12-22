import { join } from 'node:path';
import type { Pool } from 'pg';
import type { GuestIngressOptions } from '../model-egress/guest-ingress.ts';
import { mcpServiceToken } from './provider-token.ts';
import { memberToken } from '../model-egress/mcp-oauth.ts';
import { invokeMcp, mcpDigest, type McpCommand } from '../model-egress/mcp.ts';
import { readServiceFile } from './runner-registration/authority.ts';
import { matchesModelCredential, type ModelAttempt } from '../runner/hermes-connector/workspace-credential.ts';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
export type Grant = {
  organizationId: string; projectId: string;
  member?: { principalId:string; revisionId:string; grantId:string };
  manifest: { oauth_scopes?:string[]; name: string; version: string; tools: { name: string; sha256: string }[];
    endpoint_ref: string; secret_ref: string; secret_version: number; protocol: string;
    manifest_sha256: string; route_sha256: string };
};

export function mcpAuthority(pool:Pool, resource:string) {
  return async (attempt:string, installation:string, tool:string) => (await pool.query<{grant:Grant|null}>(
    'SELECT harniqo.workspace_mcp_authority($1,$2,$3,$4) AS grant',[resource,attempt,installation,tool])).rows[0]!.grant;
}

type Dispatch = {
  current: () => Promise<(ModelAttempt & { expiresAtMs:number; endpointRef:string; secretRef:string }) | null>;
  mcpStep: (attempt:string, step:string, installation:string, tool:string, action:string) => Promise<boolean>;
};
type Route = { guest:string; endpointRef:string; secretRef:string };

function parse(body:Buffer) {
  const value = JSON.parse(body.toString('utf8'));
  if (!value || typeof value !== 'object' || typeof value.step_id !== 'string' || !uuid.test(value.step_id)
    || typeof value.installation_id !== 'string' || !uuid.test(value.installation_id)
    || typeof value.tool !== 'string' || !/^[A-Za-z0-9_.-]{1,128}$/u.test(value.tool)) return null;
  const { action, tool } = value;
  let command:McpCommand;
  if (action === 'describe' && Object.keys(value).length === 4) command = { action, tool };
  else if (action === 'call' && Object.keys(value).length === 5 && value.arguments &&
    typeof value.arguments === 'object' && !Array.isArray(value.arguments)) command = { action, tool, arguments:value.arguments };
  else return null;
  return { step:value.step_id as string, installation:value.installation_id as string, command };
}

// The host-side gateway and consent service use separate projections. The filename comes from a
// verified installation, never a guest argument. The route hash also pins CA,
// exact private IP exceptions, project and immutable credential version.
export async function mcpProjection(directory:string, grant:Grant) {
  const m = grant.manifest;
  if (!uuid.test(m.secret_ref) || !Number.isSafeInteger(m.secret_version) || m.secret_version < 1) throw Error('invalid_reference');
  const path = join(directory,m.secret_ref+'.'+m.secret_version+'.json');
  const { token, grant:service, ...binding } = JSON.parse((await readServiceFile(path,true)).toString('utf8'));
  if (binding.organization_id !== grant.organizationId || binding.project_id !== grant.projectId
    || binding.endpoint_ref !== m.endpoint_ref || binding.secret_ref !== m.secret_ref || binding.secret_version !== m.secret_version
    || mcpDigest(binding) !== m.route_sha256) throw Error('invalid_projection');
  if (m.oauth_scopes) {
    if (service!==undefined || !grant.member || !binding.oauth || mcpDigest(binding.oauth.scopes)!==mcpDigest(m.oauth_scopes)
      || (token!==undefined && token!==null)) throw Error('invalid_member_projection');
  } else if (grant.member || binding.oauth || token!==undefined || !service) throw Error('invalid_projection');
  return { path, service, binding };
}

export function authorizeMcp(route:Route, key:Buffer, budget:Dispatch, lookup:ReturnType<typeof mcpAuthority>,
  directory:string):NonNullable<GuestIngressOptions['invokeMcp']> {
  return async (request, parent) => {
    if (request.method !== 'POST' || request.path !== '/harniqo/v1/mcp' || request.peerAddress !== route.guest
      || request.headers['content-type'] !== 'application/json' || parent.aborted) return null;
    const input = parse(request.body);
    if (!input) return null;
    const { command, installation, step } = input;
    const signal = AbortSignal.any([parent,AbortSignal.timeout(25000)]);
    const scope = async () => {
      const s = await budget.current();
      return s && !signal.aborted && s.endpointRef === route.endpointRef && s.secretRef === route.secretRef
        && s.expiresAtMs > Date.now() && matchesModelCredential(key,s,request.credential) ? s : null;
    };
    const initial = await scope();
    if (!initial) return null;
    const grant = await lookup(initial.attemptId,installation,command.tool);
    if (!grant || grant.organizationId !== initial.organizationId) return null;
    const { manifest_sha256, ...manifest } = grant.manifest;
    if (manifest.protocol !== '2025-11-25' || mcpDigest(manifest) !== manifest_sha256
      || !manifest.tools.some(t => t.name === command.tool)) return null;
    const projected = await mcpProjection(directory,grant).catch(() => null);
    if (!projected) return Buffer.from('{"error":"mcp_unavailable"}');
    const { binding } = projected;
    const url = new URL(binding.url);
    const current = async () => {
      if ((await scope())?.attemptId !== initial.attemptId) return false;
      const active = await lookup(initial.attemptId,installation,command.tool);
      return active?.manifest.manifest_sha256 === manifest_sha256 && active.projectId === grant.projectId
        && active.organizationId === grant.organizationId && !signal.aborted
        && active.member?.grantId===grant.member?.grantId && active.member?.principalId===grant.member?.principalId
        && active.member?.revisionId===grant.member?.revisionId;
    };
    if (!await current() || !await budget.mcpStep(initial.attemptId,step,installation,command.tool,command.action)) return null;
    let dispatched = false;
    try {
      const token:string = grant.member ? await memberToken({
        key:{...grant.member,organizationId:grant.organizationId,projectId:grant.projectId,
          installationId:installation,manifestSha256:manifest_sha256},
        resource:binding.url,policy:binding.oauth,current,signal,
        store:JSON.parse((await readServiceFile(join(directory,'openbao.json'),true)).toString('utf8')),
      }) : await mcpServiceToken(projected.path,projected.service,binding,current,signal);
      const result = await invokeMcp({ id:manifest.endpoint_ref, secretRef:manifest.secret_ref,
        origin:url.origin, path:url.pathname, privateAddressExceptions:binding.private_addresses,
        ...(binding.ca ? {ca:binding.ca} : {}), current,
        token:async () => {
          const latest = await mcpProjection(directory,grant);
          if (!grant.member && mcpDigest(latest.service)!==mcpDigest(projected.service)) throw Error('credential_changed');
          return token;
        } },manifest,command,signal,() => { dispatched=true; });
      const bytes = Buffer.from(JSON.stringify(result));
      if (bytes.length <= 65536 && !bytes.includes(token) && await current()) return bytes;
    } catch {
      // Once a request could have left the gateway, a missing response is not a confirmed rejection.
    }
    return Buffer.from(JSON.stringify({error:dispatched ? 'mcp_result_unconfirmed' : 'mcp_unavailable'}));
  };
}
