import {useEffectEvent,useLayoutEffect,useMemo,useState} from 'react';
import type {ExperimentManifest,ExperimentReport,ReportTrial} from '@harniqo/client/runtime';
import type {TrialExecution} from '../shared/interface';
import {conditionName,delivery,grades,labels,primaryGrade,trialIssues} from './result-tables';
import {useRunWithdrawal} from './use-run-page';

type PickTrial=Pick<ReportTrial,'task'|'repetition'>;
type Props={
  plan:ExperimentManifest;report:ExperimentReport;projectId:string;
  denied:(notice?:string)=>void;errorMessage:(code:string)=>string;openTrial:(ordinal:number)=>void;
};
type Checks=Pick<TrialExecution,'inputCheck'|'checkedGrades'>;
type Reply=({text:string;prompt:string}&Checks)|{error:string};

export function ReplyChecks({inputCheck,checkedGrades}:Checks) {
  return <>
    {inputCheck==='matched'&&<p>指令与冻结任务一致</p>}
    {typeof inputCheck==='object'&&<details className="trial-input-check">
      <summary>指令和附件清单与冻结任务一致 · {inputCheck.files.length} 个文件</summary>
      <p>按提交顺序核对文件名、字节数和 SHA-256。未下载文件正文。</p>
      <ol>{inputCheck.files.map((file,i)=><li key={i}>
        <bdi>{file.filename}</bdi> · {file.size_bytes} 字节
        <code dir="ltr">{file.sha256}</code>
      </li>)}</ol>
    </details>}
    {checkedGrades.map(role=><p key={role}>
      {role==='verification'?'回复与主评分原件一致':'回复与附加评审原件一致'}
    </p>)}
  </>;
}

export function replyError(code:string,fallback:Props['errorMessage']) {
  if(code==='trial_input_restricted') return '本题含保密附件，仅项目维护者可核对指令、附件和回复。';
  if(code==='trial_input_mismatch') return '指令或附件清单与冻结任务不符，已隐藏指令和回复。请刷新实验报告。';
  if(code==='trial_input_unavailable') return '无法读取本次运行的附件清单，已隐藏指令和回复。请检查文件保留状态和任务集读取权限。';
  if(code==='verification_reply_mismatch') return '回复与主评分原件不一致，已隐藏该回复。请刷新实验报告。';
  if(code==='judge_reply_mismatch') return '回复与附加评审原件不一致，已隐藏该回复。请刷新实验报告。';
  return fallback(code);
}

