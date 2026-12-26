import type { ToolApproval, WorkspaceResult } from '../shared/interface';
import { createContext, useContext, useRef, useState, type ReactNode } from 'react';

export type AnswerDraft = { text: string; selected: string[]; reason: string; key: string; deadline: number };

function useSubmission() {
  const [notice, setNotice] = useState('');
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  // Remember the identity, never infer a successful write from a lost reply.
  const uncertain = useRef<string | undefined>(undefined);
  function reconcile<T extends {delivery:string; expiresAt:string}>(
    result:WorkspaceResult<{items:T[]}>|undefined, key:(item:T)=>string, waiting:string,
  ) {
    if (!uncertain.current || !result) return;
    if (!result.ok) {
      if (['access_denied','sign_in_required'].includes(result.error)) {
        uncertain.current = undefined;
        setNotice('已失去访问权限，无法核对提交结果。');
      }
      return;
    }
    const latest = result.items.find(item => key(item) === uncertain.current);
    if (!latest) return; // A different page or attempt is not a receipt.
    if (latest.delivery === 'waiting' && Date.parse(latest.expiresAt) > Date.now()) {
      setNotice(waiting);
      return;
    }
    // Display the platform record. Someone else may have acted while offline.
    uncertain.current = undefined;
    setNotice('');
  }
  return { notice, setNotice, sending, setSending, busy, uncertain, reconcile };
}

function useInteractions() {
  const [drafts, setDrafts] = useState<Record<string, AnswerDraft>>({});
  const answer = useSubmission();
  const [conflict, setConflict] = useState<Pick<ToolApproval, 'id' | 'digest' | 'attemptId'>>();
  const approval = { ...useSubmission(), conflict, setConflict };
  return { drafts, setDrafts, answer, approval };
}

const Interactions = createContext<ReturnType<typeof useInteractions> | null>(null);

// The project scope survives a transient directory outage. The inbox pages do
// not: they must reload authorized requests before exposing any actions again.
export function ProjectInteractions({ children }: { children: ReactNode }) {
  const state = useInteractions();
  return <Interactions.Provider value={state}>{children}</Interactions.Provider>;
}

export function useProjectInteractions() {
  const state = useContext(Interactions);
  if (!state) throw new Error('Inbox requires ProjectInteractions');
  return state;
}
