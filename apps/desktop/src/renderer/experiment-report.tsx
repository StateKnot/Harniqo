import { isPluginHarness } from '@harniqo/client/harness-id';
import { useRunWithdrawal } from './use-run-page';
import {useReportRemoved} from './report-removal';
import { ResultRates, CandidateConditions, conditionName, labels, grades, primaryGrade, delivery } from './result-tables';
import {useEffect,useLayoutEffect,useRef,useState} from 'react';
import type {ExperimentManifest,ExperimentReport,ExperimentUsage,ReportTrial,TrialOutcome} from '@harniqo/client/runtime';
import type {TrialExecution} from '../shared/interface';
import {RunTimeline,RunActivity} from './run-activity';
import {ReliabilityResults,faultLabels,observationLabels} from './reliability';
import {HistoricalComparison} from './experiment-history-comparison';
import {ReplyChecks,replyError,ReportReplies} from './experiment-replies';
import {RunUsage} from './run-usage';
import {ArtifactList,type Baseline} from './artifact-list';
import {GradeChecks,VerificationFile,verdictLabels} from './verification-file';
import {reviewable,type OpenReview} from './trial-reviews';
import {BillHead,CandidateBilling,Summary,TrialBill} from './experiment-usage';

type Props={plan:ExperimentManifest;projectId:string;denied:(notice?:string)=>void;errorMessage:(code:string)=>string;
  progress:Progress|undefined;
  openReview:(ordinal:number,origin:HTMLButtonElement)=>void;
  states:Record<string,string>;reasons:Map<string,string>;gradeReasons:Map<string,string>};
const timers={wait_ms:'等待',startup_ms:'资源启动',execution_ms:'执行',human_ms:'人工等待',grading_ms:'独立评分'};
const times=Object.keys(timers) as (keyof typeof timers)[];
function ExportFile({report,opts,row}:{report:ExperimentReport;opts:Props;row?:ReportTrial}) {
  const [busy,setBusy]=useState(false);
  const [message,notify]=useState('');
  const [error,fail]=useState('');
  const trial=row&&report.progress.items[row.ordinal-1];
  if(row && (!trial?.run_id || !['succeeded','failed','cancelled'].includes(trial.state))) return null;
  const label=row?'脱敏轨迹':'清单与报告';
  const finished=['finished','cancelled'].includes(report.progress.state);
  const records=row?[]:report.progress.items.flatMap(t=>[t.verification,t.judge]).filter(v=>v!==undefined);
  const count=records.length;
  const pending=records.some(v=>v.state==='pending'||v.state==='running');
  async function save(audit=false,withEvidence=false) {
    setBusy(true);notify(withEvidence?'正在核对账单和 '+count+' 份评分原件…':'');fail('');
    const source={projectId:opts.projectId,id:report.progress.experiment_id,sha256:report.progress.sha256,asOf:report.usage.as_of};
    try {
      const result=await window.harniqo.experiment(row&&trial?.run_id
        ?{action:'exportTrace',...source,ordinal:row.ordinal,runId:trial.run_id}
        :{action:'exportExperiment',...source,...(audit&&{ledger:true}),...(withEvidence&&{withEvidence:true})});
      notify('');
      if(!result.ok) {
        if(result.error==='access_denied'||result.error==='sign_in_required') {
          opts.denied(result.error==='access_denied'?'已失去导出权限，文件未保存。':'登录已失效，文件未保存。请重新登录。');
          return;
        }
        fail(withEvidence&&['download_integrity_failed','invalid_workbench_response','history_not_found'].includes(result.error)?
          '未能核对全部评分原件，未保存。请刷新报告并核对各项评分证据。':
          withEvidence&&result.error==='file_limit_exceeded'?'报告或评分原件合计超过各自的 64 MiB 限制，请分别导出。':
          withEvidence&&result.error==='folder_save_failed'?'无法保存文件夹，请检查目录权限和可用空间。':
          result.error==='business_unavailable'?'未能连接平台核对导出权限，文件未保存。连接恢复后请重新导出。':
          result.error==='file_limit_exceeded'?'超出单文件 64 MiB 或单条轨迹 25 万个事件的限制，未保存。':
          result.error==='invalid_workbench_input'||result.error==='cursor_expired'?'报告或轨迹已变化，请刷新实验报告。':
          result.error==='history_not_found'?'实验或运行已不可读取，未保存。':opts.errorMessage(result.error));
      } else if('exported' in result) {
        if(!result.exported) notify('已取消保存。');
        else if(!withEvidence) notify((audit?'对账报告':label)+'已保存。');
        else if(result.folder&&result.archives===count)
          notify('已保存对账报告和 '+count+' 份评分原件。点「打开对账文件夹」，选择 '+result.folder+' 即可离线核对。');
        else throw Error();
      } else throw Error();
    } catch {notify('');fail('保存失败，请重试。');}
    finally {setBusy(false);}
  }
  return <div>
    <p>{row?'仅导出保留期内的事件顺序、状态、耗时与关联编号，省略指令、回复和工具参数。':
      '保存当前快照的全部试验和费用汇总，筛选不会缩小范围。文件含内部标识和摘要，省略名称、地址和原文。'}</p>
    <button type="button" disabled={busy} onClick={()=>void save()}>{busy?'正在导出…':'导出'+label}</button>
    {!row&&<>
      <button type="button" disabled={busy||!finished} onClick={()=>void save(true)}>导出对账报告</button>
      <p>对账报告仅在执行结束或取消后提供，另含全部执行及评分账单、用量、价目版本与结算标识，请妥善保存。</p>
      {finished&&count>0&&<>
        <button type="button" disabled={busy||pending} onClick={()=>void save(true,true)}>导出对账报告和评分原件</button>
        {pending?<p>仍有评分未完成，请稍后刷新报告再导出原件。</p>:
          <p>在所选位置新建一个文件夹，保存对账报告和 {count} 份评分原件，含主评分和已有的附加评审。原件含项目编号和评审模型名，请选择受控目录。</p>}
      </>}
    </>}
    {message&&<p role="status">{message}</p>}
    {error&&<p role="alert">{error}</p>}
  </div>;
}

