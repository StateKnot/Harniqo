import {approvalRequirement} from '@harniqo/client/execution-requirements';
import {experimentBudgetGaps} from '../shared/experiment-budget';
import {WorkspaceReadiness} from './workspace-availability';
import {experimentProgress,experimentSave,type SaveLookup} from './experiment-control';
import { CandidateVersion, VersionSummary } from './runtime-catalog';
import { PendingLink, type PendingCandidate } from './pending-navigation';
import { DelegatedStop } from './delegated-stop';
import { useEffect,useEffectEvent,useLayoutEffect,useRef,useState } from 'react';
import { gradeReasons, GradeChecks, VerificationFile } from './verification-file';
import { TrialReviews,type OpenReview } from './trial-reviews';
import {faultLabels,parseSamples,sampleIndex,SampleEditor,type SampleText} from './reliability';
import { harnessLabel, isPluginHarness } from '@harniqo/client/harness-id';
import { CandidateConditions, conditionName } from './result-tables';
import { ReportPanel } from './experiment-report';
import { RerunChanges } from './experiment-history-comparison';
import { UsagePanel } from './experiment-usage';
import type { FaultPoint,ExperimentCommand,ExperimentProgress,DatasetVersion,ExperimentDraft,ExperimentManifest,ExperimentPage,TrialIssue } from '@harniqo/client/runtime';
import type { ExperimentAction,HarnessDeployment } from '../shared/interface';

type Props={projectId:string;errorMessage:(code:string)=>string;denied:(notice?:string)=>void};
const labels:Record<TrialIssue,string>={
  configuration:'执行配置不可用',draining:'暂停接收任务',capability:'缺少必需能力',files:'文件读写能力不足',
  approval:'不能执行审批',release:'发布阶段不匹配',verifier:'评分版本尚未核验',budget_policy:'预算策略不匹配',
};
const blockers:Record<ExperimentManifest['blockers'][number],string>={
  source_platform:'来源平台版本已变化',source_tasks:'任务输入或评分版本已变化',source_candidates:'候选、配置或环境已变化',
  source_matrix:'试验兼容性已变化',source_budget:'预算策略或计价版本已变化',
  no_eligible:'没有可执行的试验',concurrency:'并发超过平台上限',quota:'项目或组织剩余次数不足',
  max_runs:'实验运行次数上限不足',spend:'预留金额超出可用金额或实验上限',unpriced_budget:'请先配置项目金额策略和单次评分预留额度',
};
const limitNames={project:'项目剩余次数',organization:'组织剩余次数',runs:'实验运行次数上限',
  parallel:'平台并发上限',balance:'项目可用余额',cap:'实验金额上限'};
const purposes={exploratory:'探索实验',baseline:'正式基线',reliability:'可靠性实验'};
const perPage=30;
const maxCandidates=32;

