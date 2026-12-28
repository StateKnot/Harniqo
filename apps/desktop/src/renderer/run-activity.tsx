import { useLayoutEffect, useRef, useState } from 'react';
import { eventPageCursor } from '../shared/interface';
import { useRunPage } from './use-run-page';
import type { HarnessDeployment, HarnessRun, RunEvent, RunEventsPage } from '../shared/interface';

const toolOutcomes = { succeeded: '成功', failed: '失败', denied: '已拒绝', cancelled: '已取消' } as const;
const captureIssues = {
  truncated: '执行过程记录有缺口，部分工具调用或预览内容可能缺失。',
  limited: '过程记录已达到采集上限，后续步骤未记录。',
  unavailable: '未取得完整的执行过程记录，无法确认全部工具调用。',
};

const childStates = { started:'开始', completed:'完成', failed:'失败', timeout:'超时', cancelled:'已取消', unknown:'结果未知' };

export function RunProgress({run, disconnected, label, harness}: {
  run:HarnessRun; disconnected:boolean; label:string; harness?:HarnessDeployment['harness'];
}) {
  const tools = run.activeTools ?? [];
  const children = run.activeChildren ?? [];
  const live = !disconnected && run.state === 'running';
  let status = label;
  if (disconnected) status = '执行状态未知，正在重新连接';
  else if (run.state === 'reconciling') status = '执行状态未知，正在核对';
  else if (live) {
    if (tools.length) status = '正在执行工具';
    else if (children.length) status = '正在执行子任务';
    else if (run.trackingLimited) status = '部分步骤状态未知';
    else status = run.generating ? '正在生成回复' : '执行中，等待下一条进度';
  }
  return <>
    <p className="workbench-run-status">{status}</p>
    {!disconnected && harness === 'hermes' && run.state === 'cancelled' && run.identity?.nativeRunId &&
      <p>在同一会话继续对话时，Hermes 可能需要等待最多 5 分钟才能释放会话锁。下一条指令受理后无需重发。</p>}
    {live && (tools.length > 0 || children.length > 0) && <ul aria-label="当前执行步骤">
      {tools.map(tool => <li key={'tool-' + tool.callId}><bdi>{tool.name}</bdi> · <bdi>{tool.callId}</bdi></li>)}
      {children.map(id => <li key={'child-' + id}>子任务 · <bdi>{id}</bdi></li>)}
    </ul>}
    {live && run.trackingLimited && <p>并行步骤过多，部分进度仅在执行时间线中显示。</p>}
  </>;
}

export function RunActivity({ run }: { run: HarnessRun }) {
  const state = run.activityState;
  const issue = state && state !== 'closed' ? captureIssues[state] : undefined;
  if (!run.tools?.length && !run.children?.length && !run.eventsPruned && !issue) return null;
  return <div className="workbench-turn">
    <h4>执行过程</h4>
    {issue && <p className="workbench-run-message">{issue}</p>}
    {run.eventsPruned && <p className="workbench-run-message">早期过程记录已过保留期。</p>}
    {(issue || run.eventsPruned) && run.reply && <p>下方是平台单独保存的最终回复。</p>}
    {run.children?.length ? <ul aria-label="最近结束的子任务">{run.children.map((child, index) => <li key={index}>
      子任务 <bdi>{child.id}</bdi> · {childStates[child.status]}
    </li>)}</ul> : null}
    {run.hasEarlierTools && <p>仅展示最近 {run.tools?.length} 次工具调用。</p>}
    {run.tools?.length ? <ul>{run.tools.map((tool, index) => <li key={index}>
      <bdi>{tool.callId}</bdi> · {toolOutcomes[tool.outcome]} · {tool.elapsedMs} 毫秒
    </li>)}</ul> : null}
  </div>;
}

const observed = new Intl.DateTimeFormat('zh-CN', {dateStyle:'short',timeStyle:'medium'});
type StateNames = Partial<Record<HarnessRun['state'],string>>;

function eventTitle(event: RunEvent, labels: StateNames) {
  if (event.state) return labels[event.state] ?? event.state;
  if (event.child) return <>子任务{childStates[event.child.status]} · <bdi>{event.child.id}</bdi></>;
  if (event.start) return <>工具开始 · <bdi>{event.start.name}</bdi> · <bdi>{event.start.callId}</bdi></>;
  if (event.tool) return <>工具{toolOutcomes[event.tool.outcome]} · <bdi>{event.tool.callId}</bdi> · {event.tool.elapsedMs} 毫秒</>;
  if (event.characters !== undefined) return (event.type === 'text.preview_delta' ? '回复预览' : '回复正文') + ' · ' + event.characters + ' 个字符';
  switch (event.type) {
    case 'attempt.result_observed': return '已收到执行结果';
    case 'approval.requested': return '请求审批';
    case 'input.requested': return '请求补充输入';
    case 'artifact.ready': return '产物已就绪';
    case 'usage.recorded': return '已记录用量';
    case 'native.observed': return '已记录原生事件引用';
    default: return '未识别事件 · ' + event.type;
  }
}