function Execution({row,report,opts}:{row:ReportTrial;report:ExperimentReport;opts:Props}) {
  const {plan,projectId,states,errorMessage,denied}=opts;
  const [execution,setExecution]=useState<TrialExecution>();
  const run=execution?.run;
  const [usage,setUsage]=useState<ExperimentUsage>();
  const [baseline,pin]=useState<Baseline>();
  const [error,setError]=useState('');
  const status=report.progress.items[row.ordinal-1]!;
  const runId=status.run_id!;
  useRunWithdrawal(id => { if (id===runId) denied(); });
  const id=report.progress.experiment_id;
  useEffect(()=>{
    let active=true;
    async function read(){
      const [detail,bill]=await Promise.all([
        window.harniqo.experiment({action:'trialRun',projectId,id,ordinal:row.ordinal,runId,reportAsOf:report.usage.as_of}),
        window.harniqo.experiment({action:'usage',projectId,id,after:row.ordinal-1,reportAsOf:report.usage.as_of}),
      ]);
      if(!active) return;
      const errors=[];
      for(const result of [detail,bill]) if(!result.ok) {
        if(result.error==='access_denied'||result.error==='sign_in_required') {denied();return;}
        errors.push(result.error==='cursor_expired'?
          (result===detail?'执行尝试或终态与报告不一致，已隐藏运行详情。请刷新实验报告。':
            '执行或评分记录与当前报告不一致，已隐藏费用明细。请刷新实验报告。'):replyError(result.error,errorMessage));
      }
      setError([...new Set(errors)].join(' '));
      if(detail.ok && 'run' in detail) setExecution(detail);
      if(bill.ok && 'usage' in bill && bill.usage.items[0]?.run_id===runId) setUsage(bill.usage);
    }
    void read().catch(()=>{if(active) setError('读取执行记录失败，请重新展开。');});
    return ()=>{active=false;};
  },[id,projectId,row.ordinal,runId,report.usage.as_of]);
  return <>
    {error && <p role="alert">{error}</p>}
    {!error&&!run&&<p role="status">正在读取运行记录…</p>}
    {execution&&run&&<>
      <p>当前运行 · {states[run.state]} {run.recovery?.category} {run.message}</p>
      {execution.inputCheck==='restricted'?<p>{replyError('trial_input_restricted',errorMessage)}</p>:<details><summary>指令与回复</summary>
        <pre>{run.prompt??'未记录指令'}</pre>
        <ReplyChecks inputCheck={execution.inputCheck} checkedGrades={execution.checkedGrades}/>
        <pre>{(run.reply??run.preview)||'暂无文本回复'}</pre>
      </details>}
      <RunTimeline run={run} labels={states}/>
      <ExportFile report={report} row={row} opts={opts}/>
      <RunActivity run={run}/>
      <RunUsage runId={runId} terminal={['failed','succeeded','cancelled'].includes(run.state)}
        trial={{first:row.first_attempt_id,retry:status.retry?.attempt_id??null,model:plan.candidates[row.candidate-1]?.pin?.model}}/>
      <ArtifactList onAccessLost={denied} runId={runId} projectId={projectId} baseline={baseline} pin={pin} message={errorMessage}/>
    </>}
    {usage&&<><p>当前费用 · {new Date(usage.as_of).toLocaleString()}</p>
      <table><BillHead/>
        <tbody><TrialBill item={usage.items[0]!} currency={usage.currency} grades={usage.grading.items.filter(x=>x.ordinal===row.ordinal)}/></tbody></table>
    </>}
  </>;
}