type Action=ExperimentCommand['action'];
const actions:Record<Action,string>={start:'启动实验',pause:'暂停派发',resume:'恢复派发',cancel:'取消实验'};
const stages={planned:'未启动',running:'执行中',paused:'已暂停派发',cancelling:'正在等待停止确认',cancelled:'已取消',finished:'执行结束'};
const states:Record<ExperimentProgress['items'][number]['state'],string>={
  pending:'待派发',preparing:'准备中',incompatible:'不兼容',accepted:'已受理',queued:'排队中',provisioning:'分配环境',
  running:'运行中',waiting_approval:'等待审批',waiting_input:'等待输入',stopping:'停止中',reconciling:'核对中',
  succeeded:'运行成功',failed:'失败',cancelled:'已取消',
};
const reasons=new Map<string,string>([
  ...Object.entries(labels),
  ['ORGANIZATION_CONCURRENCY','组织并发已满'],['PROJECT_CONCURRENCY','项目并发已满'],
  ['EXPERIMENT_CONCURRENCY','实验并发已满'],['PROVIDER_CONCURRENCY','模型服务商并发已满'],
  ['PROVIDER_INTERACTIVE_RESERVE','模型服务商剩余名额已为交互运行预留'],
  ['ISOLATED_WORKSPACE_UNAVAILABLE','暂无独立工作区'],['PAUSED','已暂停派发'],
  ['QUOTA_EXCEEDED','并发或存储配额不足'],['BUDGET_EXCEEDED','预算或运行次数不足'],
  ['REVISION_CONFLICT','清单与执行配置不一致'],['FORBIDDEN','当前账号没有执行权限'],
  ['CONFIGURATION_UNAVAILABLE','执行环境不可用'],['CAPABILITY_UNSUPPORTED','执行能力不足'],
  ['ADMISSION_FAILED','运行准入失败'],['DEPLOYMENT_DRAINING','部署暂停接收任务'],
]);
type TrialStatus=ExperimentProgress['items'][number];
const missingScore=(item:TrialStatus)=>item.state==='succeeded' && !item.verification;
const scoreFilters={pendingScore:'pending',runningScore:'running',failedScore:'failed',scoreError:'verifier_error'} as const;
function hasScore(item:TrialStatus,state:typeof scoreFilters[keyof typeof scoreFilters]) {
  return item.verification?.state===state || item.judge?.state===state;
}
const waiting=(item:TrialStatus)=>!!item.issue && (item.state==='pending'||item.state==='preparing');
function WaitSummary({items}:{items:TrialStatus[]}) {
  const groups=new Map<string,number>();
  for(const item of items) {
    if(!waiting(item)) continue;
    const reason=reasons.get(item.issue!)??item.issue!;
    groups.set(reason,(groups.get(reason)??0)+1);
  }
  if(!groups.size) return null;
  return <ul aria-label="等待原因">{[...groups].map(([name,n])=><li key={name}>{name} · {n} 项</li>)}</ul>;
}
function SavedExperiment({plan,projectId,errorMessage,denied}:Props & {plan:ExperimentManifest}) {
  const review=useRef<OpenReview>(null);
  const [progress,setProgress]=useState<ExperimentProgress>();
  const [confirm,setConfirm]=useState<ExperimentCommand>();
  const [notice,setNotice]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [readFailures,setReadFailures]=useState(0);
  // Keep the revision to check, never a command to replay.
  const pendingCheck=useRef<Pick<ExperimentCommand,'action'|'revision'>|null>(null);
  const seq=useRef(0);
  const id=plan.draft.experiment_id;
  async function load(command?:ExperimentCommand) {
    const ticket=++seq.current;
    if(command) {setBusy(true);setConfirm(undefined);setNotice('');}
    try {
      const {result,checked}=await experimentProgress(window.harniqo.experiment,
        command?{action:'control',command,projectId,id}:{action:'progress',projectId,id});
      if(ticket!==seq.current) return;
      if(checked && command) pendingCheck.current={action:command.action,revision:command.revision};
      // A platform outage need not produce a browser offline/online event.
      // Retry only unavailable reads, never commands or protocol failures.
      setReadFailures(n=>(!command || checked) && !result.ok && result.error==='business_unavailable' ? n+1 : 0);
      if(!result.ok) {
        if(result.error==='access_denied'||result.error==='sign_in_required') {denied();return;}
        setError(pendingCheck.current?'未能核对最新进度，未自动重发指令。':errorMessage(result.error));
      } else if('progress' in result) {
        const next=result.progress;
        if(progress && next.revision<progress.revision) {
          setError('收到旧的实验进度，请刷新后核对。');return;
        }
        setProgress(next);
        const pending=pendingCheck.current;
        pendingCheck.current=null;
        if(pending && next.revision<=pending.revision && !['finished','cancelled'].includes(next.state)) {
          setError('尚未确认'+actions[pending.action]+'，未自动重发指令。请刷新进度后再决定是否重试。');return;
        }
        setNotice(pending?'已重新读取进度，当前状态为「'+stages[next.state]+'」。未自动重发指令。':'');
        setError('');
      } else setError('未收到实验进度。');
    } catch {
      if(ticket===seq.current) {
        setReadFailures(0);
        setError('未收到回执，请刷新进度核对执行状态。');
      }
    } finally {if(ticket===seq.current) setBusy(false);}
  }
  const active=progress && ['running','paused','cancelling'].includes(progress.state);
  const cancellations=plan.draft.injections?.run_cancel;
  const missing=progress?.items.filter(missingScore).length??0;
  const queued=progress?.items.filter(t=>hasScore(t,'pending')).length??0;
  const scoring=progress?.items.filter(t=>hasScore(t,'running')).length??0;
  // A Run can finish before its Harbor receipt creates a verification record.
  const follow=active || missing>0 || queued>0 || scoring>0;
  const retrySeconds=readFailures ? 15 * 2 ** Math.min(readFailures-1,2) : 0;
  // Refresh only the read side. Never supersede an in-flight command or
  // change the revision under an open confirmation.
  const reconnect=useEffectEvent(()=>{
    if(!busy && !confirm && (error || follow)) void load();
  });
  useEffect(()=>{
    void load();
    window.addEventListener('online',reconnect);
    return ()=>{seq.current++;window.removeEventListener('online',reconnect);};
  },[id,projectId]);
  useEffect(()=>{
    if(busy || confirm || (!retrySeconds && (!follow || error))) return;
    const ticket=seq.current;
    const timer=setTimeout(()=>{
      if(ticket===seq.current) void load();
    },retrySeconds ? retrySeconds*1000 : active?3000:15000);
    return ()=>clearTimeout(timer);
  },[progress,busy,confirm,error,active,follow,readFailures,retrySeconds]);
  const button=(action:Action)=>progress&&<button type="button" disabled={busy} onClick={()=>{
    const command={action,sha256:plan.sha256,revision:progress.revision};
    if(action==='cancel'||action==='start') setConfirm(command); else void load(command);
  }}>{actions[action]}</button>;
  const count=(...names:string[])=>progress?.items.filter(i=>names.includes(i.state)).length;
  return <>
    <section className="experiment-execution">
      {progress&&<p role="status">{stages[progress.state]} · 计划 {progress.items.length} · 运行成功 {count('succeeded')}
        {' · 失败 '}{count('failed')} · 已取消 {count('cancelled')} · 不兼容 {count('incompatible')}</p>}
      {progress && <p>独立评分 · 通过 {progress.items.filter(i=>i.verification?.state==='passed').length}
        {' · 未通过 '}{progress.items.filter(i=>i.verification?.state==='failed').length}
        {' · 评分异常 '}{progress.items.filter(i=>i.verification?.state==='verifier_error').length}
        {' · 待出分 '}{progress.items.filter(i=>i.verification?.state==='pending'||i.verification?.state==='running').length}
        {' · 缺少评分 '}{missing}</p>}
      {progress?.items.some(i=>i.judge) && <p>附加模型评审 · 通过 {progress.items.filter(i=>i.judge?.state==='passed').length}
        {' · 未通过 '}{progress.items.filter(i=>i.judge?.state==='failed').length}
        {' · 评分异常 '}{progress.items.filter(i=>i.judge?.state==='verifier_error').length}
        {' · 待出分 '}{progress.items.filter(i=>i.judge?.state==='pending'||i.judge?.state==='running').length}</p>}
      {(queued>0||scoring>0)&&<p>等待评分 {queued} 项试验 · 评分中 {scoring} 项试验。可在计划明细中分别筛选，包含附加模型评审。</p>}
      {missing>0&&<p>部分运行已成功，尚未收到评分记录。若持续缺失，请核对执行器回执和评分版本。</p>}
      {!active&&follow&&!error&&!confirm&&<p>执行已结束，每 15 秒自动刷新评分进度。</p>}
      {progress&&cancellations&&(progress.state==='running'||progress.state==='paused')&&
        <p>取消样本中正在运行 {cancellations.filter(n=>progress.items[n-1]?.state==='running').length} / {cancellations.length} 项。
          在计划明细筛选「运行中取消」核对目标。取消实验会影响全部试验，尚未启动就取消的样本不计入运行中取消。</p>}
      {progress && <WaitSummary items={progress.items}/>}
      {progress?.state==='planned' && progress.can_control && <WorkspaceReadiness plan={plan}/>}
      {notice&&!error&&<p role="status">{notice}</p>}
      {error&&<p role="alert">{error}</p>}
      {retrySeconds>0 && <p role="status">进度暂未更新。{retrySeconds} 秒后自动查询，不会重发实验指令。</p>}
      <div className="actions">
        {progress?.can_control && !confirm && !error && <>
          {progress.state==='planned' && button('start')}
          {progress.state==='running' && button('pause')}
          {progress.state==='paused' && button('resume')}
          {['running','paused'].includes(progress.state) && button('cancel')}
        </>}
        {progress?.can_delegate_stop && !confirm && !error && ['running','paused'].includes(progress.state) &&
          <DelegatedStop key={progress.revision} label="代停实验" disabled={busy} submit={reason=>setConfirm({
            action:'cancel',sha256:plan.sha256,revision:progress.revision,administrator_reason:reason,
          })}/>}
        {confirm?<div>
          <p>{confirm.action==='start'?'将按清单派发 '+plan.eligible+' 项试验，可能产生模型和环境费用。':
            '将取消未派发项，并请求停止运行中的试验。已产生的用量仍会计费。'}</p>
          {confirm.administrator_reason && <p>代停原因 · <bdi>{confirm.administrator_reason}</bdi></p>}
          <button type="button" onClick={()=>void load(confirm)}>确认{confirm.administrator_reason?'代停实验':actions[confirm.action]}</button>
          <button type="button" onClick={()=>setConfirm(undefined)}>返回</button>
        </div>:<button type="button" disabled={busy} onClick={()=>void load()}>刷新进度</button>}
      </div>
      {active&&<p>暂停仅阻止新试验准入。已受理的运行继续执行，停止和核对期间仍占用名额。</p>}
    </section>
    {progress?.can_review && <TrialReviews ref={review} plan={plan} progress={progress} denied={denied} refresh={()=>void load()}
      gradeReasons={gradeReasons} errorMessage={errorMessage}/>}
    <ReportPanel key={id} plan={plan} progress={progress} openReview={target=>review.current?.(target)}
      projectId={projectId} denied={denied} errorMessage={errorMessage} states={states} reasons={reasons} gradeReasons={gradeReasons}/>
    <UsagePanel plan={plan} projectId={projectId} denied={denied} errorMessage={errorMessage}/>
    <Matrix plan={plan} progress={progress} denied={denied}/>
  </>;
}

