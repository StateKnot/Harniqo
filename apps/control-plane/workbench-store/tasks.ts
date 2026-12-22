import { sql, type Kysely } from 'kysely';
import { inScope, RunStoreError, type Principal, type ProjectPrincipal } from './index.ts';

type Page = { items: {id:string;accepted_at:string}[]; unread_count:number; alerts:unknown[] };

export function taskPage(db: Kysely<unknown>, auth: Principal, filter: string, text: string, limit: number,
  position?: {acceptedAt:string;id:string}, projectId: string | null = null) {
  return inScope(db,auth,async tx => {
    const {rows} = await sql<{page:Page}>`SELECT harniqo.task_page(${filter},${text},${position?.acceptedAt ?? null},
      ${position?.id ?? null},${limit+1},${projectId}::uuid) AS page`.execute(tx);
    return rows[0]!.page;
  });
}

export function markTaskRead(db: Kysely<unknown>, auth: ProjectPrincipal, runId: string, revision: number) {
  return inScope(db,auth,async tx => {
    const {rows} = await sql<{result:string}>`SELECT harniqo.mark_task_read(${auth.projectId},${runId},${revision}) AS result`.execute(tx);
    const result = rows[0]?.result;
    if (result !== 'OK') throw new RunStoreError(result === 'REVISION_CONFLICT' ? 'REVISION_CONFLICT' : 'NOT_FOUND');
    return {run_id:runId,revision};
  });
}