function conflict(row:ReportTrial,report:ExperimentReport) {
  const judge=report.progress.items[row.ordinal-1]!.judge?.state;
  return (row.final==='passed'&&judge==='failed')||(row.final==='task_failed'&&judge==='passed');
}

function sameGrade(snapshot:Progress,live:Progress,ordinal:number) {
  if(snapshot.experiment_id!==live.experiment_id || snapshot.sha256!==live.sha256) return false;
  const a=snapshot.items[ordinal-1],b=live.items[ordinal-1];
  return !!a && !!b && a.ordinal===ordinal && b.ordinal===ordinal && a.run_id===b.run_id &&
    a.attempt_id===b.attempt_id && a.verification?.id===b.verification?.id && a.verification?.state===b.verification?.state &&
    a.judge?.id===b.judge?.id && a.judge?.state===b.judge?.state;
}

function Detail({row,report,opts}:{row:ReportTrial;report:ExperimentReport;opts:Props}) {
  const {plan,states,reasons,gradeReasons,projectId,denied}=opts;
  const task=plan.tasks[row.task-1]!;
  const candidate=plan.candidates[row.candidate-1]?.pin;
  const status=report.progress.items[row.ordinal-1]!;
  return <section className="report-detail" aria-label="试验记录">
    <h5>试验 {row.ordinal} · {task.id??'任务 '+row.task} · 候选 {row.candidate} · 第 {row.repetition} 次</h5>
    <p>试验 ID · {row.trial_id}</p>
    <p>采样时 · {states[status.state]} {status.issue&&(reasons.get(status.issue)??status.issue)} · {delivery[row.delivery]}</p>
    <p>{times.map(k=>timers[k]+' '+(row[k]===null?'未知':row[k]+' ms')).join(' · ')}</p>
    <p>审批 {row.decisions} 次 · 回答 {row.answers} 次 · 人审 {status.review_count??0} 次</p>
    {status.run_id&&<p>Run · {status.run_id}</p>}
    {row.first_attempt_id&&<p>首次 Attempt · {row.first_attempt_id}</p>}
    {status.retry&&<p>首次{status.retry.reason==='not_dispatched'?'已确认未下发':'未获启动授权'} · 重试 Attempt · {status.retry.attempt_id}</p>}
    {status.run_id&&candidate&&<details>
      <summary>执行来源与轨迹</summary>
      <p>计划部署 · {conditionName(candidate)} {candidate.harness_version}</p>
      <p>输入 SHA-256 · <code>{task.input_sha256}</code></p>
      <p>Harbor 通过引用传递任务，适配器将原始指令交给 Harness。ATIF 仅记录指令和最终输出，工具调用与审批请查看平台时间线。</p>
      {!row.first_attempt_id&&<p>采样时尚无执行尝试。</p>}
    </details>}
    {row.pruned&&<p>部分早期事件已过保留期。</p>}
    {row.artifact_id&&<p>评分产物 · {row.artifact_id}</p>}
    {conflict(row,report)&&<p>评分冲突，按主评分计为{row.final==='passed'?'通过':'未通过'}。附加评审意见单独保留。</p>}
    {opts.progress?.can_review && report.progress.can_review && reviewable(status) &&
      (sameGrade(report.progress,opts.progress,row.ordinal)
        ? <button type="button" onClick={event=>opts.openReview(row.ordinal,event.currentTarget)}>复核此试验</button>
        : <p role="status">报告与当前执行或评分记录不一致，请刷新进度和实验报告后再复核。</p>)}
    {[status.verification,status.judge].map((v,i)=>v&&<div key={v.id}>
      <p>{i?'附加模型评审':'主评分'} · {i?grades[v.state]:primaryGrade(v.state,row.archived)}{v.reason&&v.state!=='passed'&&' · '+(gradeReasons.get(v.reason)??v.reason)} · {v.id}</p>
      {(i===1||task.verifier==='judge')&&task.judge&&<p>计划评审模型 · {task.judge.model}</p>}
      <GradeChecks grade={v} judge={i===1||task.verifier==='judge'}/>
      <VerificationFile id={report.progress.experiment_id} projectId={projectId} ordinal={row.ordinal} grade={v} denied={denied}/>
    </div>)}
    {status.run_id&&<Execution key={status.run_id+report.usage.as_of} row={row} report={report} opts={opts}/>}
  </section>;
}
// Count only valid primary judgments, then show every repetition for context.
const groupKey=(row:ReportTrial)=>row.task+'-'+row.candidate;
function mixedGroups(rows:ReportTrial[],field:'first'|'final') {
  const passed=new Set(rows.filter(r=>r[field]==='passed').map(groupKey));
  return new Set(rows.filter(r=>r[field]==='task_failed'&&passed.has(groupKey(r))).map(groupKey));
}