const failures:Record<string,string> = {
  cursor_expired:'部分事件已过保留期，分页位置已变化。请重新读取最新记录。',
  access_denied:'当前账号无权查看事件。',
  sign_in_required:'请重新登录后查看事件。',
  invalid_workbench_response:'事件分页或内容不一致，已停止显示此页。',
  history_not_found:'运行记录已不可用。',
};

function NativeRecords({events}: {events:RunEvent[]}) {
  const [open,setOpen] = useState(false);
  const logs = events.filter(event=>event.nativeLog);
  if (!logs.length) return <p>本页没有留存的原始日志。可翻页查看其他事件。</p>;
  return <details className="run-native-log" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>原始日志（已脱敏） · 本页 {logs.length} 条</summary>
    {open && <>
      <p>仅保留消息、工具和子任务的原生事件字段。正文、推理、参数和结果已过滤，原生序号可能不连续。</p>
      {logs.map(event=><div key={event.id}>
        <b>平台事件 #{event.seq} · 原生序号 {event.nativeLog!.seq}</b>
        <pre>{JSON.stringify(event.nativeLog,null,2)}</pre>
      </div>)}
    </>}
  </details>;
}

function EventWindow({runId, labels}: {runId:string; labels:StateNames}) {
  const [request,setRequest] = useState<{after:number | undefined; seq?:number}>({after:undefined});
  const [invalid,setInvalid] = useState(false);
  const target = useRef<HTMLLIElement>(null);
  const page = useRunPage<RunEventsPage>(runId, request,
    () => window.harniqo.readHarnessRunEvents(runId,request.after));
  useLayoutEffect(()=>{
    if (target.current && document.activeElement===document.body) target.current.focus();
  },[page]);
  function fetchPage(after?:number) {
    setInvalid(false);
    setRequest({after});
  }

  if (!page) return <p role="status">正在读取事件…</p>;
  if (!page.ok) return <>
    <p role="alert">{failures[page.error] ?? '暂时无法读取事件。'}</p>
    <button type="button" onClick={()=>page.error==='cursor_expired' ? fetchPage() : setRequest({...request})}>重新读取事件</button>
  </>;
  return <>
    {page.prunedThrough>0 && <p role="status">序号 1 至 {page.prunedThrough} 的事件已过保留期。</p>}
    {!page.events.length ? <p>当前没有可查看的事件。</p> : <>
      <p role="status">本页 #{page.after+1} 至 #{page.nextAfter} · 已记录至 #{page.lastSeq}</p>
      {(page.hasMore || page.previousAfter !== undefined) && <form className="run-event-jump" onSubmit={event=>{
        event.preventDefault();
        const value=String(new FormData(event.currentTarget).get('sequence')).trim();
        const seq=Number(value);
        if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(seq) || seq<=page.prunedThrough || seq>page.lastSeq) {
          setInvalid(true);
          return;
        }
        setInvalid(false);
        setRequest({after:eventPageCursor(seq,page.prunedThrough),seq});
      }}>
        <label>平台事件序号
          <input name="sequence" inputMode="numeric" autoComplete="off" aria-invalid={invalid}
            defaultValue={request.seq} onChange={()=>setInvalid(false)} />
        </label>
        <button type="submit">定位事件</button>
        {invalid && <span role="alert">请输入 {page.prunedThrough+1} 至 {page.lastSeq} 之间的整数。</span>}
      </form>}
      <NativeRecords events={page.events} />
      <ol className="run-events">
        {page.events.map(({nativeLog: _log, ...event})=><li key={event.id} tabIndex={-1}
          ref={event.seq===request.seq ? target : null} aria-current={event.seq===request.seq || undefined}>
          <strong>#{event.seq}</strong> · <time dateTime={event.persistedAt}>{observed.format(new Date(event.persistedAt))}</time>
          <div>{eventTitle(event, labels)}</div>
          <details>
            <summary>事件字段 · {event.type}</summary>
            <pre>{JSON.stringify(event,null,2)}</pre>
          </details>
        </li>)}
      </ol>
      <p>按平台保存顺序排列。事件字段已过滤正文、工具参数和授权信息。</p>
    </>}
    <div className="workbench-history-pages">
      {page.previousAfter !== undefined && page.previousAfter > page.prunedThrough &&
        <button type="button" onClick={()=>fetchPage(page.prunedThrough)}>最早留存</button>}
      {page.previousAfter !== undefined && <button type="button" onClick={()=>fetchPage(page.previousAfter)}>较早事件</button>}
      {page.hasMore && <button type="button" onClick={()=>fetchPage(page.nextAfter)}>较新事件</button>}
      <button type="button" onClick={()=>fetchPage()}>读取最新事件</button>
    </div>
  </>;
}

export function RunTimeline({run, labels}: {run:HarnessRun; labels:StateNames}) {
  const [open,setOpen] = useState(false);
  return <details className="run-timeline" onToggle={event=>setOpen(event.currentTarget.open)}>
    <summary>执行时间线与原始日志</summary>
    {open && <EventWindow key={run.id} runId={run.id} labels={labels} />}
  </details>;
}