const gradeLabels={pending:'等待评分',running:'评分中',passed:'评分通过',failed:'评分未通过',verifier_error:'评分异常'};
function TrialExecution({item,task,archive,candidate}:{item:TrialStatus;task:ExperimentManifest['tasks'][number];
  candidate:PendingCandidate;
  archive:{id:string;projectId:string;denied:()=>void}}) {
  const {run_id,attempt_id,retry,state,issue,verification:v}=item;
  return <td tabIndex={-1}>{states[state]}
    <PendingLink run={run_id} state={state} attempt={attempt_id} candidate={candidate} label="查看试验待办"/>
    {item.review_count && <div>已人审 {item.review_count} 次</div>}
    {v?<details>
      <summary>{gradeLabels[v.state]}{v.verdicts && ' · '+v.verdicts.filter(x=>x==='passed').length+'/'+v.verdicts.length+' 个用例'}{v.checks && ' · '+v.checks.filter(Boolean).length+'/'+v.checks.length+' 项'}</summary>
      {v.reason && v.reason!=='matched' && <p>{gradeReasons.get(v.reason)??v.reason}</p>}
      {task.verifier==='judge' && <p>模型评审 · {task.judge?.model}</p>}
      {task.verifier==='browser' && v.checks && <p>浏览器目标检查 · 按规则顺序</p>}
      <GradeChecks grade={v}/>
      <p>评分 ID · {v.id}</p>
      <p>程序版本 · {task.verifier} · {task.version_id}</p>
      <p>程序 SHA-256 · {task.version_sha256}</p>
      <p>规则 SHA-256 · {task.verifier_sha256}</p>
      <VerificationFile key={v.id} {...archive} ordinal={item.ordinal} grade={v}/>
    </details>:state==='succeeded' && <div>暂无评分记录</div>}
    {item.judge && <details>
      <summary>附加模型评审 · {item.judge.state==='passed'?'通过':gradeLabels[item.judge.state]} · {task.judge?.model}</summary>
      {item.judge.reason && item.judge.reason!=='matched' && <p>{gradeReasons.get(item.judge.reason)??item.judge.reason}</p>}
      <GradeChecks grade={item.judge} judge/>
      <p>评审 ID · {item.judge.id}</p>
      <p>程序 SHA-256 · {task.judge?.version_sha256}</p>
      <p>规则 SHA-256 · {task.judge?.verifier_sha256}</p>
      <VerificationFile key={item.judge.id} {...archive} ordinal={item.ordinal} grade={item.judge}/>
    </details>}
    {v?.state==='failed' && item.judge?.state==='passed' && <p>模型评审通过，客观评分仍为未通过。</p>}
    {state!=='incompatible' && issue && <div>{reasons.get(issue)??issue}</div>}
    {run_id && <details>
      <summary>{retry?'第 2 次尝试 · 查看首次结果':'运行标识'}</summary>
      <p>Run {run_id}</p>
      {retry?<><p>首次 · {retry.reason==='not_dispatched'?'已确认未下发':'到期前未获启动授权'} · 环境占用 {retry.first_environment_ms} 毫秒</p>
        <p>首次 Attempt {retry.first_attempt_id}</p><p>重试 Attempt {retry.attempt_id}</p></>
        :attempt_id && <p>Attempt {attempt_id}</p>}
    </details>}
  </td>;
}

