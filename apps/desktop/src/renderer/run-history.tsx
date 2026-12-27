import { useRunWithdrawal } from './use-run-page';
import { useLayoutEffect, useRef, useState } from 'react';
import type { HarnessRun, HarnessRunHistoryItem, HarnessRunHistoryPage } from '../shared/interface';

export const runDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' });
const rowHeight = 88;
const overscan = 3;
const pageLimit = 3;
type Direction = 'older' | 'newer';
type Navigation = 'scroll' | 'button' | 'keyboard';
type Page = HarnessRunHistoryPage & { cursor: string | null };
type Props = {
  deploymentId: string;
  sessionId: string;
  first: HarnessRunHistoryPage;
  selected: string | undefined;
  active: HarnessRun | undefined;
  labels: Record<HarnessRun['state'], string>;
  onSelect: (item: HarnessRunHistoryItem) => void;
  onPage: (runs: HarnessRunHistoryItem[]) => void;
  onReset: (expired: boolean) => void;
  onDenied: (error: string) => void;
  errorMessage: (error: string) => string;
};

// Keep a moving window of three pages. Earlier positions are opaque
// cursors, so scrolling back through evicted pages rechecks server authority.
export function RunHistory({ deploymentId, sessionId, first, selected, active, labels, onSelect, onPage, onReset, onDenied, errorMessage }: Props) {
  const [pages, setPages] = useState<Page[]>(() => [{...first, cursor: null}]);
  const previous = useRef<(string | null)[]>([]);
  const list = useRef<HTMLUListElement>(null);
  const [viewport, setViewport] = useState({top:0, height:416});
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState<{direction:Direction; navigation:Navigation; error:string}>();
  const loading = useRef(false);
  const reposition = useRef<number | undefined>(undefined);
  const keyboard = useRef<string | undefined>(undefined);
  const runs = pages.flatMap(page => page.runs);
  // The workbench owns the first page and the selected/active run. Later
  // pages may also show a command whose access was withdrawn in another view.
  useRunWithdrawal((id,error) => {
    if (id!==selected && id!==active?.id &&
        pages.some(page=>page.cursor!==null && page.runs.some(item=>item.id===id))) onDenied(error);
  });
  const next = pages.at(-1)!.nextCursor;
  const start = Math.max(0, Math.floor(viewport.top / rowHeight) - overscan);
  const end = Math.min(runs.length, Math.ceil((viewport.top + viewport.height) / rowHeight) + overscan);

  useLayoutEffect(() => {
    const node = list.current!;
    const resize = new ResizeObserver(() => setViewport({top:node.scrollTop, height:node.clientHeight}));
    resize.observe(node);
    return () => resize.disconnect();
  }, []);

  useLayoutEffect(() => {
    const node = list.current!;
    if (reposition.current !== undefined) {
      node.scrollTop = reposition.current;
      reposition.current = undefined;
      setViewport({top:node.scrollTop, height:node.clientHeight});
    }
    if (keyboard.current) {
      const target = Array.from(node.querySelectorAll('button')).find(button => button.dataset.historyRunId === keyboard.current);
      if (target) {
        keyboard.current = undefined;
        target.focus({preventScroll:true});
      }
    }
  });

  useLayoutEffect(() => {
    if (issue?.error !== 'business_unavailable') return;
    const resume = () => void load(issue.direction, issue.navigation);
    window.addEventListener('online', resume);
    return () => window.removeEventListener('online', resume);
  }, [issue]);

  async function load(direction: Direction, navigation: Navigation = 'scroll') {
    const jump = navigation !== 'scroll';
    const focus = navigation === 'keyboard';
    const node = list.current;
    const older = direction === 'older';
    if (!node || loading.current || (older ? !next : !previous.current.length)) return;
    loading.current = true;
    setBusy(true);
    setIssue(undefined);
    const cursor = older ? next : previous.current.at(-1)!;
    const result = await window.harniqo.listHarnessRuns(deploymentId, cursor ?? undefined, sessionId)
      .catch(() => ({ok:false, error:'business_unavailable'} as const));
    if (node !== list.current) return;
    loading.current = false;
    setBusy(false);
    if (!result.ok) {
      if (['sign_in_required','deployment_changed','access_denied','history_not_found'].includes(result.error)) onDenied(result.error);
      else if (result.error === 'cursor_expired') onReset(true);
      else setIssue({direction, navigation, error:result.error});
      return;
    }
    // Scrolling away while a slow request was pending must not displace the
    // page now on screen. It can be fetched again on the next edge visit.
    if (!jump && (older ? node.scrollHeight - node.scrollTop - node.clientHeight : node.scrollTop) >= rowHeight) return;
    const page = {...result, cursor};
    const ids = new Set(runs.map(item => item.id));
    if (!page.runs.length || page.runs.some(item => ids.has(item.id))
      || (!older && page.nextCursor !== pages[0]!.cursor)
      || (older && page.nextCursor && (pages.some(p => p.cursor === page.nextCursor) || previous.current.includes(page.nextCursor)))) {
      onReset(true);
      return;
    }
    const updated = older ? [...pages, page] : [page, ...pages];
    let offset = 0;
    if (!older) {
      previous.current.pop();
      offset = page.runs.length * rowHeight;
      if (updated.length > pageLimit) updated.pop();
    } else if (updated.length > pageLimit) {
      const removed = updated.shift()!;
      previous.current.push(removed.cursor);
      offset = -removed.runs.length * rowHeight;
    }
    // Scroll anchoring is explicit because the browser cannot identify a
    // retained row when its former neighbours are outside the virtual list.
    if (focus) keyboard.current = older ? page.runs[0]!.id : page.runs.at(-1)!.id;
    const top = jump ? (older ? runs.length * rowHeight + offset : focus ? offset - rowHeight : 0) : node.scrollTop + offset;
    reposition.current = Math.max(0, top);
    setViewport({top:reposition.current, height:node.clientHeight});
    setPages(updated);
    onPage(page.runs);
  }

  function move(index: number) {
    const node = list.current!;
    const item = runs[index];
    if (!item) {
      if (!issue) void load(index < 0 ? 'newer' : 'older', 'keyboard');
      return;
    }
    keyboard.current = item.id;
    const top = index * rowHeight;
    node.scrollTop = Math.max(top + rowHeight - node.clientHeight, Math.min(node.scrollTop, top));
    setViewport({top:node.scrollTop, height:node.clientHeight});
  }

  return <>
    <ul ref={list} className="workbench-history-list" aria-label="运行历史" aria-busy={busy}
      onScroll={event => {
        const {scrollTop:top, clientHeight:height, scrollHeight} = event.currentTarget;
        setViewport({top, height});
        if (issue || busy) return;
        if (top > viewport.top && scrollHeight - top - height < rowHeight) void load('older');
        if (top < viewport.top && top < rowHeight) void load('newer');
      }}>
      <li aria-hidden="true" style={{height:start * rowHeight}} />
      {runs.slice(start,end).map((item,i) => <li key={item.id} style={{height:rowHeight}}
        aria-posinset={previous.current.length * first.runs.length + start + i + 1}
        aria-setsize={next ? -1 : previous.current.length * first.runs.length + runs.length}>
        <button type="button" data-history-run-id={item.id} aria-pressed={selected === item.id}
          onClick={() => onSelect(item)}
          onKeyDown={event => {
            if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
            event.preventDefault();
            move(start + i + (event.key === 'ArrowUp' ? -1 : 1));
          }}>
          <span className="workbench-history-preview">{item.promptPreview}</span>
          <span className="workbench-history-meta">
            <time dateTime={item.acceptedAt}>{runDate.format(new Date(item.acceptedAt))}</time>
            <span>{item.sessionId !== sessionId && '历史会话 · '}{labels[active?.id === item.id ? active.state : item.state]}</span>
          </span>
        </button>
      </li>)}
      <li aria-hidden="true" style={{height:(runs.length - end) * rowHeight}} />
    </ul>
    {busy && <p role="status">正在读取更多记录…</p>}
    {issue && <p className="probe-error" role="alert">{errorMessage(issue.error)}</p>}
    <div className="workbench-history-pages">
      {issue &&
        <button type="button" onClick={() => void load(issue.direction, issue.navigation)}>重试加载</button>}
      {!issue && previous.current.length > 0 &&
        <button type="button" disabled={busy} onClick={() => void load('newer', 'button')}>较新记录</button>}
      {!issue && next && <button type="button" disabled={busy} onClick={() => void load('older', 'button')}>较早记录</button>}
      {(issue || viewport.top > 0 || previous.current.length > 0) && <button type="button" onClick={() => onReset(false)}>回到最新</button>}
    </div>
  </>;
}
