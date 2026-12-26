import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { usePages } from './directory-pages';

type Kind = 'waiting_approval' | 'waiting_input';
export type PendingCandidate = {
  position:number; name:string;
  trial?:{ordinal:number;repetition:number;retried:boolean};
};
type Target = { run: string; kind: Kind; attempt?: string | null | undefined; candidate?:PendingCandidate | undefined };
type Lookup = Target & {
  source: HTMLElement; trigger: HTMLButtonElement; status: 'searching' | 'found' | 'absent' | 'error';
  cursors: (string|null)[];
};
const Navigation = createContext<{
  inbox: RefObject<HTMLDivElement | null>;
  lookup: Lookup | undefined;
  update: (next?: Lookup) => void;
} | null>(null);

function focusRequest(inbox: HTMLElement | null, target: Target) {
  const entry = Array.from(inbox?.querySelectorAll<HTMLElement>('[data-pending-state]') ?? [])
    .find(node => node.dataset.taskRun === target.run && node.dataset.pendingState === target.kind
      && (!target.attempt || node.dataset.attempt === target.attempt)
      && Number(node.dataset.deadline) > Date.now());
  entry?.focus({preventScroll:true});
  entry?.scrollIntoView({block:'center'});
  return !!entry;
}

export function PendingNavigation({children}: {children:ReactNode}) {
  const inbox = useRef<HTMLDivElement>(null);
  const [lookup,update] = useState<Lookup>();
  useLayoutEffect(() => {
    if (lookup?.status === 'found' && !focusRequest(inbox.current,lookup)) update({...lookup,status:'absent'});
    if (lookup && lookup.status !== 'found' && (lookup.status !== 'searching' || lookup.cursors.length===1)) inbox.current?.focus();
  },[lookup]);
  return <Navigation.Provider value={{inbox,lookup,update}}>{children}</Navigation.Provider>;
}

export function PendingLink({run,state,attempt,candidate,label='查看待办'}:{
  run:string | null; state:string; attempt?:string | null | undefined; label?:string; candidate?:PendingCandidate;
}) {
  const nav=useContext(Navigation);
  if (!nav || !run || (candidate && !attempt) || (state!=='waiting_approval' && state!=='waiting_input')) return null;
  const target:Target={kind:state,run,attempt,candidate};
  return <button type="button" onClick={event=>{
    const trigger=event.currentTarget;
    const source=trigger.parentElement!;
    const found=focusRequest(nav.inbox.current,target);
    nav.update({...target,source,trigger,cursors:[null],status:found?'found':'searching'});
  }}>{label}</button>;
}

export function PendingInbox({children}:{children:ReactNode}) {
  const nav=useContext(Navigation);
  const lookup=nav?.lookup;
  return <div className="task-inbox" tabIndex={-1} ref={nav?.inbox}>
    {nav && lookup && <div role="status">
      {lookup.status==='searching' && <>正在查找任务 {lookup.run} 的待办…</>}
      {lookup.status==='absent' && <>任务 {lookup.run} 暂无有效待办。仅显示当前账号有权处理的请求。</>}
      {lookup.status==='error' && <>未能读取待办，请核对连接与权限后重试。</>}
      <button type="button" onClick={()=>{
        nav.update();
        // A response can remove the trigger. Return to the same row, never another action.
        if (lookup.trigger.isConnected) lookup.trigger.focus();
        else if (lookup.source.isConnected) lookup.source.focus();
      }}>{lookup.status==='searching'?'停止查找':lookup.source.isConnected?'返回原任务':'关闭定位'}</button>
    </div>}
    {children}
  </div>;
}

// Use the inbox's single reader. A separate background search would overwrite
// the desktop process's active page of authorized approval/answer handles.
export function useInboxPages(kind:Kind) {
  const pages=usePages();
  const nav=useContext(Navigation);
  const search=nav?.lookup?.kind===kind && nav.lookup.status==='searching' ? nav.lookup : undefined;
  function advance(result:undefined | {ok:false} | {ok:true;nextCursor:string|null;items:{
    runId:string;attemptId:string;delivery:string;expiresAt:string;
  }[]}) {
    if (!nav || !search) return false;
    if (!result?.ok) {
      nav.update({...search,status:'error'});
      return false;
    }
    const found=result.items.some(item=>item.runId===search.run && (!search.attempt || item.attemptId===search.attempt)
      && item.delivery==='waiting' && Date.parse(item.expiresAt)>Date.now());
    if (!found && result.nextCursor) {
      nav.update({...search,cursors:[...search.cursors.slice(-31),result.nextCursor]});
      return true;
    }
    if (found) pages.locate(search.cursors);
    nav.update({...search,status:found?'found':'absent'});
    return !found;
  }
  function candidateFor(item:{runId:string;attemptId:string}) {
    const lookup=nav?.lookup;
    if (lookup?.status!=='found' || lookup.kind!==kind || !lookup.candidate ||
        lookup.run!==item.runId || lookup.attempt!==item.attemptId) return null;
    const {position,name,trial}=lookup.candidate;
    return <p>{trial?'试验 '+trial.ordinal+' · 候选 ':'对比候选 '}{position} · <bdi>{name}</bdi>
      {trial && <> · 第 {trial.repetition} 次重复 · {trial.retried?'重试':'首次执行'}</>}</p>;
  }
  return {pages,search,advance,candidateFor,cursor:search ? search.cursors.at(-1) : pages.cursor};
}
