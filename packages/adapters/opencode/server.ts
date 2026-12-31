import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { NativeFault } from '../hermes/adapter.ts';
import { request } from 'node:http';

export type Json=Record<string,unknown>;
export const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
export function object(x:unknown):Json {
  if (!x || typeof x!=='object' || Array.isArray(x)) throw Error('opencode_invalid_response');
  return x as Json;
}
export function list(x:unknown) {
  if (!Array.isArray(x)) throw Error('opencode_invalid_response');
  return x.map(object);
}
export type Scope={
  organizationId:string;projectId:string;principalId:string;workspaceId:string;executionTargetId:string;
  deploymentRevisionId:string;configurationRevisionId:string;budgetPolicyId:string;runtimeInstanceId:string;
  harnessReleaseId:string;platformEpoch:string;instanceGeneration:number;
};
export type ServerOptions={outputApproval?:true;binding:Scope;origin:string;password:string;model:string};
export const uuid=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
export const sessionId=/^ses_[A-Za-z0-9]{26}$/u;
export const workspace='/data/workspace';

const readOnly=[{permission:'*',pattern:'*',action:'deny'},{permission:'read',pattern:'*',action:'allow'}];

export class OpenCodeServer {
  readonly owner:string;
  readonly #permission:typeof readOnly;
  readonly model:string;
  readonly #origin:string;
  readonly #authorization:string;
  constructor(o:ServerOptions) {
    const b=o.binding;
    const scope=[b.organizationId,b.projectId,b.principalId,b.workspaceId,b.executionTargetId,b.deploymentRevisionId,
      b.configurationRevisionId,b.budgetPolicyId,b.runtimeInstanceId,b.harnessReleaseId,b.platformEpoch];
    if (typeof o.password!=='string' || typeof o.model!=='string' || typeof o.origin!=='string'
      || !scope.every(v=>typeof v==='string' && uuid.test(v)) || !Number.isSafeInteger(b.instanceGeneration)
      || b.instanceGeneration<1 || !/^http:\/\/127\.0\.0\.1:(?:100\d\d|10100)$/u.test(o.origin)
      || o.origin.endsWith(':10023') || !/^[A-Za-z0-9_-]{32,256}$/u.test(o.password)
      || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/u.test(o.model)) throw Error('opencode_invalid_binding');
    this.#permission=o.outputApproval?[...readOnly,{permission:'edit',pattern:'*',action:'ask'}]:readOnly;
    this.owner=hash(JSON.stringify([...scope,b.instanceGeneration,o.origin,o.model,...(o.outputApproval?['approved-write-v1']:[])]));
    this.model=o.model;
    this.#origin=o.origin;
    this.#authorization='Basic '+Buffer.from('opencode:'+o.password).toString('base64');
  }

