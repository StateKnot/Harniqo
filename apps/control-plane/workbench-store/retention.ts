import { sql, type Kysely } from 'kysely';
import { contractValidator } from '@harniqo/contracts/validation';
import { inScope, RunStoreError, type ProjectPrincipal } from './index.ts';

const validChange=contractValidator('RetentionChange');
const validSettings=contractValidator('RetentionSettings');

export function retentionSettings(db:Kysely<unknown>,scope:ProjectPrincipal,change?:{key:string;body:unknown}) {
  return inScope(db,scope,async tx=>{
    if(change && !validChange(change.body)) throw new RunStoreError('VALIDATION_FAILED');
    const {rows}=await sql<{settings:unknown}>`SELECT harniqo.retention_settings(
      ${scope.projectId},${change?.key??null},${change?JSON.stringify(change.body):null}::jsonb) AS settings`.execute(tx);
    const settings=rows[0]?.settings;
    if(!validSettings(settings)) throw Error('invalid_retention_settings');
    return settings;
  });
}

const validDisposition=contractValidator('DispositionCommand');
const validImpact=contractValidator('DispositionImpact');

export function taskDisposition(db:Kysely<unknown>,scope:ProjectPrincipal,runId:string,key:string,body:unknown) {
  if(!validDisposition(body)) throw new RunStoreError('VALIDATION_FAILED');
  return inScope(db,scope,async tx=>{
    const {rows}=await sql<{impact:unknown}>`SELECT harniqo.task_disposition(
      ${scope.projectId},${runId},${key},${JSON.stringify(body)}::jsonb) AS impact`.execute(tx);
    const impact=rows[0]?.impact;
    if(!validImpact(impact)) throw Error('invalid_disposition_impact');
    return impact;
  });
}
