import { sql, type Kysely } from 'kysely';
import schema from '../../../packages/contracts/schemas/contract.schema.json' with {type:'json'};
import { checkMembership, inScope, RunStoreError, type Principal, type ProjectPrincipal } from './index.ts';

// The desktop can inspect the schema but never evaluates remote schemas or fetches references.
const {ConfigurationOption,Identifier,ImageDigest,ResourceLimits,McpPins,Sha256}=schema.$defs;
const configuration_schema_json=JSON.stringify({$schema:schema.$schema,...ConfigurationOption,$defs:{Identifier,ImageDigest,ResourceLimits,McpPins,Sha256}},null,2);

export function runtimeCatalog(db:Kysely<unknown>,principal:Principal,cursor:string|null,limit:number) {
  return inScope(db,principal,async tx=>{
    const {rows}=await sql<{id:string;manifest:object}>`SELECT id,manifest FROM harniqo.runtime_releases
      WHERE retired_at IS NULL AND (${cursor}::uuid IS NULL OR id>${cursor}::uuid)
      ORDER BY id LIMIT ${limit+1}`.execute(tx);
    return {releases:rows.slice(0,limit).map(row=>row.manifest),configuration_schema_json,
      next_cursor:rows.length>limit?rows[limit-1]!.id:null};
  });
}

export function sessionCapabilities(db:Kysely<unknown>,scope:ProjectPrincipal,sessionId:string) {
  return inScope(db,scope,async tx=>{
    await checkMembership(tx,scope,false);
    const {rows}=await sql<{result:object|null}>`SELECT harniqo.member_session_capabilities(${scope.projectId},${sessionId}) AS result`.execute(tx);
    if (!rows[0]?.result) throw new RunStoreError('NOT_FOUND');
    return rows[0].result;
  });
}
