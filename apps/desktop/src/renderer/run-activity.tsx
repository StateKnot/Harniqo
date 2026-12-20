import { useEffect, useState } from 'react';
import type { HarnessRun, RunEvent, RunEventsPage, WorkspaceResult } from '../shared/interface';

const toolOutcomes = { succeeded: '成功', failed: '失败', denied: '已拒绝', cancelled: '已取消' } as const;
const captureIssues = {
  truncated: '执行过程记录有缺口，部分工具调用或预览内容可能缺失。',
  limited: '过程记录已达到采集上限，后续步骤未记录。',
  unavailable: '未取得完整的执行过程记录，无法确认全部工具调用。',
};

export function RunActivity({ run }: { run: HarnessRun }) {
  const state = run.activityState;
  const issue = state && state !== 'closed' ? captureIssues[state] : undefined;
  if (!run.tools?.length && !run.eventsPruned && !issue) return null;
  return <div className="workbench-turn">
    <h4>执行过程</h4>
    {issue && <p className="workbench-run-message">{issue}</p>}
    {run.eventsPruned && <p className="workbench-run-message">早期过程记录已过保留期。</p>}
    {(issue || run.eventsPruned) && run.reply && <p>下方是平台单独保存的最终回复。</p>}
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
  cursor_expired:'此页事件已过保留期，请重新读取最新记录。',
  access_denied:'当前账号无权查看事件。',
  sign_in_required:'请重新登录后查看事件。',
  invalid_workbench_response:'事件分页或内容不一致，已停止显示此页。',
  history_not_found:'运行记录已不可用。',
};

function EventWindow({runId, labels}: {runId:string; labels:StateNames}) {
  const [page,setPage] = useState<WorkspaceResult<RunEventsPage>>();
  const [request,setRequest] = useState<{after:number | undefined}>({after:undefined});
  function fetchPage(after?:number) {
    setPage(undefined);
    setRequest({after});
  }
  useEffect(() => {
    let current = true;
    void window.harniqo.readHarnessRunEvents(runId,request.after)
      .catch(() => ({ok:false,error:'business_unavailable'} as const))
      .then(result => { if (current) setPage(result); });
    return () => { current=false; };
  },[runId,request]);

  if (!page) return <p role="status">正在读取事件…</p>;
  if (!page.ok) return <>
    <p role="alert">{failures[page.error] ?? '暂时无法读取事件。'}</p>
    <button type="button" onClick={()=>fetchPage(page.error==='cursor_expired' ? undefined : request.after)}>重新读取事件</button>
  </>;
  return <>
    {page.prunedThrough>0 && <p role="status">序号 1 至 {page.prunedThrough} 的事件已过保留期。</p>}
    {!page.events.length ? <p>当前没有可查看的事件。</p> : <>
      <ol className="run-events" start={page.after+1}>
        {page.events.map(event=><li key={event.id}>
          <time dateTime={event.persistedAt}>{observed.format(new Date(event.persistedAt))}</time>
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
    <summary>执行时间线与事件日志</summary>
    {open && <EventWindow key={run.id} runId={run.id} labels={labels} />}
  </details>;
}
