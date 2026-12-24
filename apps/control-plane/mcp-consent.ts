import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { sql, type Kysely } from 'kysely';
import { contractValidator } from '@harniqo/contracts/validation';
import { mcpProjection, type Grant } from './workspace-mcp.ts';
import { readServiceFile } from './runner-registration/authority.ts';
import { inScope, RunStoreError, type ProjectPrincipal } from './workbench-store/index.ts';
import { validatePolicy, storeMemberCode, revokeMemberTokens, type MemberKey, type MemberAccess } from '../model-egress/mcp-oauth.ts';

type Command = {installation_id:string;deployment_revision_id:string;manifest_sha256:string} & (
  {action:'prepare'; challenge:string} | {action:'complete';ticket:string;verifier:string;code:string;port:number} |
  {action:'revoke';grant_id:string});
const valid=contractValidator<Command>('McpConsentCommand');
type Db=Kysely<unknown>;
type Manifest=Grant['manifest'];
type Ticket={ticket:string;manifest:Manifest;pending?:boolean};

async function access(directory:string,key:MemberKey,manifest:Manifest,current:MemberAccess['current']):Promise<MemberAccess> {
  const {organizationId,projectId,principalId,revisionId,grantId}=key;
  const {binding}=await mcpProjection(directory,{organizationId,projectId,member:{principalId,revisionId,grantId},manifest});
  validatePolicy(binding.oauth);
  const store=JSON.parse((await readServiceFile(join(directory,'openbao.json'),true)).toString('utf8'));
  return {key,resource:binding.url,policy:binding.oauth,store,current,signal:AbortSignal.timeout(18000)};
}

// Retry only the cleanup of an already withdrawn credential. Neither a code
// exchange nor an application command is replayed by this worker.
export async function cleanupMcp(db:Db,directory:string,ref:string|null) {
  type Job={key:MemberKey;manifest:Manifest;lease:string};
  const {rows}=await sql<{job:Job|null}>`SELECT harniqo.take_mcp_cleanup(${ref}) AS job`.execute(db);
  const job=rows[0]?.job;
  if(!job) return false;
  await revokeMemberTokens(await access(directory,job.key,job.manifest,async()=>true));
  const done=await sql<{ok:boolean}>`SELECT harniqo.finish_mcp_cleanup(${job.key.grantId},${job.lease}) AS ok`.execute(db);
  return !!done.rows[0]?.ok;
}

export async function changeMcpConsent(db:Db,directory:string|undefined,scope:ProjectPrincipal,
  session:string,body:unknown) {
  if(!valid(body)) throw new RunStoreError('VALIDATION_FAILED');
  const {deployment_revision_id:revisionId,installation_id:installationId,manifest_sha256:manifestSha256}=body;
  const ref=body.action==='complete'?body.ticket:body.action==='revoke'?body.grant_id:null;
  const proof=body.action==='complete'?createHash('sha256').update(body.verifier).digest('base64url')
    :body.action==='prepare'?body.challenge:null;
  const transition=(op:string)=>inScope(db,scope,async tx=>{
    const {rows}=await sql<{result:Ticket|null}>`SELECT harniqo.mcp_consent(${scope.projectId},${session},
      ${revisionId},${installationId},${manifestSha256},${op},${ref},${proof}) AS result`.execute(tx);
    return rows[0]?.result;
  });
  const receipt=await transition(body.action==='complete'?'exchange':body.action);
  if(!receipt) throw new RunStoreError('REVISION_CONFLICT');
  if(body.action==='revoke') {
    const done=!receipt.pending || (directory && await cleanupMcp(db,directory,body.grant_id).catch(()=>false));
    return {status:done?'revoked':'cleanup_pending',grant_id:body.grant_id};
  }
  if(!directory) throw new RunStoreError('CONFIGURATION_UNAVAILABLE');
  const key={organizationId:scope.organizationId,projectId:scope.projectId,principalId:scope.principalId,
    revisionId,installationId,manifestSha256,grantId:receipt.ticket};
  const ctx=await access(directory,key,receipt.manifest,async()=>!!await transition('check'))
    .catch(()=>{throw new RunStoreError('CONFIGURATION_UNAVAILABLE');});
  if(body.action==='prepare') {
    const {client_id,authorization_endpoint,scopes}=ctx.policy;
    return {status:'prepared',ticket:receipt.ticket,client_id,authorization_endpoint,scopes,resource:ctx.resource};
  }
  const redirect='http://127.0.0.1:'+body.port+'/oauth/mcp/'+installationId;
  await storeMemberCode(ctx,body.code,body.verifier,redirect)
    .catch(()=>{throw new RunStoreError('UPSTREAM_UNAVAILABLE');});
  if(!await transition('activate')) throw new RunStoreError('REVISION_CONFLICT');
  return {status:'authorized',grant_id:receipt.ticket};
}
