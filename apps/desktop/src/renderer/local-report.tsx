import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { gradeReasons, GradeChecks, stopMethods } from './verification-file';
import type { LocalEvidence, LocalReport, LocalTrace } from '@harniqo/client/experiment-reader';
import { CandidateConditions, conditionName, ResultRates, delivery, grades, labels, primaryGrade } from './result-tables';
import { BillHead, Summary, TrialBill } from './experiment-usage';

const purposes={baseline:'正式基线',exploratory:'探索实验',reliability:'可靠性实验'};
const methods={human:'人工评分',exact_text:'文本精确匹配',artifact_sha256:'产物摘要',file:'文件结构',browser:'浏览器',judge:'模型评审',code:'代码测试'};
const duration=(ms:number|null)=>ms===null?'未知':ms+' ms';

const events={
  'run.status_changed':'运行状态','attempt.result_observed':'收到执行结果','tool.started':'工具开始','tool.completed':'工具结束',
  'text.delta':'回复片段','text.preview_delta':'预览片段','approval.requested':'请求审批','input.requested':'请求输入',
  'artifact.ready':'产物就绪','native.observed':'原生事件','usage.recorded':'记录用量','subtask.updated':'子任务更新',other:'其他事件',
};
const origins={platform:'平台',first:'首次执行',retry:'重试'};
const states={accepted:'已受理',queued:'排队中',provisioning:'正在准备执行环境',running:'执行中',
  waiting_approval:'等待审批',waiting_input:'等待输入',stopping:'正在停止',reconciling:'执行状态核对中',
  succeeded:'执行结束',failed:'执行失败',cancelled:'已取消'};
const outcomes={started:'开始',completed:'完成',succeeded:'成功',failed:'失败',denied:'已拒绝',
  cancelled:'已取消',timeout:'超时',unknown:'结果未知'};

function Timeline({trace,ordinal}:{trace:LocalTrace;ordinal:number}) {
  const [start,move]=useState(0);
  const count=trace.events.length;
  const end=Math.min(start+20,count);
  return <section className="local-trace">
    <div className="actions">
      <strong>试验 {ordinal} · 脱敏轨迹</strong>
      {trace.pruned>0&&<span>前 {trace.pruned} 条事件已裁剪</span>}
      <span role="status">{count?'保留 '+count+' 条事件':'没有保留的事件'}</span>
      {count>20&&<>
        <span>第 {start+1}–{end} 条</span>
        <button type="button" disabled={!start} onClick={()=>move(start-20)}>上一组事件</button>
        <button type="button" disabled={end===count} onClick={()=>move(end)}>下一组事件</button>
      </>}
    </div>
    {count>0&&<table aria-label={'试验 '+ordinal+' 的脱敏轨迹'}>
      <thead><tr><th>序号</th><th>本机时间</th><th>来源</th><th>事件</th><th>结果与用量</th></tr></thead>
      <tbody>{trace.events.slice(start,end).map(e=><tr key={e.seq}>
        <td>{e.seq}</td><td><time dateTime={e.at} title={e.at}>{new Date(e.at).toLocaleString()}</time></td>
        <td>{origins[e.origin]}</td><td>{events[e.type]}{e.link!==null?' #'+e.link:''}</td>
        <td>{[e.state&&states[e.state],e.outcome&&outcomes[e.outcome],
          e.elapsed_ms!==null&&duration(e.elapsed_ms),e.characters!==null&&e.characters+' 字符'].filter(Boolean).join(' · ')||'—'}</td>
      </tr>)}</tbody>
    </table>}
  </section>;
}

function Evidence({file,label}:{file:LocalEvidence;label:string}) {
  const v=file.verification;
  return <section className="local-evidence" aria-label={label}>
    <strong>{label} · {primaryGrade(v.state,true)}</strong>
    {v.reason&&v.reason!=='matched'&&<p>{gradeReasons.get(v.reason)??v.reason}</p>}
    <GradeChecks grade={v} judge={!!file.model_sha256}/>
    <p>评分 ID · <code>{v.id}</code> · {stopMethods[file.stop]}</p>
    <p>文件 SHA-256 · <code>{file.sha256}</code></p>
    <details><summary>评分程序、规则和回复摘要</summary>
      <p>评分程序 SHA-256 · <code>{file.program_sha256}</code></p>
      <p>规则 SHA-256 · <code>{file.rule_sha256}</code></p>
      {file.model_sha256&&<p>评审模型 SHA-256 · <code>{file.model_sha256}</code></p>}
      <p>回复 SHA-256 · <code>{file.output_sha256}</code></p>
    </details>
  </section>;
}

