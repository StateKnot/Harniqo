import { sql, type Kysely } from 'kysely';
import { contractValidator } from '@harniqo/contracts/validation';
import { inScope, RunStoreError, type Principal } from '../workbench-store/index.ts';

const validChange = contractValidator<{organization_id:string;principal_id:string;target_id?:string}>('TeamChange');
const validId = contractValidator<string>('Identifier');
const validReceipt = contractValidator('TeamReceipt');

export function readAudit(db:Kysely<unknown>, actor:Principal, query:Record<string,unknown>) {
  const {project_id:project, after} = query;
  if (Object.keys(query).some(k=>k!=='project_id' && k!=='after')
    || (project !== undefined && !validId(project)) || (after !== undefined && !validId(after))) {
    throw new RunStoreError('VALIDATION_FAILED');
  }
  return inScope(db,actor,async tx=>{
    const {rows} = await sql<{page:unknown}>`SELECT harniqo.read_changes(${project??null},${after??null}) AS page`.execute(tx);
    return rows[0]?.page;
  });
}

export function readTeam(db:Kysely<unknown>, actor:Principal, query:Record<string,unknown>) {
  const { section, project_id:project, after } = query;
  if (Object.keys(query).some(key=>!['section','project_id','after'].includes(key))
    || typeof section !== 'string' || !['projects','members','invitations'].includes(section)
    || (project !== undefined && (section!=='members' || !validId(project))) || (after !== undefined && !validId(after))) {
    throw new RunStoreError('VALIDATION_FAILED');
  }
  return inScope(db,actor,async tx=>{
    const { rows } = await sql<{page:unknown}>`SELECT harniqo.read_team(${section},${project??null},${after??null}) AS page`.execute(tx);
    return rows[0]?.page;
  });
}

export function changeTeam(db:Kysely<unknown>, actor:Principal, key:string, body:unknown) {
  if (!validChange(body)) throw new RunStoreError('VALIDATION_FAILED');
  const {organization_id,principal_id,target_id,...command} = body;
  if (organization_id!==actor.organizationId || principal_id!==actor.principalId) throw new RunStoreError('FORBIDDEN');
  return inScope(db,actor,async tx=>{
    const payload = JSON.stringify({...command,principal_id:target_id});
    const { rows } = await sql<{receipt:unknown}>`SELECT harniqo.change_team(${key},${payload}::jsonb) AS receipt`.execute(tx);
    if (!validReceipt(rows[0]?.receipt)) throw Error('invalid_team_receipt');
    return rows[0]?.receipt;
  });
}