function Matrix({plan,progress,denied}:{plan:ExperimentManifest} & (
  {progress:ExperimentProgress|undefined;denied:()=>void}|{progress?:never;denied?:never})) {
  const [filter,setFilter]=useState<'all'|'incompatible'|'approval'|'waiting'|'reconciling'|'selected'|'retry'|keyof typeof scoreFilters|'missingScore'|FaultPoint|`issue-${TrialIssue}`>('all');
  const [selected,setSelected]=useState<ReadonlySet<number>>(()=>new Set());
  const [page,setPage]=useState(0);
  const [task,setTask]=useState(0);
  const [candidate,setCandidate]=useState(0);
  const [repetition,setRepetition]=useState(0);
  const {draft,candidates,tasks,trials,eligible,budget,dataset}=plan;
  const filterControl=useRef<HTMLSelectElement>(null);
  const excluded=draft.purpose==='baseline' ? candidates.flatMap(({pin,issues},index)=>{
    if(!pin || !issues.includes('release')) return [];
    const number=index+1;
    const count=trials.filter(t=>t.candidate===number && t.issues.includes('release')).length;
    return [{pin,number,count}];
  }) : [];
  const pluginTrials=trials.filter(t=>!t.issues.length && isPluginHarness(candidates[t.candidate-1]?.pin?.harness));
  const gaps=experimentBudgetGaps(plan);
  const otherBlockers=plan.blockers.filter(b=>!gaps.some(g=>g.blocker===b));
  const taskName=(n:number)=>tasks[n-1]!.id??'保密任务 '+n;
  const candidateName=(n:number)=>{
    const c=candidates[n-1]!;
    return c.pin?conditionName(c.pin):c.deployment_id;
  };
  // Use the immutable candidate position. Names can repeat across deployments.
  const reconciling=new Map<number,Set<number>>();
  for(const item of progress?.items??[]) {
    if(item.state!=='reconciling') continue;
    const position=trials[item.ordinal-1]!.candidate;
    if(!reconciling.has(position)) reconciling.set(position,new Set());
    reconciling.get(position)!.add(item.ordinal);
  }
  function showCandidate(position:number,reason:'reconciling'|'issue-release') {
    // Snapshot the selected ordinals, never their status or response. A later
    // poll can finish this trial and start reconciling a different one.
    if(reason==='reconciling') {
      setSelected(reconciling.get(position)!);
      setFilter('selected');
    } else setFilter(reason);
    setCandidate(position);setTask(0);setRepetition(0);setPage(0);
    filterControl.current?.focus();
  }
  const marks=sampleIndex(draft.injections);
  const approval=(t:ExperimentManifest['trials'][number])=>{
    const task=tasks[t.task-1]!;
    const reason=approvalRequirement(candidates[t.candidate-1]!.pin,draft.require_approval||task.require_approval,task.verifier);
    if(reason==='output') return '写入产物需审批';
    if(reason==='deployment') return '部署要求审批能力';
    if(reason==='requested') return '任务要求审批能力';
  };
  const subset=trials.filter(t=>(!task||task===t.task) && (!candidate||candidate===t.candidate)
    && (!repetition||repetition===t.repetition));
  const issues=[...new Set(trials.flatMap(t=>t.issues))];
  const rows=subset.filter(t=>filter==='all'||(filter in faultLabels?marks.get(t.ordinal)===filter:
    filter.startsWith('issue-')?t.issues.some(issue=>filter==='issue-'+issue):
    filter==='incompatible'?t.issues.length>0:
    filter==='selected'?selected.has(t.ordinal):
    filter==='reconciling'?progress?.items[t.ordinal-1]?.state==='reconciling':
    filter==='missingScore'?progress && missingScore(progress.items[t.ordinal-1]!):
    filter in scoreFilters?progress && hasScore(progress.items[t.ordinal-1]!,scoreFilters[filter as keyof typeof scoreFilters]):
    filter==='retry'?progress?.items[t.ordinal-1]?.retry:filter==='waiting'?progress && waiting(progress.items[t.ordinal-1]!):approval(t)));
  const ranges=Array.from({length:Math.ceil(rows.length/perPage)},(_,i)=>i);
  const current=Math.max(0,Math.min(page,ranges.length-1));
  return <section className="experiment-matrix">
    <h4>{dataset.name} · v{dataset.version} · {purposes[draft.purpose]}</h4>
    <p>{tasks.length} 项任务 × {candidates.length} 个候选 × {draft.repetitions} 次重复，共 {trials.length} 项试验</p>
    <p>可执行 {eligible} · 不兼容 {trials.length-eligible} · 要求审批 {trials.filter(approval).length}</p>
    {reconciling.size>0 && <section aria-label="正在核对的试验">
      <p>平台正在向执行端核对以下试验的状态。核对期间仍占用并发名额，请勿重复下发。</p>
      <ul>{[...reconciling].map(([position,ordinals])=><li key={position}>
        <bdi>{candidateName(position)}</bdi>{' '}
        <button type="button" onClick={()=>showCandidate(position,'reconciling')}>查看候选 {position} 的 {ordinals.size} 项核对记录</button>
      </li>)}</ul>
    </section>}
    {pluginTrials.length>0 && <p>其中 {pluginTrials.length} 项插件试验各需一个独立实例，派发时检查是否就绪。不会占用当前对话。</p>}
    {!denied && <WorkspaceReadiness plan={plan}/>}
    {pluginTrials.some(t=>progress?.items[t.ordinal-1]?.issue==='ISOLATED_WORKSPACE_UNAVAILABLE') &&
      <p role="status">插件正在等待独立实例。请联系平台管理员为相应部署补充实例并确认连接器在线。</p>}
    <p>实验 ID · {draft.experiment_id}</p>
    {draft.rerun_of&&<p>重跑来源 · {draft.rerun_of.experiment_id}<br/>原清单 SHA-256 · {draft.rerun_of.sha256}</p>}
    <p>清单 SHA-256 · {plan.sha256}</p>
    <p>空初始记忆 · 最大并发 {draft.concurrency} / 平台上限 {budget.concurrent_limit} · 实验最多 {draft.max_runs} 次运行</p>
    <p>{draft.retry_undispatched?'远程 Runner 确认未下发时最多重试一次，沿用同一运行和预算。':'未启用自动重试。'}
      {progress && draft.retry_undispatched && ' 已重试 '+progress.items.filter(t=>t.retry).length+' 项。'}</p>
    <p>预检时剩余次数 · 项目 {budget.project_remaining} · 组织 {budget.organization_remaining}</p>
    {budget.spend?<p>预计预留 {budget.spend.planned_hold} {budget.spend.currency} · 可用 {budget.spend.remaining}
      {' · 实验金额上限 '+(draft.max_spend??'沿用项目预算')}。预留金额不代表最终账单。</p>:<p>项目未设置金额预留。实际费用未知。</p>}
    {budget.spend?.per_verification_hold && <p>预计预留含 {budget.spend.verification_count} 次独立评分，每次 {budget.spend.per_verification_hold} {budget.spend.currency}。客观评分和模型评审分别占用额度。</p>}
    {draft.estimate && <p>按每次运行输入 {draft.estimate.input_tokens}、输出 {draft.estimate.output_tokens} 个 token 和环境 {draft.estimate.seconds} 秒估算。评分与重试费用另计。</p>}
    {plan.blockers.length>0 && <div role="alert">
      <p>请调整以下条件后重新预检。</p>
      <ul>
        {gaps.map(g=><li key={g.scope}>{limitNames[g.scope]}还差 {g.shortBy}{g.blocker==='quota'||g.blocker==='max_runs'?' 次':g.blocker==='concurrency'?' 个名额':''}</li>)}
        {otherBlockers.map(b=><li key={b}>{blockers[b]}</li>)}
      </ul>
    </div>}
    {excluded.length>0 && <section aria-label="发布阶段受限的候选">
      <p>正式基线只接受目录稳定版。以下候选的试验保留在计划中，不会派发。
        {draft.rerun_of || denied ? '要更换候选，请新建实验并重新预检。' : '请在上方改选稳定版部署，再点「预检实验」。'}</p>
      <ul>{excluded.map(({number,pin,count})=><li key={number}>
        <bdi>{pin.name}</bdi> · <VersionSummary item={pin}/>{' '}
        <button type="button" onClick={()=>showCandidate(number,'issue-release')}>查看候选 {number} 的 {count} 项试验</button>
      </li>)}</ul>
    </section>}
    <CandidateConditions pins={candidates.map(c=>c.pin)}/>
    {candidates.map(({session_id,pin,estimate,issues,deployment_id},i)=>{
      const count=trials.filter(t=>t.candidate===i+1&&!t.issues.length).length;
      return <details key={session_id}>
        <summary>候选 {i+1} · {pin?conditionName(pin)+' · '+pin.model:deployment_id} · 可执行 {count}</summary>
        {issues.length>0 && <p>{issues.map(v=>labels[v]).join('，')}</p>}
        {pin && <>
          <CandidateVersion item={pin}/>
          <p>每项 {pin.limits.vcpus} vCPU · 内存 {pin.limits.memory_mib} MiB · 磁盘 {pin.limits.disk_mib} MiB · 超时 {pin.limits.wall_time_seconds} 秒</p>
          <p>记忆{pin.memory_policy==='workspace'?'限独立工作区':'关闭'} · {pin.approval_enabled?'启用审批':'未启用审批'}</p>
          <p>候选费用估算 · 模型 {estimate?.model??'未知'} · 环境 {estimate?.environment??'未知'} {estimate?.currency}</p>
          <details><summary>核对模型、环境、工具与版本</summary><pre>{JSON.stringify(pin,null,2)}</pre></details>
        </>}
      </details>;
    })}
    {tasks.some(t=>t.judge) && <div>
      <p>评审模型 · {[...new Set(tasks.map(t=>t.judge?.model).filter(Boolean))].join('、')}</p>
      <p>评审服务会收到成功条件、评审标准和候选回复。请确认项目已配置对应的评审模型。启用金额策略时，每次模型评审单独预留评分额度。</p>
    </div>}
    <details><summary>任务输入与评分版本</summary><pre>{JSON.stringify(tasks,null,2)}</pre></details>
    <div className="matrix-filters">
    <label>计划明细<select ref={filterControl} value={filter} onChange={e=>{setPage(0);setFilter(e.currentTarget.value as typeof filter);}}>
      <option value="all">全部试验</option><option value="incompatible">仅不兼容</option><option value="approval">要求审批</option>
      {issues.length>0&&<optgroup label="不兼容原因">{issues.map(issue=>
        <option key={issue} value={'issue-'+issue}>{labels[issue]} · {subset.filter(t=>t.issues.includes(issue)).length} 项</option>
      )}</optgroup>}
      {[...new Set(marks.values())].map(point=><option key={point} value={point}>{faultLabels[point]}</option>)}
      {progress && draft.retry_undispatched && <option value="retry">仅已重试</option>}
      {progress && <><option value="pendingScore">仅等待评分</option><option value="runningScore">仅评分中</option>
        <option value="failedScore">仅评分未通过</option><option value="scoreError">仅评分异常</option>
        <option value="missingScore">运行成功但缺少评分</option></>}
      {progress && <option value="waiting">仅等待派发</option>}
      {progress && <option value="reconciling">仅核对中</option>}
      {filter==='selected' && <option value="selected">选中的核对记录</option>}
    </select></label>
    <label>任务<select aria-label="筛选任务" value={task} onChange={e=>{setTask(Number(e.currentTarget.value));setPage(0);}}>
      <option value="0">全部任务</option>
      {tasks.map(t=><option key={t.position} value={t.position}>{t.position} · {taskName(t.position)}</option>)}
    </select></label>
    <label>候选<select aria-label="筛选候选" value={candidate} onChange={e=>{
      if(filter==='selected') setFilter('reconciling');
      setCandidate(Number(e.currentTarget.value));setPage(0);
    }}>
      <option value="0">全部候选</option>
      {candidates.map((c,i)=><option key={c.session_id} value={i+1}>{i+1} · {candidateName(i+1)}</option>)}
    </select></label>
    <label>重复序号<select aria-label="筛选重复序号" value={repetition} onChange={e=>{setRepetition(Number(e.currentTarget.value));setPage(0);}}>
      <option value="0">全部重复</option>
      {Array.from({length:draft.repetitions},(_,i)=><option key={i} value={i+1}>第 {i+1} 次</option>)}
    </select></label>
    </div>
    <div className="matrix-match">
      <span role="status">匹配 {rows.length} / {trials.length} 项试验
        {filter==='selected' && <> · 其中 {rows.filter(t=>reconciling.get(t.candidate)?.has(t.ordinal)).length} 项仍在核对。核对结束后，下方会保留执行结果和评分。</>}
      </span>
      <button type="button" disabled={filter==='all'&&!task&&!candidate&&!repetition}
        onClick={()=>{setFilter('all');setTask(0);setCandidate(0);setRepetition(0);setPage(0);}}>清除明细筛选</button>
    </div>
    {!rows.length?<p>没有匹配项。</p>:<>
      {ranges.length>1 && <label>页码<select value={current} onChange={e=>setPage(Number(e.currentTarget.value))}>
        {ranges.map(i=><option key={i} value={i}>{i+1} / {ranges.length}</option>)}
      </select></label>}
      <table aria-label="计划试验明细"><thead><tr><th>序号</th><th>任务</th><th>候选</th><th>重复</th><th>预检</th>{progress&&<th>执行进度</th>}</tr></thead>
        <tbody>{rows.slice(current*perPage,(current+1)*perPage).map(t=><tr key={t.ordinal}>
          <td>{t.ordinal}{marks.has(t.ordinal)&&<div>{faultLabels[marks.get(t.ordinal)!]}</div>}</td><td>{taskName(t.task)}</td>
          <td>{t.candidate} · {candidateName(t.candidate)}</td><td>{t.repetition}</td><td>{t.issues.length?t.issues.map(v=>labels[v]).join('，'):'可执行'}
          {approval(t)&&' · '+approval(t)}</td>
          {progress&&<TrialExecution task={tasks[t.task-1]!} item={progress.items[t.ordinal-1]!}
            candidate={{position:t.candidate,name:candidateName(t.candidate),
              trial:{ordinal:t.ordinal,repetition:t.repetition,retried:!!progress.items[t.ordinal-1]!.retry}}}
            archive={{id:draft.experiment_id,projectId:dataset.project_id,denied}}/>}
        </tr>)}</tbody>
      </table>
    </>}
  </section>;
}

