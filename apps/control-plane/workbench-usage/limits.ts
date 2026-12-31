import { sql, type Kysely } from 'kysely';
import { contractValidator } from '@harniqo/contracts/validation';
import { inScope, RunStoreError, type ProjectPrincipal } from '../workbench-store/index.ts';

const validChange=contractValidator('UsageLimitsChange');
const validSnapshot=contractValidator('UsageLimits');

export function usageLimits(db:Kysely<unknown>,scope:ProjectPrincipal,change?:{key:string;body:unknown}) {
  return inScope(db,scope,async tx=>{
    if(change) {
      if (!validChange(change.body)) throw new RunStoreError('VALIDATION_FAILED');
      await sql`SELECT harniqo.change_usage_limits(${scope.projectId},${change.key},${JSON.stringify(change.body)}::jsonb)`.execute(tx);
    }
    const {rows}=await sql<{snapshot:unknown}>`SELECT harniqo.read_usage_limits(${scope.projectId}) AS snapshot`.execute(tx);
    const view=rows[0]?.snapshot;
    if(!view) throw new RunStoreError('FORBIDDEN');
    // Fail inside the transaction if a revision cannot be read back by the client.
    if(!validSnapshot(view)) throw Error('invalid_usage_snapshot');
    return view;
  });
}
