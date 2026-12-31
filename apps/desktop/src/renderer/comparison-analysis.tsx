import {useReportRemoved} from './report-removal';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Comparison,ComparisonAnalysis,ComparisonCost,ComparisonMeasurement,ComparisonProgress,
  ComparisonReview,ComparisonReviewDraft } from '@harniqo/client/runtime';

type Item=ComparisonProgress['items'][number];
type Context={saved:Comparison;deploymentId:string;errorMessage:(code:string)=>string;denied:()=>void};
const terminal=(item:Item)=>['succeeded','failed','cancelled'].includes(item.state);
const billing={reserved:'已预留，待结算',awaiting_bill:'等待账单',released:'预留已释放',settled:'已对账'};
const time=(ms:number|null)=>ms===null?'未知':ms<1000?ms+' ms':(ms/1000).toFixed(3)+' 秒';

function Cost({cost}:{cost:ComparisonCost}) {
  if(cost.precision==='unknown') return <>未知</>;
  return <>{cost.precision==='actual'?'已对账':'估算'} <bdi>{cost.amount} {cost.currency}</bdi></>;
}

type MeasurementsByCandidate=(ComparisonMeasurement|undefined)[];

// ComparisonCost allows twelve fractional digits. Keep all of them, even
// when the integer part already exceeds Number.MAX_SAFE_INTEGER.
function Subtotals({measurements}:{measurements:MeasurementsByCandidate}) {
  const totals=new Map<string,bigint>();
  let unknown=0,missing=0,unassigned=0;
  for(const metric of measurements) {
    if(!metric) {missing++;continue;}
    if(!metric.run_id) {unassigned++;continue;}
    for(const cost of [metric.model_cost,metric.environment_cost]) {
      if(cost.precision==='unknown') {unknown++;continue;}
      const key=cost.precision+'/'+cost.currency;
      const [whole,part='']=cost.amount.split('.');
      const units=BigInt(whole+part.padEnd(12,'0'));
      totals.set(key,(totals.get(key)??0n)+units);
    }
  }
  return <div className="comparison-subtotals" aria-label="已知费用小计">
    <strong>模型与环境费用小计</strong>
    {[...totals].map(([key,units])=>{
      const [precision,currency]=key.split('/');
      const digits=units.toString().padStart(13,'0');
      const amount=(digits.slice(0,-12)+'.'+digits.slice(-12)).replace(/\.?0+$/,'');
      return <span key={key}>{precision==='actual'?'已对账':'估算'} <bdi>{amount} {currency}</bdi></span>;
    })}
    {unknown>0 && <span>{unknown} 项费用未知，未计入</span>}
    {unassigned>0 && <span>{unassigned} 个候选未分配运行</span>}
    {missing>0 && <span>{missing} 个候选暂无最新指标，未计入</span>}
  </div>;
}

export function ComparisonOverview({saved,items,measurements,names,jump,updates}:{
  saved:Comparison;items:Item[];measurements:MeasurementsByCandidate;
  names:Record<Item['state'],string>;jump:(i:number)=>void;updates:ReactNode;
}) {
  return <section aria-label="候选概览" className="comparison-overview">
    <div className="comparison-heading">
      <h4>已结束 {items.filter(terminal).length} / {items.length}</h4>
      {updates}
    </div>
    <div className="comparison-scroll" tabIndex={0} aria-label="候选指标表">
      <table>
        <thead><tr><th scope="col">候选</th><th scope="col">状态</th><th scope="col">执行耗时</th>
          <th scope="col">模型费用</th><th scope="col">环境费用</th></tr></thead>
        <tbody>{items.map((item,i)=>{
          const candidate=saved.plan.candidates[i]!;
          const metric=measurements[i];
          return <tr key={item.root_id}>
            <th scope="row"><button type="button" onClick={()=>jump(i)} aria-label={'查看候选 '+(i+1)+' '+candidate.name}>
              {i+1}. <bdi>{candidate.name}</bdi></button><small><bdi>{candidate.harness} · 计划 {candidate.model}</bdi></small></th>
            <td>{names[item.state]}</td>
            {!item.run_id?<td colSpan={3}>未分配运行</td>:metric?<><td>{time(metric.execution_ms)}</td>
              <td><Cost cost={metric.model_cost}/></td><td><Cost cost={metric.environment_cost}/></td></>
              :<td colSpan={3}>暂无最新指标</td>}
          </tr>;
        })}</tbody>
      </table>
    </div>
    <Subtotals measurements={measurements}/>
  </section>;
}