type Trial=LocalReport['rows'][number];
function changes(before:Trial,after:Trial) {
  const main=(row:Trial)=>row.grade?primaryGrade(row.grade,row.archived):'无';
  const judge=(row:Trial)=>row.judge?grades[row.judge]:'无';
  return [
    ['首次',labels[before.first],labels[after.first]],
    ['最终',labels[before.final],labels[after.final]],
    ['主评分',main(before),main(after)],
    ['附加评审',judge(before),judge(after)],
    ['交付',delivery[before.delivery],delivery[after.delivery]],
  ].filter(([,a,b])=>a!==b).map(([label,a,b])=>label+' · '+a+' → '+b);
}

function Snapshot({report:rerun,close}:{report:LocalReport;close:()=>void}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const [showSource,switchSide]=useState(false);
  const [onlyChanges,filterChanges]=useState(false);
  const source=rerun.source;
  const report=showSource&&source?source:rerun;
  // The reader checked both trial matrices before exposing a source. Keep
  // the direction and the original ordinal even when changing sides.
  const differences=useMemo(()=>source?.rows.map((row,i)=>changes(row,rerun.rows[i]!)),[source,rerun]);
  const changed=differences?.filter(lines=>lines.length).length??0;
  const [candidate,choose]=useState(0);
  const [offset,page]=useState(0);
  const [expanded,expand]=useState<number|null>(null);
  const [activeTrace,openTrace]=useState<number|null>(null);
  const [activeEvidence,openEvidence]=useState<number|null>(null);
  const [onlyEvidence,filterEvidence]=useState(false);
  const [onlyTraces,filterTraces]=useState(false);
  const {summary,rows,candidates,usage,accounting}=report;
  const move=(next:number)=>{expand(null);openTrace(null);openEvidence(null);page(next);};
  const traceCount=rows.filter(row=>row.trace).length;
  const primaryCount=rows.filter(row=>row.evidence).length;
  const judgeCount=rows.filter(row=>row.judgeEvidence).length;
  const columns=6+Number(!!traceCount)+Number(!!accounting)+Number(!!source);
  const filtered=rows.filter(row=>(!candidate||row.candidate===candidate)&&(!onlyTraces||row.trace)
    &&(!onlyChanges||differences?.[row.ordinal-1]?.length)
    &&(!onlyEvidence||row.evidence||row.judgeEvidence));
  const name=(n:number)=>{
    const pin=candidates[n-1];
    return n+' · '+conditionName(pin??null);
  };
  useEffect(()=>{dialog.current?.showModal();},[]);
  return <dialog className="local-report experiment-usage" ref={dialog} aria-labelledby="local-title" onClose={close}>
    <div className="section-heading">
      <h2 id="local-title">{purposes[report.purpose]} · {source?'固定版本重跑对比':'本地只读报告'}</h2>
      {source&&<>
        <span role="status">当前查看{showSource?'来源':'重跑'}报告</span>
        <button type="button" className="secondary" onClick={()=>{
          switchSide(!showSource);filterTraces(false);filterEvidence(false);
          move(onlyEvidence||onlyTraces?0:offset);
        }}>{showSource?'查看重跑报告':'查看来源报告'}</button>
      </>}
      <button type="button" onClick={()=>dialog.current?.close()}>关闭报告</button>
    </div>
    {source?<section className="rerun-pair" aria-label="重跑关联">
      <p><strong>{changed} / {rows.length} 项试验的判定有变化</strong></p>
      <details><summary>已核对直接来源及导出的固定条件，查看两份清单摘要</summary>
        <p>来源 SHA-256 · <code>{source.manifest}</code></p>
        <p>重跑 SHA-256 · <code>{rerun.manifest}</code></p>
      </details>
      <p>按任务、候选和重复序号对比首次结果、最终结果、主评分、附加评审和交付状态。耗时与费用不计入变化。</p>
    </section>:report.sourceManifest&&<p>直接来源清单 SHA-256 · <code>{report.sourceManifest}</code><br/>
      同时选中来源报告与这份重跑报告，即可逐项对比。</p>}
    <p>{new Date(report.asOf).toLocaleString()} · {report.tasks} 项任务 × {candidates.length} 个候选 × {report.repetitions} 次重复 · 重试 {summary.retries} 次</p>
    <p>已核对文件内的清单、执行、评分和汇总{report.hasLedger?'，含逐项账单':'，未附逐项账单'}。文件来源和最新状态需另行核实。</p>
    {candidates.some(p=>p?.stage==='preview')&&<p>包含目录预览版，不能据此认定正式集成已通过验收。</p>}
    {report.purpose==='reliability'&&<p>含故障验收条件，请与自然基线分开查看。</p>}
    {primaryCount+judgeCount>0?<p>已配对主评分证据 {primaryCount} 份，附加评审证据 {judgeCount} 份。文件摘要请与平台归档核对。筛选不改变汇总。</p>:
      <p>未选择评分证据文件。以下分数来自报告。</p>}
    <CandidateConditions pins={candidates} redacted/>
    <ResultRates summary={summary} name={name}/>
    <p>执行用量 · {usage.total_tokens??'未知'} token（{usage.tokens_known}/{usage.attempts} 次有记录） · 人工协助 {summary.assisted} 项 · 人审 {summary.reviewed} 项 · 评分冲突 {summary.conflicts} 项</p>
    {accounting?<details key={report.manifest}>
      <summary>全部试验的费用与用量 · {accounting.totals.grading.combined_amount===null?'暂无结算':'含已结算账单'}</summary>
      <Summary page={accounting.totals} maxSpend={accounting.maxSpend}/>
    </details>:<p>查看每次执行和独立评分的费用，请打开实验结束后导出的对账报告。</p>}
    <div className="actions">
      <label>试验明细 <select value={candidate} onChange={e=>{choose(Number(e.currentTarget.value));move(0);}}>
        <option value={0}>全部候选</option>
        {candidates.map((_,i)=><option key={i} value={i+1}>{name(i+1)}</option>)}
      </select></label>
      {source&&<label><input type="checkbox" checked={onlyChanges} disabled={!changed}
        onChange={e=>{filterChanges(e.currentTarget.checked);move(0);}}/>只看判定变化（{changed}）</label>}
      {traceCount>0&&<label><input type="checkbox" checked={onlyTraces}
        onChange={e=>{filterTraces(e.currentTarget.checked);move(0);}}/>只看已选轨迹（{traceCount} 份）</label>}
      {primaryCount+judgeCount>0&&<label><input type="checkbox" checked={onlyEvidence}
        onChange={e=>{filterEvidence(e.currentTarget.checked);move(0);}}/>只看已选评分证据</label>}
      {filtered.length?<span role="status">第 {offset+1}–{Math.min(offset+20,filtered.length)} 项，共 {filtered.length} 项</span>:
        <span role="status">{onlyChanges?'当前筛选下没有判定变化':onlyEvidence?'没有符合当前筛选的评分证据':'未选择此候选的轨迹文件'}</span>}
      {filtered.length>20&&<>
        <button type="button" disabled={!offset} onClick={()=>move(offset-20)}>上一页</button>
        <button type="button" disabled={offset+20>=filtered.length} onClick={()=>move(offset+20)}>下一页</button>
      </>}
    </div>
    <div className="local-trials"><table aria-label="本地试验明细">
      <thead><tr><th>试验</th><th>候选</th><th>任务 / 重复</th><th>首次 / 最终</th><th>独立评分</th><th>交付</th>
        {source&&<th>判定变化<br/><small>来源 → 重跑</small></th>}
        {traceCount>0&&<th>轨迹</th>}{accounting&&<th>账单</th>}</tr></thead>
      <tbody key={report.manifest}>{filtered.slice(offset,offset+20).map(row=><Fragment key={row.ordinal}><tr>
        <td>{row.ordinal}</td><td>{name(row.candidate)}</td><td>{row.task} / {row.repetition}</td>
        <td>{labels[row.first]} / {labels[row.final]}</td>
        <td><details><summary>{methods[row.verifier]} · {row.grade?primaryGrade(row.grade,row.archived):'无评分记录'}</summary>
          {row.verification&&<p>评分 ID · <code>{row.verification}</code></p>}
          <p>等待 {duration(row.wait_ms)} · 启动 {duration(row.startup_ms)}</p>
          <p>执行 {duration(row.execution_ms)} · 评分 {duration(row.grading_ms)} · 人工 {duration(row.human_ms)}</p>
        </details>
          {row.judge&&<div>附加模型评审 · {grades[row.judge]}</div>}
          {((row.final==='passed'&&row.judge==='failed')||(row.final==='task_failed'&&row.judge==='passed'))&&
            <strong>评分冲突，保留主评分</strong>}
          {(row.evidence||row.judgeEvidence)&&<button type="button" className="secondary" aria-expanded={activeEvidence===row.ordinal}
            aria-label={'试验 '+row.ordinal+' 的评分证据'} onClick={()=>openEvidence(activeEvidence===row.ordinal?null:row.ordinal)}>
            {activeEvidence===row.ordinal?'收起证据':'查看评分证据'}</button>}
        </td>
        <td>{delivery[row.delivery]}</td>
        {differences&&<td>{differences[row.ordinal-1]!.length?
          differences[row.ordinal-1]!.map(line=><div key={line}>{line}</div>):'一致'}</td>}
        {traceCount>0&&<td>{row.trace?<button type="button" className="secondary" aria-expanded={activeTrace===row.ordinal}
          aria-label={'试验 '+row.ordinal+' 的脱敏轨迹'} onClick={()=>openTrace(activeTrace===row.ordinal?null:row.ordinal)}>
          {activeTrace===row.ordinal?'收起轨迹':row.trace.events.length+' 条事件'}</button>:'未选择'}</td>}
        {accounting&&<td><button type="button" className="secondary" aria-expanded={expanded===row.ordinal}
          aria-label={'试验 '+row.ordinal+' 的费用明细'} onClick={()=>expand(expanded===row.ordinal?null:row.ordinal)}>
          {expanded===row.ordinal?'收起':'明细'}</button></td>}
      </tr>
      {activeEvidence===row.ordinal&&<tr><td colSpan={columns}>
        {row.evidence?<Evidence file={row.evidence} label="主评分证据"/>:<p>未选择主评分证据。</p>}
        {row.judgeEvidence?<Evidence file={row.judgeEvidence} label="附加评审证据"/>:
          row.judge&&<p>未选择附加评审证据。</p>}
      </td></tr>}
      {row.trace&&activeTrace===row.ordinal&&<tr><td colSpan={columns}>
        <Timeline ordinal={row.ordinal} trace={row.trace}/>
      </td></tr>}
      {accounting&&expanded===row.ordinal&&<tr><td colSpan={columns}>
        <table aria-label={'试验 '+row.ordinal+' 的执行与评分账单'}>
          <BillHead/>
          <tbody><TrialBill {...accounting.bills[row.ordinal-1]!} currency={accounting.totals.currency}/></tbody>
        </table>
      </td></tr>}
      </Fragment>)}</tbody>
    </table></div>
    <p>清单 SHA-256 · <code>{report.manifest}</code></p>
  </dialog>;
}