  // Local, pinned transport. No redirects, proxy inheritance, automatic POST
  // retries or native response bodies in exceptions.
  async #request(path:string,signal:AbortSignal,payload?:Json,auth:string|null=this.#authorization) {
    signal.throwIfAborted();
    const body=payload?Buffer.from(JSON.stringify(payload)):undefined;
    const url=new URL(path,this.#origin);
    if (url.origin!==this.#origin) throw Error('opencode_invalid_origin');
    const deadline=AbortSignal.any([signal,AbortSignal.timeout(8000)]);
    return new Promise<{status:number;data:unknown;cursor?:string|string[]|undefined}>((resolve,reject)=>{
      const fail=()=>reject(Error('opencode_unavailable'));
      const req=request(url,{method:body?'POST':'GET',agent:false,signal:deadline,maxHeaderSize:16384,
        headers:{Accept:'application/json',...(auth?{Authorization:auth}:{}),
          ...(body?{'Content-Type':'application/json','Content-Length':body.length}:{})}},res=>{
        const status=res.statusCode??0;
        if (status<200 || status>=300 || status===204) {
          res.destroy();
          resolve({status,data:null});
          return;
        }
        const chunks:Buffer[]=[];
        let size=0;
        res.on('data',(chunk:Buffer)=>{
          size+=chunk.length;
          if (size>4*1024*1024) { res.destroy(); fail(); }
          else chunks.push(chunk);
        });
        res.once('error',fail);
        res.once('aborted',fail);
        res.once('end',()=>{
          try {
            const raw=new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks));
            resolve({status,data:JSON.parse(raw),cursor:res.headers['x-next-cursor']});
          } catch { reject(Error('opencode_invalid_response')); }
        });
      });
      req.once('error',fail);
      req.end(body);
    });
  }

  async #checked(path:string,signal:AbortSignal,body?:Json,expected=200) {
    const response=await this.#request(path,signal,body);
    const {status}=response;
    if (status===401 || status===403) throw new NativeFault('native_authorization','opencode_auth_rejected');
    if (status===404) throw Error('opencode_not_found');
    if (status!==expected) throw Error('opencode_unexpected_status');
    return response;
  }

  async call(path:string,signal:AbortSignal,body?:Json,expected=200) {
    return (await this.#checked(path,signal,body,expected)).data;
  }

  // Pages arrive newest first, with each page in chronological order. Only
  // send the opaque cursor to this exact Session, never follow a Link URL.
  async *messagePages(session:string,signal:AbortSignal) {
    if (!sessionId.test(session)) throw Error('opencode_invalid_session');
    const path='/session/'+session+'/message?limit=100';
    const seen=new Set<string>();
    let suffix='';
    for (;;) {
      const {data,cursor}=await this.#checked(path+suffix,signal);
      const page=list(data);
      if (page.length>100 || (!page.length && (suffix || cursor!==undefined))) throw Error('opencode_invalid_page');
      if (cursor!==undefined) {
        if (typeof cursor!=='string' || !/^[A-Za-z0-9_+=/-]{1,1024}$/u.test(cursor) || seen.has(cursor))
          throw Error('opencode_invalid_page');
        seen.add(cursor);
        suffix='&before='+encodeURIComponent(cursor);
      }
      yield page;
      if (cursor===undefined) return;
    }
  }

  async requireModelGuard(signal:AbortSignal) {
    const config=object(await this.call('/config',signal));
    const provider=object(object(config.provider).harniqo);
    if (config.model!=='harniqo/'+this.model || provider.name!=='Harniqo guarded OpenCode v1') {
      throw Error('opencode_model_guard_required');
    }
    return true;
  }

  async ready(signal:AbortSignal) {
    const health=object(await this.call('/global/health',signal));
    if (health.healthy!==true || health.version!=='1.19.5') throw Error('opencode_version_mismatch');
    const project=object(await this.call('/project/current',signal));
    if (typeof project.id!=='string' || !project.id || (project.worktree!=='/' && project.worktree!==workspace)) {
      throw Error('opencode_project_mismatch');
    }
    return project.id;
  }

  checkSession(data:unknown,projectId:string,expected?:string) {
    const s=object(data);
    if (s.directory!==workspace) throw new NativeFault('file_boundary','opencode_session_mismatch');
    if (typeof s.id!=='string' || !sessionId.test(s.id) || (expected && s.id!==expected) || s.projectID!==projectId
      || s.parentID || s.revert || s.share || object(s.metadata).harniqo!==this.owner
      || object(s.time).archived) throw Error('opencode_session_mismatch');
    if (!isDeepStrictEqual(s.permission,this.#permission)) throw new NativeFault('file_boundary','opencode_permission_mismatch');
    if (!s.model || object(s.model).id!==this.model || object(s.model).providerID!=='harniqo') {
      throw new NativeFault('model_mismatch','opencode_model_mismatch');
    }
    return s.id;
  }

  // Deployment operation only. The conversation path cannot replace a lost Session.
  async createSession(signal:AbortSignal) {
    const project=await this.ready(signal);
    for (const candidate of [null,'Basic '+Buffer.from('opencode:'+randomUUID()).toString('base64')]) {
      const {status}=await this.#request('/global/health',signal,undefined,candidate);
      if (status!==401 && status!==403) throw Error('opencode_auth_not_enforced');
    }
    const {status,data}=await this.#request('/session',signal,{title:'Harniqo',metadata:{harniqo:this.owner},
      model:{id:this.model,providerID:'harniqo'},agent:'build',
      permission:this.#permission});
    if (![200,201].includes(status)) throw Error('opencode_creation_unconfirmed');
    const id=this.checkSession(data,project);
    this.checkSession(await this.call('/session/'+id,signal),project,id);
    return id;
  }
}
