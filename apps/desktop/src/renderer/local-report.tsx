import { Fragment, useEffect, useRef, useState } from 'react';
import type { LocalReport } from '@harniqo/client/experiment-reader';
import { HARNESS_LABELS } from '../shared/interface';
import { CandidateConditions, ResultRates, delivery, grades, labels, primaryGrade } from './result-tables';
import { BillHead, Summary, TrialBill } from './experiment-usage';

const names:Record<string,string>={...HARNESS_LABELS,other:'其他 Harness'};
const purposes={baseline:'正式基线',exploratory:'探索实验',reliability:'可靠性实验'};
const methods={human:'人工评分',exact_text:'文本精确匹配',artifact_sha256:'产物摘要',file:'文件结构',browser:'浏览器',judge:'模型评审',code:'代码测试'};
const duration=(ms:number|null)=>ms===null?'未知':ms+' ms';

function Snapshot({report,close}:{report:LocalReport;close:()=>void}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const [candidate,choose]=useState(0);
  const [offset,page]=useState(0);
  const [expanded,expand]=useState<number|null>(null);
  const {summary,rows,candidates,usage,accounting}=report;
  const move=(next:number)=>{expand(null);page(next);};
  const filtered=candidate?rows.filter(row=>row.candidate===candidate):rows;
  const name=(n:number)=>{
    const pin=candidates[n-1];
    return n+' · '+(pin?names[pin.harness]:'未固定');
  };
  useEffect(()=>{dialog.current?.showModal();},[]);
  return <dialog className="local-report experiment-usage" ref={dialog} aria-labelledby="local-title" onClose={close}>
    <div className="section-heading">
      <h2 id="local-title">{purposes[report.purpose]} · 本地只读报告</h2>
      <button type="button" onClick={()=>dialog.current?.close()}>关闭报告</button>
    </div>
    <p>{new Date(report.asOf).toLocaleString()} · {report.tasks} 项任务 × {candidates.length} 个候选 × {report.repetitions} 次重复 · 重试 {summary.retries} 次</p>
    <p>已核对文件内的清单、执行、评分和汇总{report.hasLedger?'，含逐项账单':'，未附逐项账单'}。文件来源和最新状态需另行核实。</p>
    {candidates.some(p=>p?.stage==='preview')&&<p>包含目录预览版，不能据此认定正式集成已通过验收。</p>}
    {report.purpose==='reliability'&&<p>含故障验收条件，请与自然基线分开查看。</p>}
    <CandidateConditions pins={candidates}/>
    <ResultRates summary={summary} name={name}/>
    <p>执行用量 · {usage.total_tokens??'未知'} token（{usage.tokens_known}/{usage.attempts} 次有记录） · 人工协助 {summary.assisted} 项 · 人审 {summary.reviewed} 项 · 评分冲突 {summary.conflicts} 项</p>
    {accounting?<details>
      <summary>全部试验的费用与用量 · {accounting.totals.grading.combined_amount===null?'暂无结算':'含已结算账单'}</summary>
      <Summary page={accounting.totals} maxSpend={accounting.maxSpend}/>
    </details>:<p>查看每次执行和独立评分的费用，请打开实验结束后导出的对账报告。</p>}
    <div className="actions">
      <label>试验明细 <select value={candidate} onChange={e=>{choose(Number(e.currentTarget.value));move(0);}}>
        <option value={0}>全部候选</option>
        {candidates.map((_,i)=><option key={i} value={i+1}>{name(i+1)}</option>)}
      </select></label>
      <span role="status">第 {offset+1}–{Math.min(offset+20,filtered.length)} 项，共 {filtered.length} 项</span>
      {filtered.length>20&&<>
        <button type="button" disabled={!offset} onClick={()=>move(offset-20)}>上一页</button>
        <button type="button" disabled={offset+20>=filtered.length} onClick={()=>move(offset+20)}>下一页</button>
      </>}
    </div>
    <table aria-label="本地试验明细">
      <thead><tr><th>试验</th><th>候选</th><th>任务 / 重复</th><th>首次 / 最终</th><th>独立评分</th><th>交付</th>{accounting&&<th>账单</th>}</tr></thead>
      <tbody>{filtered.slice(offset,offset+20).map(row=><Fragment key={row.ordinal}><tr>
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
        </td>
        <td>{delivery[row.delivery]}</td>
        {accounting&&<td><button type="button" className="secondary" aria-expanded={expanded===row.ordinal}
          aria-label={'试验 '+row.ordinal+' 的费用明细'} onClick={()=>expand(expanded===row.ordinal?null:row.ordinal)}>
          {expanded===row.ordinal?'收起':'明细'}</button></td>}
      </tr>
      {accounting&&expanded===row.ordinal&&<tr><td colSpan={7}>
        <table aria-label={'试验 '+row.ordinal+' 的执行与评分账单'}>
          <BillHead/>
          <tbody><TrialBill {...accounting.bills[row.ordinal-1]!} currency={accounting.totals.currency}/></tbody>
        </table>
      </td></tr>}
      </Fragment>)}</tbody>
    </table>
    <p>清单 SHA-256 · <code>{report.manifest}</code></p>
  </dialog>;
}

export function LocalReportReader() {
  const [snapshot,show]=useState<LocalReport|null>(null);
  const [busy,setBusy]=useState(false);
  const [failed,setFailed]=useState(false);
  async function open() {
    setBusy(true);setFailed(false);
    try {
      const result=await window.harniqo.readLocalReport();
      if(result.ok) show(result.snapshot);
      else setFailed(true);
    } catch {setFailed(true);}
    finally {setBusy(false);}
  }
  return <section className="local-reader" aria-label="离线查看实验">
    <button type="button" disabled={busy} onClick={open}>打开本地实验报告</button>
    <span role="status">{busy?'正在读取并核对报告…':'选择导出的清单与报告或对账报告，无需登录，文件仅在本机读取。'}</span>
    {failed&&<p role="alert">无法核对文件。请使用完整的 Harniqo 实验报告 JSON（最大 64 MiB），单独的轨迹或评分文件无法打开。</p>}
    {snapshot&&<Snapshot report={snapshot} close={()=>show(null)}/>}
  </section>;
}