function Results({report,opts,version}:{report:ExperimentReport;opts:Props;version:number}) {
  const {items,summary:s}=report;
  const {plan}=opts;
  const [candidate,choose]=useState(0);
  const [filter,select]=useState('all');
  const [requested,page]=useState(0);
  const [expanded,expand]=useState(0);
  const [query,search]=useState('');
  const filters=useRef<HTMLSelectElement>(null);
  const rows=candidate?items.filter(r=>r.candidate===candidate):items;
  const samples=new Map(report.reliability?.map(s=>[s.ordinal,s]));
  const counts=(key:string)=>rows.filter(r=>r.final===key).length;
  const ungraded=(outcome:TrialOutcome)=>outcome!=='passed' && outcome!=='task_failed';
  const excluded=filter==='ungradedFirst'?'first':filter==='ungradedFinal'?'final':undefined;
  const mixed=filter==='mixedFirst'||filter==='mixedFinal'?mixedGroups(rows,filter==='mixedFirst'?'first':'final'):null;
  const judgeError=(r:ReportTrial)=>report.progress.items[r.ordinal-1]!.judge?.state==='verifier_error';
  const hasCode=plan.tasks.some(t=>t.verifier==='code');
  const codeFailure=(r:ReportTrial,value:string)=>report.progress.items[r.ordinal-1]!.verification?.verdicts
    ?.some(v=>v!=='passed' && 'code-'+v===value);
  const reviews=(r:ReportTrial)=>report.progress.items[r.ordinal-1]!.review_count??0;
  const key=query.trim().toLowerCase();
  const matching=rows.filter(r=>filter==='all'||filter===r.final||
    (filter.startsWith('code-')&&codeFailure(r,filter))||
    mixed?.has(groupKey(r))||(filter==='judgeError'&&judgeError(r))||
    (excluded && ungraded(r[excluded]))||
    (filter==='marked'&&samples.has(r.ordinal))||
    (filter==='unobserved'&&samples.has(r.ordinal)&&samples.get(r.ordinal)?.observation!=='observed')||
    (filter==='conflict'&&conflict(r,report))||
    (filter==='retry'&&report.progress.items[r.ordinal-1]!.retry)||
    (filter==='assisted'&&(r.answers+r.decisions>0||reviews(r)))||
    (filter==='decisions'&&r.decisions>0)||(filter==='answers'&&r.answers>0)||(filter==='reviewed'&&reviews(r)>0)||
    (filter==='undelivered'&&r.final==='passed'&&r.delivery!=='verified'));
  const visible=key?matching.filter(r=>{
    const t=report.progress.items[r.ordinal-1]!;
    return [String(r.ordinal),r.trial_id,r.first_attempt_id,t.run_id,t.attempt_id,t.retry?.attempt_id,
      t.verification?.id,t.judge?.id].some(id=>id?.toLowerCase()===key);
  }):matching;
  const hasPlugin=plan.candidates.some(c=>isPluginHarness(c.pin?.harness));
  const candidateName=(i:number)=>{
    const pin=plan.candidates[i-1]?.pin;
    if(!pin) return '候选 '+i;
    return hasPlugin?conditionName(pin):pin.name;
  };
  // New scores may move the selected Trial to another page or out of the filter.
  const position=expanded ? visible.findIndex(r=>r.ordinal===expanded) : -1;
  const outside=expanded && position<0 ? items[expanded-1] : undefined;
  const lastPage=Math.max(0,Math.floor((visible.length-1)/20)*20);
  const offset=position>=0?Math.floor(position/20)*20:Math.min(requested,lastPage);
  useLayoutEffect(()=>{if(requested!==offset) page(offset);},[requested,offset]);
  const move=(n:number)=>{page(n);expand(0);};
  // Native pagination buttons lose focus when disabled at either boundary.
  // Filtering also changes the offset and must leave the active input alone.
  const firstTrial=useRef<HTMLButtonElement>(null);
  const focusResult=useRef(false);
  function turnPage(n:number) {
    focusResult.current=n===0||n+20>=visible.length;
    move(n);
  }
  useLayoutEffect(()=>{
    if(focusResult.current) firstTrial.current?.focus();
    focusResult.current=false;
  },[offset,filter,query,candidate]);
  const showCandidate=(index:number,field:'mixedFirst'|'mixedFinal'|'all')=>{
    choose(index);select(field);search('');move(0);
    filters.current?.focus();
  };
  function locate(ordinal:number) {
    if(query===String(ordinal)&&filter==='all'&&!candidate) firstTrial.current?.focus();
    else focusResult.current=true;
    choose(0);select('all');search(String(ordinal));page(0);expand(ordinal);
  }
  return <>
    <p>报告时间 · {new Date(report.usage.as_of).toLocaleString()} · 计划 {items.length} 项 · 重试 {s.retries} 项</p>
    <ReportReplies initial={items[expanded-1]??visible[offset]??items[0]!} version={version} plan={plan}
      report={report} projectId={opts.projectId} openTrial={locate} denied={opts.denied} errorMessage={opts.errorMessage}/>
    {plan.draft.purpose==='reliability'&&<ReliabilityResults report={report}/>}
    <CandidateConditions pins={plan.candidates.map(c=>c.pin)}/>
    <ResultRates summary={s} name={candidateName} showCandidate={showCandidate}/>
    <p>首次按第一次执行统计，最终按最后一次获准执行的主评分统计。重试不增加分母，附加评审和人审不覆盖主评分。通过后仍需核验回复及任务要求的文件。</p>
    <p>重复波动按同一任务和候选分组，列出结果有分歧的组数与至少两次有效评分的组数。小样本仅供参考。</p>
    <p>审批或回答 {s.assisted} 项 · 抽样人审 {s.reviewed} 项 · 主评分与附加评审冲突 {s.conflicts} 项 · 通过但未确认交付 {s.final.passed-s.final.delivered} 项</p>
    <ExportFile key={'export-'+version} report={report} opts={opts}/>
    <HistoricalComparison key={'history-'+version} {...opts} manifest={plan} report={report}
      openTrial={locate}
      describeTrial={r=>'首次'+labels[r.first]+' · 最终'+labels[r.final]+' · '+delivery[r.delivery]}/>
    <details><summary>报告费用与用量</summary><Summary page={report.usage} maxSpend={plan.draft.max_spend}/></details>
    {['finished','cancelled'].includes(report.progress.state)&&
      <CandidateBilling key={version} page={report.usage} plan={plan} projectId={opts.projectId}
        denied={opts.denied} errorMessage={opts.errorMessage} showTrials={i=>showCandidate(i,'all')}/>}
    <div className="actions">
      <label>报告候选<select value={candidate} onChange={e=>{choose(Number(e.target.value));move(0);}}>
        <option value={0}>全部候选</option>
        {s.candidates.map(c=><option key={c.candidate} value={c.candidate}>{c.candidate} · {candidateName(c.candidate)}</option>)}
      </select></label>
      <label>筛选试验<select ref={filters} value={filter} onChange={e=>{select(e.target.value);move(0);}}>
        <option value="all">全部 {rows.length} 项</option>
        <option value="ungradedFirst">首次未获有效评分 · {rows.filter(r=>ungraded(r.first)).length} 项</option>
        <option value="ungradedFinal">最终未获有效评分 · {rows.filter(r=>ungraded(r.final)).length} 项</option>
        <optgroup label="最终结果">
        {Object.entries(labels).map(([key,name])=><option key={key} value={key}>{name} · {counts(key)} 项</option>)}
        </optgroup>
        {samples.size>0&&<><option value="marked">故障样本</option><option value="unobserved">尚未确认的故障样本</option></>}
        <option value="undelivered">通过但未确认交付</option><option value="assisted">人工介入或人审</option>
        <option value="decisions">有审批 · {rows.filter(r=>r.decisions).length} 项</option>
        <option value="answers">有回答 · {rows.filter(r=>r.answers).length} 项</option>
        <option value="reviewed">已人审 · {rows.filter(reviews).length} 项</option>
        <option value="conflict">评分冲突 · {rows.filter(r=>conflict(r,report)).length} 项</option>
        <option value="judgeError">附加模型评审异常 · {rows.filter(judgeError).length} 项</option>
        {hasCode&&<optgroup label="代码用例失败">
          {Object.entries(verdictLabels).map(([key,name])=>key!=='passed'&&
            <option key={key} value={'code-'+key}>{name} · {rows.filter(r=>codeFailure(r,'code-'+key)).length} 项</option>)}
        </optgroup>}
        <option value="mixedFirst">首次结果有分歧的组</option>
        <option value="mixedFinal">最终结果有分歧的组</option>
        <option value="retry">发生重试</option>
      </select></label>
      <label>试验序号或完整 ID<input type="search" maxLength={80} value={query} placeholder="试验、运行、尝试或评分"
        onChange={e=>{search(e.target.value);move(0);}}/></label>
      {(candidate!==0||filter!=='all'||query)&&<button type="button" onClick={()=>{choose(0);select('all');search('');move(0);filters.current?.focus();}}>清除报告筛选</button>}
      <button type="button" disabled={!offset} onClick={()=>turnPage(offset-20)}>上一页结果</button>
      <span role="status" aria-atomic="true">共 {visible.length} 项{visible.length>0&&' · 第 '+(offset/20+1)+' 页'}</span>
      <button type="button" disabled={offset+20>=visible.length} onClick={()=>turnPage(offset+20)}>下一页结果</button>
    </div>
    {mixed&&<p role="status">{filter==='mixedFirst'?'首次':'最终'}结果有分歧的任务与候选共 {mixed.size} 组。组内同时有通过和未通过的有效主评分。未获有效评分的重复试验一并列出，仅供追溯。</p>}
    {filter==='judgeError'&&<p role="status">附加模型评审异常单独列出，主评分保持原判定。</p>}
    {filter.startsWith('code-')&&<p role="status">按主评分中的代码用例筛选。同一试验可有多种失败原因，每种原因只计一次。展开试验可按用例顺序查看结果。</p>}
    {outside?<p role="status">试验 {outside.ordinal} 已不符合当前筛选，最新结果为「{labels[outside.final]}」。
      <button type="button" onClick={()=>locate(outside.ordinal)}>定位试验 {outside.ordinal}</button>
    </p>:key&&!visible.length&&<p role="status">当前筛选范围内未找到匹配的试验，请检查序号或完整 ID。</p>}
    {excluded&&<p role="status">
      {excluded==='first'?'首次':'最终'}评分统计中，{visible.length} 项未计入有效评分成功率，仍计入全部计划交付率和评分覆盖率的分母。
      {Object.entries(labels).flatMap(([key,name])=>{
        const count=visible.filter(r=>r[excluded]===key).length;
        return count?[`${name} ${count} 项`]:[];
      }).join(' · ')}
    </p>}
    <p>当前筛选共审批 {visible.reduce((n,r)=>n+r.decisions,0)} 次 · 回答 {visible.reduce((n,r)=>n+r.answers,0)} 次 · 人审 {visible.reduce((n,r)=>n+reviews(r),0)} 次</p>
    <p>当前筛选的累计耗时（毫秒，括号内为有记录的项数）</p>
    <div className="report-times">{times.map(k=>{
      const observed=visible.flatMap(i=>i[k]===null?[]:[i[k]]);
      return <div key={k}>{timers[k]}<br/><strong>{observed.length?observed.reduce((a,b)=>a+b,0).toLocaleString():'未知'}</strong>（{observed.length}）</div>;
    })}</div>
    <p>资源启动含未下发重试的等待，执行已扣除人工等待。并行评分按起止跨度计时。运行中耗时截至报告时间。</p>
    <table aria-label="报告试验明细"><thead><tr><th>试验</th><th>任务 / 候选 / 重复</th><th>首次</th><th>最终</th><th>交付</th></tr></thead>
    {visible.slice(offset,offset+20).map((r,index)=><tbody key={r.trial_id}>
      <tr><td><button type="button" ref={index===0?firstTrial:undefined} aria-expanded={expanded===r.ordinal}
        onClick={()=>expand(expanded===r.ordinal?0:r.ordinal)}>{expanded===r.ordinal?'收起':'查看'}试验 {r.ordinal}</button></td>
        <td>{plan.tasks[r.task-1]!.id??'保密任务 '+r.task} / {candidateName(r.candidate)} / {r.repetition}</td>
        <td>{labels[r.first]}</td><td>{labels[r.final]}
          {judgeError(r)&&<div>附加模型评审异常</div>}
          {samples.has(r.ordinal)&&<div>{faultLabels[samples.get(r.ordinal)!.point]} · {observationLabels[samples.get(r.ordinal)!.observation]}
            {samples.get(r.ordinal)!.point==='run_cancel'&&r.final==='cancelled'&&
              (samples.get(r.ordinal)!.started_seq?' · 启动事件 #'+samples.get(r.ordinal)!.started_seq:
                report.progress.items[r.ordinal-1]!.run_id?' · 已受理，缺少启动事件':' · 未受理就已取消')}
            {samples.get(r.ordinal)!.reconciliation_seq&&' · 核对事件 #'+samples.get(r.ordinal)!.reconciliation_seq}</div>}</td><td>{delivery[r.delivery]}</td></tr>
      {expanded===r.ordinal&&<tr><td colSpan={5}><Detail key={version} row={r} report={report} opts={opts}/></td></tr>}
    </tbody>)}</table>
  </>;
}

