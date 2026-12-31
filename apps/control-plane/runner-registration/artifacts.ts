import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import type { ObjectStore } from '../workbench-assets/object-store.ts';
import { checkedBytes, recoverableObjectFailure, verifyObject } from '../workbench-assets/store.ts';
import type { ExecutionFile } from '../workbench-connector/file-protocol.ts';
import type { LeaseBinding } from './dispatch.ts';

type Claim = { file: ExecutionFile } & ({published:true} | {published?:false;key:string;recover:boolean});
type Action = 'declare' | 'begin' | 'check' | 'replace' | 'commit' | 'release';
export function assignmentArtifacts(db:Pool, fingerprint:string, epoch:string, build:string, policy:string,
  id:string, binding:LeaseBinding) {
  async function access<T>(action:Action, files?:ExecutionFile[], fileId?:string, token?:string) {
    const {rows}=await db.query<{result:T}>(
      'SELECT harniqo.runner_artifact_access($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS result',
      [fingerprint,epoch,build,policy,id,JSON.stringify(binding),action,files && JSON.stringify(files),fileId,token]);
    return rows[0]!.result;
  }
  return {
    declare(files:ExecutionFile[]) { return access<{missing:string[]}>('declare',files); },
    async upload(store:ObjectStore, fileId:string, body:AsyncIterable<Uint8Array>, size:number, signal:AbortSignal) {
      const token=randomUUID();
      const claim=<T>(action:Action)=>access<T>(action,undefined,fileId,token);
      const first=await claim<Claim>('begin');
      const {filename,byteSize:size_bytes,sha256,mediaType:media_type}=first.file;
      const file={filename,size_bytes,sha256,media_type};
      try {
        if (size!==size_bytes) throw Object.assign(Error('invalid_file_size'),{code:'22023'});
        const authorize=async()=>{signal.throwIfAborted();await claim('check');};
        let recovered=!!first.published;
        let key='';
        if (!first.published) {
          key=first.key;
          if (first.recover) {
            try { await verifyObject(store,key,file,signal,authorize); recovered=true; }
            catch (error) {
              if (!recoverableObjectFailure(error)) throw error;
              key=(await claim<{key:string}>('replace')).key;
            }
          }
        }
        const bytes=checkedBytes(body,file,signal,first.published ? undefined : authorize);
        if (recovered) {
          // A retry still has to supply the declared bytes. A lost response
          // must never cause a second PUT for a verified immutable object.
          for await (const _ of bytes) { /* drain and validate */ }
          if (first.published) return;
        } else {
          await store.put(key,bytes,size_bytes,sha256,signal);
          await verifyObject(store,key,file,signal,authorize);
        }
        signal.throwIfAborted();
        await claim('commit');
      } catch (error) {
        if (!first.published) await claim('release').catch(()=>{});
        throw error;
      }
    },
  };
}