// Read only the selected task and repetition. Renderer filters and pages must
// never drop a candidate or pair its reply with a different repetition.
function Replies({plan,report,projectId,task,repetition,denied,errorMessage,openTrial}:Props&PickTrial) {
  const rows=useMemo(()=>report.items.filter(r=>r.task===task&&r.repetition===repetition),[report,task,repetition]);
  const [answers,setAnswers]=useState<Record<number,Reply>>({});
  const [retry,refresh]=useState(0);
  const withdraw=useEffectEvent(()=>{
    setAnswers({});
    denied('试验读取权限已变化，已关闭回复对照。');
  });
  useRunWithdrawal(id=>{
    if(rows.some(r=>report.progress.items[r.ordinal-1]?.run_id===id)) withdraw();
  });
  useLayoutEffect(()=>{
    let active=true;
    setAnswers({});
    const queue=rows.filter(r=>report.progress.items[r.ordinal-1]?.state==='succeeded');
    async function read() {
      while(active) {
        const row=queue.shift();
        if(!row) return;
        const {ordinal,candidate}=row;
        const pin=plan.candidates[candidate-1]?.pin;
        const runId=report.progress.items[ordinal-1]?.run_id;
        let reply:Reply={error:'invalid_workbench_response'};
        if(pin&&runId) {
          try {
            const result=await window.harniqo.experiment({action:'trialRun',projectId,
              id:report.progress.experiment_id,ordinal,runId,reportAsOf:report.usage.as_of});
            if(!active) return;
            if(!result.ok) {
              if(result.error==='access_denied'||result.error==='sign_in_required') {
                active=false;withdraw();return;
              }
              reply={error:result.error};
            } else if('run' in result&&result.run.id===runId&&result.run.deploymentId===pin.deployment_id&&
                result.run.state==='succeeded') {
              reply=result.run.historyRemoved?{error:'history_not_found'}:result.inputCheck==='restricted'?{error:'trial_input_restricted'}:
                {text:result.run.reply??'',prompt:result.run.prompt??'',inputCheck:result.inputCheck,checkedGrades:result.checkedGrades};
            }
          } catch {reply={error:'business_unavailable'};}
        }
        if(active) setAnswers(prior=>({...prior,[ordinal]:reply}));
      }
    }
    // A manifest may contain thousands of trials across many candidates.
    const workers=Math.min(3,queue.length);
    for(let i=0;i<workers;i++) void read();
    return ()=>{active=false;};
  },[rows,plan,report,projectId,retry]);
  return <>
    {Object.values(answers).some(a=>'error' in a&&a.error==='business_unavailable')&&
      <button type="button" onClick={()=>refresh(n=>n+1)}>重新读取本组回复</button>}
    <div className="reply-columns">{rows.map(row=>{
      const status=report.progress.items[row.ordinal-1]!;
      const issues=plan.trials[row.ordinal-1]!.issues;
      const pin=plan.candidates[row.candidate-1]?.pin;
      const grade=status.verification;
      const answer=answers[row.ordinal];
      return <article key={row.trial_id} aria-label={'候选 '+row.candidate+' 的回复'} data-ordinal={row.ordinal}>
        <h5><bdi>{pin?conditionName(pin):'候选 '+row.candidate+' · 未固定'}</bdi></h5>
        {pin&&<small>计划模型 · <bdi>{pin.model}</bdi></small>}
        <p><strong data-result={row.final}>{labels[row.final]}</strong> · {delivery[row.delivery]}</p>
        {grade&&<p>主评分 · {primaryGrade(grade.state,row.archived)}</p>}
        {status.judge&&<p>附加评审 · {grades[status.judge.state]}（不改变主评分）</p>}
        {status.retry&&<p>已重试 · 首次{labels[row.first]}</p>}
        {answer&&'checkedGrades' in answer&&<ReplyChecks inputCheck={answer.inputCheck} checkedGrades={answer.checkedGrades}/>}
        {answer&&'prompt' in answer&&answer.prompt&&
          <details><summary>查看实际指令</summary><pre dir="auto">{answer.prompt}</pre></details>}
        {status.state==='incompatible'&&issues.length?<p>未派发 · {issues.map(issue=>trialIssues[issue]).join('，')}</p>:
          status.state!=='succeeded'?<p>没有已完成的文本回复。</p>:
          !answer?<p role="status">正在读取回复…</p>:
          'error' in answer?<p role="alert">{answer.error==='cursor_expired'?'执行记录已变化，请刷新实验报告。':
            answer.error==='history_not_found'?'回复已清理或不可读取。':replyError(answer.error,errorMessage)}</p>:
          answer.text?<pre dir="auto" tabIndex={0}>{answer.text}</pre>:<p>暂无文本回复</p>}
        <button type="button" onClick={()=>openTrial(row.ordinal)}>查看试验 {row.ordinal} 的明细</button>
      </article>;
    })}</div>
  </>;
}

export function ReportReplies({initial,version,...opts}:Props&{initial:PickTrial;version:number}) {
  const [selection,select]=useState<PickTrial>();
  if(opts.plan.candidates.length<2) return null;
  return <section className="report-replies" aria-label="同题回复对照">
    <div className="reply-heading">
      {selection&&<h4>同题回复 · {opts.plan.candidates.length} 个候选</h4>}
      <button type="button" aria-expanded={!!selection} onClick={()=>select(selection?undefined:
        {task:initial.task,repetition:initial.repetition})}>{selection?'收起回复对照':'对照同题回复'}</button>
    </div>
    {selection&&<>
      <div className="actions">
        <label>对照任务<select value={selection.task} onChange={e=>select({...selection,task:Number(e.target.value)})}>
          {opts.plan.tasks.map(t=><option key={t.position} value={t.position}>{t.id??'保密任务 '+t.position}</option>)}
        </select></label>
        <label>重复序号<select value={selection.repetition} onChange={e=>select({...selection,repetition:Number(e.target.value)})}>
          {Array.from({length:opts.plan.draft.repetitions},(_,i)=><option key={i} value={i+1}>第 {i+1} 次</option>)}
        </select></label>
      </div>
      <p>显示报告中这组候选的最终回复和评分，不受下方筛选影响。</p>
      <Replies key={version+'-'+selection.task+'-'+selection.repetition} {...opts} {...selection}
        openTrial={ordinal=>{select(undefined);opts.openTrial(ordinal);}}/>
    </>}
  </section>;
}