export function Measurements({metric:m}:{metric:ComparisonMeasurement}) {
  const phases=[['等待','waiting',m.wait_ms],['启动','starting',m.startup_ms],['执行','executing',m.execution_ms]] as const;
  return <section aria-label="候选指标" className="comparison-metrics">
    <dl>{phases.map(([label,phase,value])=><div key={phase}><dt>{label}</dt>
      <dd>{time(value)}{m.active_phase===phase?' · 进行中':''}</dd></div>)}
      <div><dt>模型费用</dt><dd><Cost cost={m.model_cost}/></dd></div>
      <div><dt>环境费用</dt><dd><Cost cost={m.environment_cost}/></dd></div>
      <div><dt>环境占用</dt><dd>{time(m.environment_ms)}</dd></div>
    </dl>
    {m.billing && <p>{billing[m.billing]}</p>}
    <p>总计 {m.total_tokens??'未知'} · 输入 {m.input_tokens??'未知'} · 输出 {m.output_tokens??'未知'} tokens</p>
    <p>工具事件 · 开始 {m.tool_starts??'未知'} · 完成 {m.tool_completions??'未知'} · 失败 {m.tool_failures??'未知'}</p>
    {m.events_pruned && <small>事件已裁剪，仅统计保留部分。</small>}
    <p>人工干预 · 审批决定 {m.decisions??'未知'} · 补充回答 {m.answers??'未知'}</p>
    {(m.model_cost.precision!=='unknown'||m.environment_cost.precision!=='unknown') &&
      <details><summary>费用依据</summary>{([['模型',m.model_cost],['环境',m.environment_cost]] as const)
        .map(([name,cost])=>cost.precision!=='unknown' && <p key={name}>{name} · {cost.precision==='actual'
          ? '对账单 '+cost.settlement_id : '单价版本 '+cost.price_version}</p>)}</details>}
  </section>;
}

export function useComparisonAnalysis({saved,deploymentId,errorMessage,denied}:Context,progress?:ComparisonProgress) {
  const [choice,setChoice]=useState<string>();
  const [loaded,setAnalysis]=useState<{analysis:ComparisonAnalysis;items:Item[]}>();
  const removed=useReportRemoved('comparison',saved.id);
  const analysis=removed?undefined:loaded?.analysis;
  // The progress and measurement endpoints can finish in either order.
  // Keep unaffected peers visible while a changed candidate catches up.
  const measurements=progress?.items.map((item,i)=>{
    const metric=analysis?.metrics[i];
    if(!metric || metric.root_id!==item.root_id || metric.run_id!==item.run_id ||
      metric.attempt_id!==item.attempt_id || loaded?.items[i]?.state!==item.state ||
      (terminal(item) && metric.active_phase!==null)) return undefined;
    return metric;
  })??[];
  const [issue,setIssue]=useState('');
  const [cursor,setCursor]=useState<string|null>(null);
  const [version,refresh]=useState(0);
  const {id}=saved;
  const signature=progress?.items.map(i=>[i.root_id,i.run_id,i.attempt_id,i.state].join('/')).join(',');
  const active=progress?.items.some(item=>!terminal(item));
  const reload=(next:string|null)=>{setCursor(next);refresh(v=>v+1);};
  useEffect(()=>{
    if(!signature||removed||!progress) return;
    const items=progress.items;
    let live=true,timer:number|undefined,loading=false;
    async function read(){
      if(loading||!live) return;
      loading=true;
      window.clearTimeout(timer);
      let again=active;
      try {
        const res=await window.harniqo.comparison(deploymentId,{action:'analysis',id,cursor});
        if(!live) return;
        if(!res.ok) {
          if(res.error==='history_not_found') {
            setAnalysis(undefined);
            setIssue('比较报告已清理或不可读取。');
            live=false;
            return;
          }
          if(['access_denied','sign_in_required'].includes(res.error)) {
            live=false;
            denied();
            return;
          }
          setIssue(errorMessage(res.error));
          again=true;
        } else if('analysis' in res) {
          setAnalysis({analysis:res.analysis,items});
          setIssue('');
        }
      } catch { if(live) {setIssue('指标读取中断。');again=true;} }
      finally {
        loading=false;
        if(live && again) timer=window.setTimeout(()=>void read(),8000);
      }
    }
    void read();
    window.addEventListener('online',read);
    return ()=>{live=false;window.clearTimeout(timer);window.removeEventListener('online',read);};
  },[id,deploymentId,signature,version,cursor,active,removed]);

  const history=signature && <section className="comparison-reviews" aria-label="标注与选择记录">
    <h4>标注与选择记录</h4>
    {removed&&<p role="status">比较报告和人工标注已清理。</p>}
    {!removed&&issue&&<p role="alert">{issue}{analysis&&' 已显示的指标和记录可能过期。'}</p>}
    {analysis && <>
      <small>指标更新于 {new Date(analysis.measured_at).toLocaleString()} · 仅适用于本次任务与配置</small>
      <details><summary>如何计算指标</summary>
        <p>等待从对比入队算至取得独占工作区，含工作区准备。启动从取得工作区算至原生运行开始。执行计至结束，包含审批与补充输入的等待时间。</p>
        <p>工具只统计已观测事件。人工干预按已提交的决定和回答计数。环境按独占至释放的时间计量。估算使用受理时冻结的单价，预留金额不计入费用，后续对账可更新失败和取消任务的金额。</p>
      </details>
      {!analysis.items.length && <p>尚无标注或选择。</p>}
      {analysis.items.map(({id,review,author_id,created_at})=><article key={id}>
        <strong>{review.kind==='choice'?'选择':'标注'} · <bdi>{saved.plan.candidates.find(c=>c.session_id===review.root_id)?.name}</bdi></strong>
        <p>适用任务 · <bdi>{review.task_scope}</bdi></p><p className="comparison-prompt"><bdi>{review.reason}</bdi></p>
        <small>{new Date(created_at).toLocaleString()} · 提交人 {author_id}</small>
        <details><summary>核对来源</summary><p>记录 {id} · 候选 {review.root_id} · 运行 {review.run_id??'记录时尚未分配'}</p>
          <p>快照 {review.snapshot_sha256}</p></details>
      </article>)}
      {analysis.next_cursor && <button type="button" onClick={()=>reload(analysis.next_cursor)}>更早记录</button>}
    </>}
    <button type="button" onClick={()=>reload(null)}>刷新指标与最新记录</button>
  </section>;
  const notice=removed?'比较报告已清理。':issue+(issue && analysis?' 已显示的指标和记录可能过期。':'');
  const updates=<>{analysis && <small>指标更新于 {new Date(analysis.measured_at).toLocaleString()}</small>}
    {!removed && <button type="button" onClick={()=>reload(cursor)}>刷新费用与指标</button>}
    {notice && <span role="status">{notice}</span>}
  </>;
  function savedReview(receipt?:ComparisonReview) {
    if(receipt?.review.kind==='choice') setChoice(receipt.review.root_id);
    reload(null);
  }
  return {analysis,measurements,updates,history,savedReview,choice:analysis?choice:undefined};
}

