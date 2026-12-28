import { lostAccess, useRunWithdrawal } from './use-run-page';
import { PendingLink, PendingInbox } from './pending-navigation';
import { useCallback, useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react';
import { HARNESS_LABELS, TASK_FILTERS, type DeploymentPreparation, type HarnessRun, type TaskFilter, type TaskPage, type WorkTask } from '../shared/interface';
import { diagnostics, labels as instanceLabels } from './deployment-preparations';
import { PageButtons, usePages } from './directory-pages';
import { RunActivity, RunProgress, RunTimeline } from './run-activity';
import { RunUsage } from './run-usage';
import { ArtifactList, RunInputs, type Baseline } from './artifact-list';
import {TaskDisposition} from './task-disposition';
import { RunDiagnostic } from './run-diagnostic';
import { RunRecoveryPanel } from './run-recovery';
import { runDate } from './run-history';

type Labels = Record<HarnessRun['state'],string>;
type Message = (code:string) => string;
const filters: Record<TaskFilter,string> = {
  all:'未归档任务', archived:'已归档', active:'执行中', waiting:'等待处理', attention:'失败或状态未知', completed:'已结束或取消', unread:'未读',
};
const unavailable = () => ({ok:false,error:'business_unavailable'} as const);

function Resource({task, id, changed, message}: {task: WorkTask; id:string; changed:()=>void; message:Message}) {
  const [row,setRow] = useState<DeploymentPreparation>();
  const [issue,setIssue] = useState('');
  const [check,setCheck] = useState(0);
  const [busy,setBusy] = useState(false);
  const [command,setCommand] = useState<{key:string;revision:number;retry:boolean}>();
  const lock = useRef(false);
  useEffect(() => {
    let active = true;
    let timer: number;
    async function read() {
      const data = await window.harniqo.readDeploymentPreparation(task.projectId,task.deploymentId,id).catch(unavailable);
      if (!active) return;
      setIssue(data.ok ? '' : data.error);
      setRow(data.ok ? data.preparation : undefined);
      if (data.ok && ['cleanup_queued','cleaning'].includes(data.preparation.state)) timer = window.setTimeout(read,3000);
    }
    void read();
    return () => { active = false; window.clearTimeout(timer); };
  }, [id,task.projectId,task.deploymentId,check]);
  async function cleanup() {
    if (!command || lock.current) return;
    lock.current = true;
    setBusy(true);
    const result = await window.harniqo.changeDeploymentPreparation(task.projectId,task.deploymentId,id,
      'cleanup',command.revision,command.key).catch(unavailable);
    setBusy(false);
    lock.current = false;
    if (!result.ok && ['business_unavailable','invalid_workbench_response'].includes(result.error)) {
      setCommand({...command,retry:true});
      return;
    }
    setCommand(undefined);
    if (!result.ok) {
      setRow(undefined);
      setIssue(result.error);
      return;
    }
    setRow(result.preparation);
    setCheck(x => x+1);
    changed();
  }
  return <div className="workbench-notice">
    <strong>本次任务使用的托管实例</strong>
    {issue && <p role="alert">{issue === 'preparation_conflict' ? '实例状态已变化，请刷新。' : message(issue)}</p>}
    {row && <p>{row.runtime_instance_id} · {instanceLabels[row.state]} {row.diagnostic_code && diagnostics[row.diagnostic_code]}</p>}
    {command ? <>
      <p>清理将回收此会话的托管实例，历史运行仍保留。请确认无需继续使用。</p>
      {command.retry && <p role="status">清理结果未确认，请使用原请求重试。</p>}
      <button type="button" disabled={busy} onClick={()=>void cleanup()}>{command.retry ? '重试清理请求' : '确认清理实例'}</button>
      {!command.retry && <button type="button" disabled={busy} onClick={()=>setCommand(undefined)}>返回</button>}
    </> : <>
      {row && ['ready','failed','cleanup_failed'].includes(row.state) &&
        <button type="button" onClick={()=>setCommand({key:crypto.randomUUID(),revision:row.revision,retry:false})}>清理实例</button>}
      <button type="button" onClick={()=>setCheck(x=>x+1)}>刷新实例</button>
    </>}
  </div>;
}

type Actions = {stopControls:(run:HarnessRun,task:WorkTask)=>ReactNode; refreshHistory:()=>void};

function TaskDetail({task,labels,message,changed,offline,stopControls,refreshHistory,archiveChanged,discard}: Actions & {
  discard:(error:string)=>void;
  archiveChanged:(notice:string,action:string)=>void;
  task:WorkTask; labels:Labels; message:Message; changed:()=>void; offline:boolean;
}) {
  const [run,setRun] = useState<HarnessRun>();
  const [issue,setIssue] = useState('');
  const [attempt,setAttempt] = useState(0);
  const [baseline,pin] = useState<Baseline>();
  useEffect(() => {
    if (offline) return;
    let active = true;
    let timer: number | undefined;
    const retry = () => setAttempt(n=>n+1);
    void window.harniqo.readHarnessRun(task.id).catch(unavailable).then(result => {
      if (!active) return;
      if (!result.ok && lostAccess(result.error)) { discard(result.error); return; }
      setIssue(result.ok ? '' : result.error);
      if (result.ok) setRun(result.run);
      else if (result.error === 'business_unavailable') {
        // A successful list refresh can carry the same revision indefinitely.
        // Retry this read only, never the operation that led to it.
        timer = window.setTimeout(retry, 5000);
        window.addEventListener('online', retry, {once:true});
      } else setRun(undefined);
    });
    return () => {
      active=false;
      window.clearTimeout(timer);
      window.removeEventListener('online', retry);
    };
  },[task.id,task.revision,attempt,offline,discard]);
  const terminal = run && ['succeeded','failed','cancelled'].includes(run.state);
  return <section className="workbench-run" aria-label="任务详情">
    <div className="workbench-heading"><h4>{HARNESS_LABELS[task.harness]} · <bdi>{task.deploymentName}</bdi> · {task.id}</h4>
      <button type="button" disabled={offline} onClick={()=>setAttempt(n=>n+1)}>刷新详情</button></div>
    <p>项目 {task.projectId} · 会话 {task.sessionId}</p>
    {task.sharedBy && <p>项目共享 · 提交人 {task.sharedBy}</p>}
    {issue && <p role="alert">{message(issue)}</p>}
    {!issue && !run && <p>正在读取任务…</p>}
    {run && <>
      <RunProgress run={run} harness={task.harness} label={labels[run.state]} disconnected={offline || !!issue}/>
      <div className="workbench-turn"><h4>下发指令</h4><p>{run.prompt ?? task.promptPreview}</p></div>
      {!run.historyRemoved && !offline && !issue && <RunInputs onAccessLost={discard} key={run.id} runId={run.id} projectId={task.projectId} message={message}/>}
      {run.message && <p>{run.message}</p>}
      <RunActivity run={run} />
      {!issue && !offline && stopControls(run,task)}
      {!task.sharedBy && <RunRecoveryPanel key={run.id+'/'+run.revision} run={run} offline={offline || !!issue} message={message} accepted={refreshHistory}/>}
      {!task.sharedBy && !offline && !issue && <TaskDisposition onAccessLost={discard} key={'archive/'+run.id} runId={run.id} changed={archiveChanged}/>}
      {!task.sharedBy && !offline && !issue && <RunDiagnostic key={['diagnostic',run.id,run.revision,run.historyRemoved,run.eventsPruned].join('/')} runId={run.id} message={message} onAccessLost={discard}/>}
      {run.reply && <div className="workbench-turn workbench-reply"><h4>执行结果</h4><p>{run.reply}</p></div>}
      <RunTimeline key={run.id} run={run} labels={labels} />
      <RunUsage runId={run.id} terminal={!!terminal} failed={run.state==='failed'} />
      <ArtifactList onAccessLost={discard} key={run.id+run.state} runId={run.id} projectId={task.projectId} message={message} baseline={baseline} pin={pin}/>
      {terminal && task.preparationId && !issue && !offline &&
        <Resource key={task.preparationId} id={task.preparationId} task={task} changed={changed} message={message}/>}
    </>}
  </section>;
}

type TaskCenterProps = Actions & {
  projectId: string | undefined;
  archiveVersion?:number; removed?:(action:string)=>void;
  labels:Labels; message:Message; children:(openTask:(id:string)=>void)=>ReactNode; changed:()=>void;
};

// The project key owns navigation. Results and action handles must be fetched
// again after a deployment refresh, even when the project is unchanged.
function useTaskNavigation() {
  const [expanded,setExpanded] = useState(false);
  const [draft,setDraft] = useState('');
  const [text,setText] = useState('');
  const [filter,setFilter] = useState<TaskFilter>('all');
  const pages = usePages();
  const [selected,setSelected] = useState('');
  // Keep a deliberate ID lookup selected only if the new page includes that exact Run.
  useEffect(() => {
    setSelected(id => filter==='all' && text===id && !pages.cursor ? id : '');
  },[filter,text,pages.cursor]);
  return {expanded,setExpanded,draft,setDraft,text,setText,filter,setFilter,pages,selected,setSelected};
}

export function TaskCenter({ready,...props}:TaskCenterProps & {ready:boolean}) {
  const navigation=useTaskNavigation();
  return ready ? <TaskResults {...props} navigation={navigation}/> : null;
}

function TaskResults({navigation,projectId,labels,message,children,changed,stopControls,refreshHistory,archiveVersion,removed}:
  TaskCenterProps & {navigation:ReturnType<typeof useTaskNavigation>}) {
  // Notifications and approvals share a separate lookup. Keep the original search draft, page
  // stack and selection, but reauthorize both views on each switch.
  const lookup = useTaskNavigation();
  const lookupTarget = useRef('');
  const center = useRef<HTMLElement>(null);
  const {expanded,setExpanded,draft,setDraft,text,setText,filter,setFilter,pages,selected,setSelected} =
    lookup.expanded ? lookup : navigation;
  const [page,setPage] = useState<TaskPage>();
  const [error,setError] = useState('');
  const [notice,setNotice] = useState('');
  const [last,setLast] = useState<number>();
  const [marking,setMarking] = useState(false);
  const [refresh,setRefresh] = useState(0);
  const reload = () => setRefresh(n=>n+1);
  const generation = useRef(0);
  function switchLookup(id: string) {
    generation.current++;
    setPage(undefined);
    setNotice('');
    setError('');
    setLast(undefined);
    lookupTarget.current = id;
    lookup.pages.first();
    lookup.setFilter('all');
    lookup.setText(id);
    lookup.setDraft(id);
    lookup.setSelected(id);
    lookup.setExpanded(!!id);
    reload();
    center.current?.focus({preventScroll:true});
    center.current?.scrollIntoView({block:'start'});
  }
  const openNotice = useEffectEvent((project:string, id:string) => {
    if (project === projectId) switchLookup(id);
  });
  useEffect(() => window.harniqo.onTaskNotice((project,id) => openNotice(project,id)), []);
  const discard = useCallback((reason:string) => {
    generation.current++;
    setPage(undefined);
    setLast(undefined);
    setSelected('');
    setNotice(message(reason));
    setRefresh(n=>n+1);
  },[message,setSelected]);
  const offline = error === 'business_unavailable';
  const current = page?.items.find(item=>item.id===selected);
  useRunWithdrawal((id,error) => {
    if (page?.items.some(item=>item.id===id)) discard(error);
  });
  useEffect(() => {
    setPage(undefined);
    setNotice('');
    setLast(undefined);
  },[filter,text,pages.cursor]);
  useEffect(() => {
    let active = true;
    let timer: number;
    const version = generation.current;
    async function poll() {
      const result = await window.harniqo.listTasks(filter,text,pages.cursor ?? undefined).catch(unavailable);
      if (!active || version !== generation.current) return;
      setError(result.ok ? '' : result.error);
      if (result.ok) {
        // Search also matches command text. A mention of the ID in another
        // command must never be presented as the requested task.
        setPage(lookupTarget.current && text === lookupTarget.current
          ? {...result, items:result.items.filter(item=>item.id===text && item.projectId===projectId)}
          : result);
        setLast(Date.now());
      } else if (result.error !== 'business_unavailable') {
        setPage(undefined);
        setSelected('');
        setLast(undefined);
      }
      if (result.ok || result.error !== 'sign_in_required') timer = window.setTimeout(poll,12000);
    }
    void poll();
    window.addEventListener('online',reload);
    return () => { active = false; window.clearTimeout(timer); window.removeEventListener('online',reload); };
  }, [filter,text,pages.cursor,refresh,archiveVersion]);

  async function mark(task: WorkTask) {
    if (marking) return;
    setMarking(true);
    const result = await window.harniqo.markTaskRead(task.id,task.revision).catch(unavailable);
    setMarking(false);
    if (!result.ok && lostAccess(result.error)) { discard(result.error); return; }
    setNotice(result.ok ? '' : result.error==='task_changed' ? '任务有新进展，请查看更新。' : message(result.error));
    reload();
  }

  return <section ref={center} tabIndex={-1} aria-label="任务中心" className="task-center">
    <div className="workbench-heading">
      <h3>任务中心 {page && <span>{page.unreadCount} 条未读</span>}</h3>
      {lookup.expanded ? <button type="button" onClick={()=>switchLookup('')}>返回原任务列表</button>
        : <button type="button" aria-expanded={expanded} onClick={() => {setExpanded(!expanded);reload();}}>
          {expanded ? '收起任务' : '查看全部会话任务'}</button>}
    </div>
    {error && <div role="status">
      <p>{offline ? '连接中断，云端任务可能仍在执行。' + (last ? '仅显示上次同步状态 · '+new Date(last).toLocaleTimeString() : '') : message(error)}</p>
      <button type="button" onClick={reload}>重新连接任务中心</button>
    </div>}
    {expanded && <>
      <form className="task-search" onSubmit={e=>{e.preventDefault();pages.first();setText(draft.trim());reload();}}>
        <input type="search" aria-label="搜索任务" placeholder="指令、部署名称或任务、项目、会话编号" value={draft} maxLength={128} onChange={e=>setDraft(e.currentTarget.value)}/>
        <select aria-label="任务筛选" value={filter} onChange={e=>{pages.first();setFilter(e.currentTarget.value as TaskFilter);}}>
          {TASK_FILTERS.map(f=><option key={f} value={f}>{filters[f]}</option>)}
        </select>
        <button type="submit">搜索任务</button>
        <button type="button" onClick={()=>{pages.first();setFilter('all');setDraft('');setText('');reload();}}>重置筛选</button>
        <button type="button" onClick={reload}>刷新任务</button>
      </form>
      {notice && <p role="status">{notice}</p>}
      {page && !page.notificationsAvailable && <p>系统通知不可用，仍可在任务中心查看更新。</p>}
      {!page && !error && <p>正在同步任务…</p>}
      {page && !error && selected && !current ? <div className="workbench-notice" role="status">
        {filter==='all' && text===selected && !pages.cursor
          ? <p>未找到原任务。请检查已归档任务或项目访问权限。</p>
          : <>
            <p>原任务已不在当前列表中，可按任务编号查找最新结果。</p>
            <button type="button" onClick={()=>{
              pages.first();
              setFilter('all');
              setDraft(selected);
              setText(selected);
            }}>查找原任务</button>
          </>}
      </div> : page?.items.length===0 && <p>当前条件下没有任务。</p>}
      {page && <><ul aria-label="跨会话任务">
        {page.items.map(task=><li key={task.id} tabIndex={-1}>
          <button type="button" aria-pressed={task.id===selected} onClick={()=>setSelected(task.id===selected?'':task.id)}>
            <strong>{task.sharedBy && '项目共享 · '}{task.unread && '未读 · '}{labels[task.state]} · {HARNESS_LABELS[task.harness]} · <bdi>{task.deploymentName}</bdi></strong>
            <span><bdi>{task.promptPreview}</bdi></span>
            <small>{runDate.format(new Date(task.acceptedAt))} · 项目 {task.projectId.slice(0,8)} · 任务 {task.id.slice(0,8)}</small>
          </button>
          {current?.id===task.id && text!=='session:'+task.sessionId && <button type="button" disabled={offline} onClick={()=>{
            const query='session:'+task.sessionId;
            pages.first();
            setFilter('all');
            setDraft(query);
            setText(query);
          }}>查看同一会话</button>}
          {task.unread && <button type="button" disabled={marking || offline} onClick={()=>void mark(task)}>标为已读</button>}
          <PendingLink run={task.id} state={task.state}/>
          {current?.id===task.id && <TaskDetail discard={discard} archiveChanged={(n,action)=>{setNotice(n);setSelected("");reload();if(action.startsWith("delete_")) removed?.(action);}} stopControls={stopControls} refreshHistory={()=>{reload();refreshHistory();}} key={[task.id,archiveVersion,task.promptPreview==='〔运行历史已清理〕'].join('/')} task={task} labels={labels} message={message} changed={changed} offline={offline}/>}
        </li>)}
      </ul><PageButtons pages={pages} next={page.nextCursor}/></>}
    </>}
    <PendingInbox>{children(switchLookup)}</PendingInbox>
  </section>;
}