const billingIssues={
  run_release:'已有执行尝试，账单却显示执行预留已释放',
  grade_release:'评分结果或用量与已释放的评分预留不符',
  grade_stop:'评分停机记录与费用状态不符',
  judge_usage:'模型评审的输入或输出用量与账单不符',
};

export function LocalReportReader() {
  const [snapshot,show]=useState<LocalReport|null>(null);
  const [state,setState]=useState<'idle'|'reading'|'cancelled'|'failed'|'folderFailed'|{issue:string}>('idle');
  async function open(mode?:'folder') {
    const failed=mode==='folder'?'folderFailed':'failed';
    setState('reading');show(null);
    try {
      const result=await window.harniqo.readLocalReport(mode);
      if(!result.ok) {
        setState('ordinal' in result?{issue:'试验 '+result.ordinal+' · '+billingIssues[result.reason]}:failed);
        return;
      }
      show(result.snapshot);
      setState(result.snapshot===null?'cancelled':'idle');
    } catch {setState(failed);}
  }
  return <section className="local-reader" aria-label="离线查看实验">
    <button type="button" disabled={state==='reading'} onClick={()=>open()}>打开本地实验报告</button>
    <button type="button" disabled={state==='reading'} onClick={()=>open('folder')}>打开对账文件夹</button>
    <span role="status">{state==='reading'?'正在读取并核对报告…':
      state==='cancelled'?'已取消选择，未打开报告。':'可单选报告，或同时选中来源报告与固定版本重跑报告。可附带评分证据与轨迹。无需登录，文件仅在本机读取。'}</span>
    {state==='folderFailed'&&<p role="alert">无法核对完整文件夹。请选择导出时生成的子文件夹，保留一份对账报告和全部评分原件的原始文件名。若只查看部分文件，请用「打开本地实验报告」。</p>}
    {typeof state==='object'&&<p role="alert">{state.issue}。请在原实验中核对该项的执行与评分账单，重新导出对账报告。</p>}
    {state==='failed'&&<p role="alert">无法核对所选文件。请选择一份完整的 Harniqo 报告 JSON，或一对固定条件一致的直接来源与重跑报告。每项试验的轨迹、主评分和附加评审证据各限一份。报告、轨迹、评分证据每类最多 64 MiB，轨迹合计最多 25 万条事件。</p>}
    {snapshot&&<Snapshot report={snapshot} close={()=>show(null)}/>}
  </section>;
}