function useExperiment({projectId,denied,errorMessage,canSubmit=true}:Props & {canSubmit?:boolean},directoryKey?:string) {
  const [busy,setBusy]=useState(false);
  const [issue,setIssue]=useState('');
  const [saved,setSaved]=useState<ExperimentManifest>();
  const [page,setPage]=useState<ExperimentPage>();
  const interrupted=useRef<Extract<ExperimentAction,{action:'list'|'read'}>|undefined>(undefined);
  const [pendingSave,setPendingSave]=useState<SaveLookup>();
  const reconnect=useEffectEvent(()=>{
    if(busy) return;
    if(pendingSave) void act(pendingSave);
    else if(interrupted.current) void act(interrupted.current);
  });
  useEffect(()=>{
    window.addEventListener('online',reconnect);
    return ()=>window.removeEventListener('online',reconnect);
  },[]);
  const [preview,setPreview]=useState<ExperimentManifest>();
  const generation=useRef(0);
  useLayoutEffect(()=>{
    generation.current++;
    // A fixed rerun uses its saved pins, independent of the draft selection.
    setPreview(p=>p?.draft.rerun_of?p:undefined);
  },[directoryKey]);
  async function act(action:ExperimentAction) {
    if(busy||projectId!==action.projectId||(pendingSave&&action!==pendingSave)) return;
    const lookup:SaveLookup|undefined=action.action==='confirm'&&preview?.sha256===action.sha256?
      {action:'read',projectId,id:preview.draft.experiment_id,sha256:action.sha256}:pendingSave;
    if(action.action==='confirm'&&!lookup) return;
    const request=generation.current;
    interrupted.current=undefined;
    const offline=()=>{
      if(action.action==='read'||action.action==='list') {
        interrupted.current=action;
        setIssue('实验记录读取中断，联网后会重新读取。也可以再次点击原记录或列表按钮。');
      } else setIssue('未收到回执，保持原内容重试可找回本次提交。');
    };
    setBusy(true);setIssue('');
    if(!lookup) {
      setPreview(undefined);
      if(action.action!=='rerunPreview') setSaved(undefined);
    }
    try {
      const {result,checked}=lookup
        ?await experimentSave(window.harniqo.experiment,lookup,action.action==='confirm'?'confirm':'read')
        :{result:await window.harniqo.experiment(action),checked:false};
      if(!result.ok) {
        if(result.error==='access_denied'||result.error==='sign_in_required') {denied();return;}
        if(checked && lookup) {
          if(result.error==='history_not_found') {
            setPendingSave(undefined);
            setIssue('暂未查到实验 '+lookup.id+'。请在项目实验中核对，或再次确认原预检清单。');
          } else {
            setPendingSave(lookup);
            if(result.error==='experiment_changed') setIssue('保存结果与预检清单不一致，已停止打开。');
          }
          return;
        }
        if(result.error==='business_unavailable' && (action.action==='read'||action.action==='list')) {
          offline();
        } else if(result.error==='experiment_changed' && action.action==='read') {
          setIssue('实验清单与列表不一致，已停止打开。请刷新项目实验列表。');
        } else if(result.error==='experiment_changed') {
          setPreview(undefined);setIssue('候选、版本或预算已改变，请重新预检。');
        } else if(action.action==='rerunPreview'&&result.error==='history_not_found') {
          setIssue('仅原作者可重跑。请检查原部署和任务集是否仍可读取。');
        } else if(action.action==='preview'&&action.draft.injections&&result.error==='invalid_workbench_input') {
          setIssue('故障样本必须对应可执行的试验。请核对序号、候选能力和重试设置。');
        } else setIssue(result.error==='invalid_workbench_input'?'请检查候选、任务数量、预算和预估参数。':errorMessage(result.error));
      } else if('page' in result) setPage(result.page);
      else if(action.action==='preview'&&request!==generation.current) setIssue('候选已变化，请重新预检。');
      else if('manifest' in result) setPreview(result.manifest);
      else if('experiment' in result) {setPendingSave(undefined);setPreview(undefined);setSaved(result.experiment.manifest);}
    } catch {if(lookup) setPendingSave(lookup); else offline();}
    finally {setBusy(false);}
  }
  const feedback=<>
    {issue&&<p role="alert">{issue}</p>}
    {busy&&<p role="status">正在核对实验…</p>}
    {pendingSave&&!busy&&<div>
      <p role="status">保存待核对 · {pendingSave.id}。联网后只读取该实验，不会自动重发或启动。</p>
      <button type="button" onClick={()=>void act(pendingSave)}>核对保存结果</button>
      <button type="button" onClick={()=>{setPendingSave(undefined);setPreview(undefined);setIssue('已停止核对。如已保存，可从项目实验中查看。');}}>停止核对</button>
    </div>}
    {saved&&<><p role="status">已保存实验清单 · {saved.draft.experiment_id}</p>
      {canSubmit&&<section className="experiment-rerun">
        <button type="button" disabled={busy||!!pendingSave} onClick={()=>void act({action:'rerunPreview',projectId,
          id:saved.draft.experiment_id,sha256:saved.sha256})}>预检固定版本重跑</button>
        {preview?.draft.rerun_of&&<>
          <h4>重跑预检 · 新实验</h4>
          {preview.blockers.includes('source_candidates')?<RerunChanges source={saved} preview={preview}/>:
            <p>按原任务、部署版本、评分规则与运行条件预检，重新检查剩余额度。模型回复可能不同。</p>}
          <Matrix key={preview.sha256} plan={preview}/>
          {!preview.blockers.length&&<p>确认后单独保存新实验，保留原结果。启动仍需另行确认。</p>}
          <button type="button" disabled={busy||!!pendingSave||preview.blockers.length>0} onClick={()=>void act({
            action:'confirm',projectId,sha256:preview.sha256})}>确认保存重跑实验</button>
          <button type="button" disabled={busy||!!pendingSave} onClick={()=>setPreview(undefined)}>取消重跑预检</button>
        </>}
      </section>}
      <SavedExperiment key={saved.sha256} plan={saved} projectId={projectId} denied={denied} errorMessage={errorMessage}/></>}
  </>;
  return {act,busy:busy||!!pendingSave,preview,page,feedback,reset:()=>{setIssue('');setPreview(undefined);setSaved(undefined);}};
}

