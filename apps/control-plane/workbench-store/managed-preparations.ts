import { sql } from 'kysely';
import type { Kysely } from 'kysely';
import { inScope, RunStoreError } from './index.ts';
import type { ProjectPrincipal } from './index.ts';

type Db = Kysely<unknown>;
type Scope = ProjectPrincipal & { platformEpoch: string };
export type ManagedPreparation = {
  preparation_id: string; principal_id: string; deployment_revision_id: string; runtime_instance_id: string;
  state: 'queued' | 'preparing' | 'awaiting_binding' | 'ready' | 'failed' | 'cleanup_queued' | 'cleaning' | 'cleaned' | 'cleanup_failed';
  revision: number;
  diagnostic_code: 'capacity_unavailable' | 'target_offline' | 'configuration_changed' | 'permission_revoked'
    | 'preparation_failed' | 'binding_timeout' | 'active_runs' | 'cleanup_failed' | null;
};
type Result<T> = T | { error: RunStoreError['code'] };
function unwrap<T extends object>(v: Result<T>): T {
  if ('error' in v) throw new RunStoreError(v.error);
  return v;
}

function directory<T extends object>(db:Db, scope:Scope, deployment:string, mode:string, pos:string|null, limit:number) {
  return inScope(db,scope,async tx => {
    const {rows} = await sql<{result:Result<T>}>`SELECT harniqo.preparation_directory(
      ${scope.projectId}::uuid,${deployment}::uuid,${mode}::text,${pos}::uuid,${limit}::int,${scope.platformEpoch}::uuid) AS result`.execute(tx);
    return unwrap(rows[0]!.result);
  });
}

export function listPreparationMembers(db:Db,scope:Scope,deployment:string,after:string|null,limit=20) {
  return directory<{members:{principal_id:string}[]; next_cursor:string|null}>(db,scope,deployment,'members',after,limit);
}
export function listPreparations(db:Db,scope:Scope,deployment:string,after:string|null,limit=20) {
  return directory<{preparations:ManagedPreparation[]; next_cursor:string|null}>(db,scope,deployment,'preparations',after,limit);
}
export function readPreparation(db:Db,scope:Scope,deployment:string,id:string) {
  return directory<ManagedPreparation>(db,scope,deployment,'one',id,1);
}
function command(db:Db,scope:Scope,deployment:string,key:string,action:string,subject:string,published:string|null,revision:number|null) {
  return inScope(db,scope,async tx => {
    const {rows} = await sql<{result:Result<ManagedPreparation>}>`SELECT harniqo.change_preparation(
      ${scope.projectId}::uuid,${deployment}::uuid,${action}::text,${subject}::uuid,${published}::uuid,${revision}::bigint,
      ${key}::text,${scope.platformEpoch}::uuid) AS result`.execute(tx);
    return unwrap(rows[0]!.result);
  });
}
export function createPreparation(db:Db,scope:Scope,deployment:string,key:string,input:{principal_id:string; deployment_revision_id:string}) {
  return command(db,scope,deployment,key,'create',input.principal_id,input.deployment_revision_id,null);
}
export function changePreparation(db:Db,scope:Scope,deployment:string,id:string,key:string,action:'retry'|'cleanup',input:{expected_revision:number}) {
  return command(db,scope,deployment,key,action,id,null,input.expected_revision);
}

export function listFirstPreparationMembers(db:Db,scope:Scope,deployment:string,after:string|null,limit:number) {
  return inScope(db,scope,async tx => {
    type Members={members:{principal_id:string}[];next_cursor:string|null};
    const {rows}=await sql<{result:Result<Members>}>`SELECT harniqo.first_preparation_members(
      ${scope.projectId}::uuid,${deployment}::uuid,${after}::uuid,${limit}::int) AS result`.execute(tx);
    return unwrap(rows[0]!.result);
  });
}

export function grantFirstPreparation(db:Db,scope:Scope,deployment:string,key:string,input:{principal_id:string;deployment_revision_id:string}) {
  return inScope(db,scope,async tx => {
    const {rows}=await sql<{result:Result<ManagedPreparation>}>`SELECT harniqo.grant_first_preparation(
      ${scope.projectId}::uuid,${deployment}::uuid,${input.principal_id}::uuid,${input.deployment_revision_id}::uuid,
      ${key}::text,${scope.platformEpoch}::uuid) AS result`.execute(tx);
    return unwrap(rows[0]!.result);
  });
}