export function ReviewEditor({saved,deploymentId,errorMessage,item,savedReview}:Context & {item:Item;savedReview:(receipt?:ComparisonReview)=>void}) {
  const [scope,setScope]=useState('');
  const [reason,setReason]=useState('');
  const [issue,setIssue]=useState('');
  const [notice,setNotice]=useState('');
  const [busy,setBusy]=useState(false);
  const pending=useRef<{signature:string;key:string}|null>(null);
  async function send(kind:ComparisonReviewDraft['kind']) {
    if(busy) return;
    const body={kind,root_id:item.root_id,run_id:item.run_id,snapshot_sha256:saved.plan.snapshot_sha256,
      task_scope:scope.trim(),reason:reason.trim()};
    const signature=JSON.stringify(body);
    if(pending.current?.signature!==signature) pending.current={signature,key:crypto.randomUUID()};
    setBusy(true);setIssue('');setNotice('');
    try {
      const res=await window.harniqo.comparison(deploymentId,{action:'review',id:saved.id,body,key:pending.current.key});
      if(!res.ok) {
        setIssue(errorMessage(res.error));
        if(res.error==='access_denied'||res.error==='sign_in_required') savedReview();
      } else if('receipt' in res) {
        pending.current=null;
        setReason('');
        setNotice(kind==='choice'?'已保存本次选择。':'已保存标注。');
        savedReview(res.receipt);
      }
    } catch {setIssue('尚未确认保存结果。保持内容不变并重试。');}
    finally {setBusy(false);}
  }
  const disabled=busy||!reason.trim()||!scope.trim();
  return <details className="comparison-editor">
    <summary>标注或选择此候选</summary>
    <p>记录对项目成员可见，仅用于这类任务，不会更改默认配置。</p>
    <label>适用任务<input value={scope} disabled={busy} maxLength={256} placeholder="例如，月度报表核对"
      onChange={e=>{setScope(e.currentTarget.value);setNotice('');}}/></label>
    <label>标注或选择理由<textarea rows={3} value={reason} disabled={busy} maxLength={2048}
      onChange={e=>{setReason(e.currentTarget.value);setNotice('');}}/></label>
    <button type="button" disabled={disabled} onClick={()=>void send('note')}>保存标注</button>
    {item.run_id && terminal(item) && <button type="button" disabled={disabled} onClick={()=>void send('choice')}>选择此候选</button>}
    {busy && <p role="status">正在保存…</p>}
    {notice && <p role="status">{notice}</p>}
    {issue && <p role="alert">{issue}</p>}
  </details>;
}