export function ExperimentHistory(props:Props & {canSubmit:boolean}) {
  const {act,busy,page,feedback}=useExperiment(props);
  const {projectId}=props;
  const list=(cursor:string|null)=>void act({action:'list',projectId,cursor});
  return <div className="comparison-history">
    <button type="button" disabled={busy} onClick={()=>list(null)}>查看项目实验</button>
    {page && !page.items.length && <p>暂无已保存实验。</p>}
    {page?.items.map(p=><button type="button" key={p.id} disabled={busy} onClick={()=>void act({action:'read',projectId,id:p.id,sha256:p.sha256})}>
      {new Date(p.created_at).toLocaleString()} · {purposes[p.purpose]} · 可执行 {p.eligible}/{p.planned} · {p.id}</button>)}
    {page?.next_cursor && <button type="button" disabled={busy} onClick={()=>list(page.next_cursor)}>更早实验</button>}
    {feedback}
  </div>;
}

export function ExperimentEditor(props:Props & {version:DatasetVersion;targets:HarnessDeployment[]}) {
  const {version,targets,projectId}=props;
  const [selected,select]=useState<Pick<HarnessDeployment,'id'|'sessionId'>[]>([]);
  const [query,search]=useState('');
  const [repetitions,repeat]=useState(3);
  const [sampleText,editSamples]=useState<SampleText>({});
  const [sampleLayout,setSampleLayout]=useState<string>();
  const [purpose,choose]=useState<ExperimentDraft['purpose']>('exploratory');
  const [approval,requireAll]=useState(false);
  const [retry,setRetry]=useState(false);
  const [concurrency,limit]=useState(1);
  const [runs,setRuns]=useState('');
  const [amount,setAmount]=useState('');
  const [tokensIn,setIn]=useState('');
  const [tokensOut,setOut]=useState('');
  const [seconds,setTime]=useState('');
  const options=targets.filter(t=>t.projectId===projectId&&t.canSubmit!==false&&t.handoffMode!=='reserved');
  const labelCounts=new Map<string,number>();
  const labelKey=(t:HarnessDeployment)=>t.harness+':'+t.name;
  for(const t of options) labelCounts.set(labelKey(t),(labelCounts.get(labelKey(t))??0)+1);
  const chosen=selected.map(p=>options.find(t=>t.id===p.id&&t.sessionId===p.sessionId));
  const missing=chosen.filter(t=>!t).length;
  const term=query.trim().toLowerCase();
  const visible=term?options.filter(t=>[t.name,t.harness,harnessLabel(t.harness),t.id]
    .some(value=>value.toLowerCase().includes(term))):options;
  const additions=visible.filter(t=>!chosen.includes(t));
  const remaining=maxCandidates-selected.length;
  const hidden=selected.length-missing-(visible.length-additions.length);
  const sessions=selected.map(p=>p.sessionId);
  const directoryKey=JSON.stringify(chosen.map(t=>t&&[t.id,t.sessionId,t.harness,t.name,t.canSubmit,t.handoffMode,t.canUpload]));
  const {act,busy,preview,feedback,reset}=useExperiment(props,directoryKey);
  const layout=JSON.stringify([selected,repetitions]);
  const reviewSamples=purpose==='reliability'&&sampleLayout!==undefined&&sampleLayout!==layout;
  const count=version.task_count*sessions.length*repetitions;
  const samples=purpose==='reliability'?parseSamples(sampleText,count,retry):undefined;
  const maxRuns=runs?Number(runs):count;
  const assumptions=[tokensIn,tokensOut,seconds];
  const estimate=assumptions.some(Boolean)?{input_tokens:Number(tokensIn),output_tokens:Number(tokensOut),seconds:Number(seconds)}:null;
  const valid=remaining>=0&&!samples?.error&&Number.isInteger(count)&&count>0&&count<=4096&&Number.isInteger(repetitions)&&repetitions<=100
    && Number.isInteger(concurrency)&&concurrency>0&&concurrency<=4096&&Number.isInteger(maxRuns)&&maxRuns>0&&maxRuns<=4096
    && (!amount||(/^[0-9]{1,24}(\.[0-9]{1,12})?$/.test(amount)&&Number(amount)>0))
    && (!estimate||(assumptions.every(s=>/^\d+$/.test(s))&&estimate.seconds>0&&estimate.seconds<=31536000
      &&estimate.input_tokens<=100000000&&estimate.output_tokens<=100000000));
  const current=!missing&&preview&&!preview.draft.rerun_of&&preview.draft.session_ids.join()===sessions.join()?preview:undefined;
  return <section className="experiment-editor">
    <h4>新建实验</h4>
    <fieldset disabled={busy} onChange={reset}>
      <legend>选择 1 至 {maxCandidates} 个个人部署</legend>
      {!options.length&&<p>请先在该项目配置可提交任务的部署。</p>}
      {(options.length>1||query)&&<div className="experiment-picker">
        <label>筛选部署<input type="search" placeholder="名称、Harness 或部署 ID" value={query}
          onChange={event=>{event.stopPropagation();search(event.currentTarget.value);}}/></label>
        <span role="status">已选 {selected.length} / {maxCandidates}{hidden>0&&` · 筛选外还有 ${hidden} 个已选部署`}</span>
        <button type="button" disabled={!!missing||!additions.length||additions.length>remaining}
          onClick={()=>{select([...selected,...additions.map(({id,sessionId})=>({id,sessionId}))]);reset();}}>
          添加匹配部署（{additions.length}）</button>
        <button type="button" disabled={!selected.length} onClick={()=>{select([]);reset();}}>清空选择</button>
      </div>}
      {!!term&&!visible.length&&<p>没有匹配的可用部署。</p>}
      {!missing&&additions.length>remaining&&<p>{remaining
        ?`还能添加 ${remaining} 个部署。请缩小筛选范围或逐个勾选。`
        :'已达到候选上限，请先取消部分选择。'}</p>}
      {!!missing&&<div role="alert">
        {missing} 个候选暂不可用或已更换会话。计划仍保留原顺序，请等待恢复或移除后重新预检。
        <button type="button" onClick={()=>{select(selected.filter((_,i)=>chosen[i]));reset();}}>移除失效候选</button>
      </div>}
      <div className="experiment-targets">
        {visible.map(t=><label key={t.id}>
          <input type="checkbox" value={t.id} checked={chosen.includes(t)} disabled={!!missing||(remaining<=0&&!chosen.includes(t))}
            onChange={e=>select(e.currentTarget.checked?[...selected,{id:t.id,sessionId:t.sessionId}]:selected.filter(p=>p.id!==t.id))}/>
          {chosen.includes(t)&&<>候选 {chosen.indexOf(t)+1} · </>}{t.name} · {harnessLabel(t.harness)}
          {labelCounts.get(labelKey(t))!>1&&<code>{t.id}</code>}
        </label>)}
      </div>
      <label>实验用途<select value={purpose} onChange={e=>choose(e.currentTarget.value as typeof purpose)}>
        <option value="exploratory">探索实验</option><option value="baseline">正式基线（仅稳定集成）</option>
        <option value="reliability">可靠性实验（单独统计）</option>
      </select></label>
      {purpose==='reliability'&&<SampleEditor value={sampleText} edit={value=>{
        editSamples(value);
        setSampleLayout(original=>Object.values(value).some(s=>s.trim())?original??layout:undefined);
      }} error={samples?.error} count={count} width={sessions.length*repetitions} repetitions={repetitions}/>}
      {reviewSamples&&<div role="alert">
        候选顺序或重复次数已变化，故障样本序号可能指向其他试验。请核对任务、候选和重复序号。
        <button type="button" disabled={!!missing||!valid}
          onClick={()=>setSampleLayout(layout)}>确认新的样本对应关系</button>
      </div>}
      <label><input type="checkbox" checked={approval} onChange={e=>requireAll(e.currentTarget.checked)}/> 所有任务都要求支持人工审批</label>
      <p>默认保留任务自身的审批要求，工具调用不会自动批准。</p>
      <label><input type="checkbox" checked={retry} onChange={e=>setRetry(e.currentTarget.checked)}/> 确认未下发时自动重试一次</label>
      <p>仅适用于远程 Runner。执行情况不明时不会重发。两次环境占用分别计量。</p>
      <div className="comparison-grid">
        <label>重复次数<input type="number" min="1" max="100" value={repetitions||''} onChange={e=>repeat(Number(e.currentTarget.value))}/></label>
        <label>最大并发<input type="number" min="1" max="4096" value={concurrency||''} onChange={e=>limit(Number(e.currentTarget.value))}/></label>
        <label>运行次数上限<input type="number" min="1" max="4096" value={runs} placeholder={String(count)} onChange={e=>setRuns(e.currentTarget.value)}/></label>
        <label>金额上限（项目币种）<input inputMode="decimal" value={amount} placeholder="沿用项目预算" onChange={e=>setAmount(e.currentTarget.value)}/></label>
      </div>
      <details><summary>估算每个候选的费用（可选）</summary>
        <p>填写每次运行的估计用量。缺少价格的部分显示未知。</p>
        <div className="comparison-grid">
          <label>输入 token<input type="number" min="0" value={tokensIn} onChange={e=>setIn(e.currentTarget.value)}/></label>
          <label>输出 token<input type="number" min="0" value={tokensOut} onChange={e=>setOut(e.currentTarget.value)}/></label>
          <label>环境秒数<input type="number" min="1" value={seconds} onChange={e=>setTime(e.currentTarget.value)}/></label>
        </div>
      </details>
    </fieldset>
    <p>{version.task_count} 项任务 × {sessions.length} 个候选 × {repetitions} 次重复 · 计划 {count} 项</p>
    {count>4096&&<p role="alert">每份清单最多 4096 项，请减少候选或重复次数。</p>}
    {!valid&&!samples?.error&&sessions.length>0&&count<=4096&&<p role="alert">请检查次数、金额或填写完整的估算参数。</p>}
    <button type="button" disabled={!valid||busy||!!missing||reviewSamples} onClick={()=>void act({action:'preview',projectId,draft:{
      dataset_id:version.id,session_ids:sessions,repetitions,concurrency,purpose,require_approval:approval,
      ...(samples?.injections&&{injections:samples.injections}),...(retry?{retry_undispatched:true}:{}),max_runs:maxRuns,max_spend:amount||null,estimate}})}>预检实验</button>
    {current&&<>
      <Matrix plan={current} key={current.sha256}/>
      <p>确认后固定全部试验和版本。此步骤不启动运行。</p>
      <button type="button" disabled={busy||!!current.blockers.length} onClick={()=>void act({action:'confirm',projectId,
        sha256:current.sha256})}>确认保存实验</button>
    </>}
    {feedback}
  </section>;
}
