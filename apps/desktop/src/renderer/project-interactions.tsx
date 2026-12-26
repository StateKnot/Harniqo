import type { ToolApproval } from '../shared/interface';
import { createContext, useContext, useRef, useState, type ReactNode } from 'react';

export type AnswerDraft = { text: string; selected: string[]; reason: string; key: string; deadline: number };

function useSubmission() {
  const [notice, setNotice] = useState('');
  const [sending, setSending] = useState(false);
  const busy = useRef(false);
  return { notice, setNotice, sending, setSending, busy };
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