// Progress can lag a newly opened snapshot. Only a completed grade that was
// absent or unfinished in that snapshot proves there is a result to refresh.
type Progress=ExperimentReport['progress'];
function hasNewGrade(snapshot:Progress,live:Progress) {
  if(snapshot.experiment_id!==live.experiment_id || snapshot.sha256!==live.sha256) return false;
  return live.items.some(item=>{
    const prior=snapshot.items[item.ordinal-1];
    if(!prior || (prior.run_id && prior.run_id!==item.run_id)) return false;
    return (['verification','judge'] as const).some(key=>{
      const now=item[key],then=prior[key];
      if(!now || now.state==='pending' || now.state==='running') return false;
      return !then || (then.id===now.id && (then.state==='pending'||then.state==='running'));
    });
  });
}

export function ReportPanel({openReview,...opts}:Omit<Props,'openReview'> & {openReview:OpenReview}) {
  const [snapshot,setSnapshot]=useState<{report:ExperimentReport;version:number}>();
  const report=snapshot?.report;
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const {plan,projectId,errorMessage,denied,progress}=opts;
  const opener=useRef<HTMLButtonElement>(null);
  const removed=useReportRemoved('experiment',plan.draft.experiment_id);
  if(removed) return <p role="status">实验报告已清理。执行记录与费用仍可查看。</p>;
  async function load() {
    if(busy) return;
    setBusy(true);setError('');
    try {
      const result=await window.harniqo.experiment({action:'report',id:plan.draft.experiment_id,projectId});
      if(!result.ok) {
        if(result.error!=='business_unavailable') setSnapshot(undefined);
        if(result.error==='access_denied'||result.error==='sign_in_required') {denied();return;}
        setError(result.error==='history_not_found'?'报告已清理或当前账号无权查看。查看他人的报告需要团队共享和项目读取权限。':errorMessage(result.error));
      } else if('report' in result) {
        // Refresh detail reads and receipts even if both snapshots have the same timestamp.
        setSnapshot(previous=>({report:result.report,version:(previous?.version??0)+1}));
      } else throw Error();
    } catch {setError('报告读取失败，请重试。');}
    finally {setBusy(false);}
  }
  return <section className="experiment-usage experiment-report">
    <div className="actions">
      <button type="button" ref={opener} aria-disabled={busy} onClick={()=>void load()}>{report?'刷新实验报告':'查看实验报告'}</button>
      {report&&<button type="button" disabled={busy} onClick={()=>{setSnapshot(undefined);setError('');opener.current?.focus();}}>收起实验报告</button>}
    </div>
    {busy&&<p role="status">正在核对评分与交付文件…</p>}
    {error&&<p role="alert">{error}{report&&' 仍显示上次成功读取的报告。'}</p>}
    {report&&progress&&hasNewGrade(report.progress,progress)&&
      <p role="status">已有新评分，当前报告仍显示原快照。点击「刷新实验报告」查看最新结果。</p>}
    {report&&progress?.items.some(item=>
      (item.review_count??0)>(report.progress.items[item.ordinal-1]?.review_count??0)
      && sameGrade(report.progress,progress,item.ordinal))&&
      <p role="status">已有新的人审记录。当前报告保留原统计，点击「刷新实验报告」更新人审次数。</p>}
    {snapshot&&<div inert={busy}><Results opts={{...opts,openReview:(ordinal,origin)=>openReview({
      ordinal,back:()=>{(origin.isConnected && !origin.closest('[inert]') ? origin : opener.current)?.focus();},
    })}} {...snapshot}/></div>}
  </section>;
}
