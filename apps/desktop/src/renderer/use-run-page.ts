import { useEffectEvent, useLayoutEffect, useState } from 'react';
import type { WorkspaceResult } from '../shared/interface';

export const lostAccess = (error: string) => ['access_denied','history_not_found','sign_in_required'].includes(error);

// A run can be open in the conversation, task center and report at once.
// Only the currently mounted views in this window receive the denied run ID.
const listeners = new Set<(runId:string, error:string) => void>();

export function useRunWithdrawal(clear:(runId:string, error:string) => void) {
  const notify = useEffectEvent(clear);
  useLayoutEffect(() => {
    const listener = (id:string,error:string) => notify(id,error);
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, []);
}

// A temporary failure or expired page cursor does not revoke the underlying run.
export function useRunPage<T>(
  runId: string, request: unknown, read: () => Promise<WorkspaceResult<T>>,
) {
  const [page,setPage] = useState<WorkspaceResult<T>>();
  const load = useEffectEvent(read);
  useLayoutEffect(() => {
    let current = true;
    setPage(undefined);
    void load().catch(() => ({ok:false,error:'business_unavailable'} as const)).then(result => {
      if (!current) return;
      if (!result.ok && lostAccess(result.error)) {
        for (const clear of listeners) clear(runId,result.error);
      }
      setPage(result);
    });
    return () => { current = false; };
  }, [runId,request]);
  return page;
}
