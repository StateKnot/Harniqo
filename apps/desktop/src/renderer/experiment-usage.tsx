import {useEffect,useState} from 'react';
import type {UsageTotals} from '@harniqo/client/experiment-reader';
import type {CandidateCosts} from '@harniqo/client/experiment-ledger';
import type {ExperimentManifest,ExperimentTrialUsage,ExperimentUsage} from '@harniqo/client/runtime';

const labels:Record<ExperimentTrialUsage['billing'],string>={
  no_run:'未生成运行',unpriced:'未设置金额策略',reserved:'已预留',awaiting_bill:'待结算',released:'已释放',settled:'已结算',
};
const money=(value:string|null,currency:string|null)=>value===null||!currency?'未知':value+' '+currency;

export function BillHead() {
  return <thead><tr><th>序号</th><th>执行账单</th><th>执行预留</th><th>执行已结算</th><th>执行与评分明细</th></tr></thead>;
}

export function TrialBill({item,currency,grades}:{item:ExperimentTrialUsage;currency:string|null;grades:ExperimentUsage['grading']['items']}) {
  const {run_id,settlement_id,amount,previous_amount,held,billing,attempts}=item;
  return <tr>
    <td>{item.ordinal}</td><td>{labels[billing]}</td>
    <td>{held===null?'—':money(held,currency)}</td>
    <td>{billing==='no_run'||billing==='released'?'—':money(amount,currency)}
      {previous_amount!==null&&<div>更正前 {money(previous_amount,currency)}</div>}</td>
    <td>{run_id?<details><summary>{attempts.length} 次尝试</summary>
      <p>Run {run_id}</p>
      {settlement_id&&<p>账单 {settlement_id}</p>}
      {attempts.map(a=><div key={a.attempt_id}>
        <strong>{a.retry?'重试':'首次'} · {a.attempt_id}</strong>
        <p>输入 {a.input_tokens??'未知'} · 输出 {a.output_tokens??'未知'} · 总计 {a.total_tokens??'未知'} token</p>
        <p>环境占用 {a.environment_ms===null?'未确认':a.environment_ms+' 毫秒'}</p>
        <p>结算 · 模型 {money(a.model,currency)} · 环境 {money(a.environment,currency)}</p>
        {a.estimate&&<p>估算 · 模型 {money(a.estimate.model,a.estimate.currency)} · 环境 {money(a.estimate.environment,a.estimate.currency)}
          <br/>价格版本 {a.estimate.price_version}</p>}
      </div>)}
    </details>:'—'}
    {grades.map(g=><details key={String(g.judge)}>
      <summary>{g.judge?'模型评审':'客观评分'} · {labels[g.billing]} {g.amount!==null?money(g.amount,currency):''}</summary>
      {g.verification_id&&<p>评分 ID · {g.verification_id}</p>}
      {g.held!==null&&<p>预留 {money(g.held,currency)}</p>}
      {g.settlement_id&&<p>账单 {g.settlement_id}</p>}
      {g.billing!=='released'&&<>
        {g.judge&&<p>输入 {g.input_tokens??'未知'} · 输出 {g.output_tokens??'未知'} token</p>}
        <p>结算 · {g.judge&&'模型 '+money(g.model,currency)+' · '}环境 {money(g.environment,currency)}</p>
      </>}
      {g.previous_amount!==null&&<p>更正前 {money(g.previous_amount,currency)}</p>}
    </details>)}</td>
  </tr>;
}

export function Summary({page,maxSpend}:{page:UsageTotals;maxSpend:string|null}) {
  const {currency,billing:b,usage:u,grading:g}=page;
  const known=(value:string|null,n:number)=>(value??'未知')+'（'+n+'/'+u.attempts+' 次有记录）';
  return <>
    <p>更新于 {new Date(page.as_of).toLocaleString()} · 计划 {page.planned} 项 · 已受理 {page.admitted} 项 · 尝试 {u.attempts} 次，含重试 {u.retries} 次</p>
    <p><strong>执行及评分已结算合计 {money(g.combined_amount,currency)}</strong> · 合计预留 {g.combined_held===null?'无':money(g.combined_held,currency)}</p>
    <p><strong>执行已结算 {b.settled} 项 · {money(b.amount,currency)}</strong>（模型 {money(b.model,currency)} · 环境 {money(b.environment,currency)}）
      · 含更正 {b.corrected} 项</p>
    <p>预留中 {b.reserved} 项 · 待结算 {b.awaiting_bill} 项 · 已释放 {b.released} 项 · 未设置金额策略 {b.unpriced} 项</p>
    {currency&&<p>当前占用 {b.held===null?'无':money(b.held,currency)}
      {b.pending_hold!==null&&'，其中待结算预留 '+money(b.pending_hold,currency)}
      {maxSpend!==null&&' · 实验上限 '+money(maxSpend,currency)}</p>}
    <p><strong>评分已结算 {g.settled} 项 · {money(g.amount,currency)}</strong>（模型 {money(g.model,currency)} · 环境 {money(g.environment,currency)}） · 含更正 {g.corrected} 项</p>
    <p>评分预留中 {g.reserved} 项 · 待结算 {g.awaiting_bill} 项 · 已释放 {g.released} 项 · 未定价 {g.unpriced} 项
      {g.held!==null&&' · 占用 '+money(g.held,currency)}</p>
    {b.over_limit&&<p role="alert">已结算与预留合计超过实验金额上限。</p>}
    <p>输入 {known(u.input_tokens,u.inputs_known)} · 输出 {known(u.output_tokens,u.outputs_known)} · 总 token {known(u.total_tokens,u.tokens_known)}</p>
    <p>环境占用（毫秒） {known(u.environment_ms,u.duration_known)}</p>
    {page.estimates.map(e=><p key={e.currency}>未结算估算 · 模型 {money(e.model,e.currency)}（{e.models} 次）
      · 环境 {money(e.environment,e.currency)}（{e.environments} 次）</p>)}
    <p>合计只含已对账的最新金额，待结算和未知费用未计入。执行估算和预留单列。存储按项目结算，未分摊到实验。</p>
  </>;
}

export function CandidateBilling({page,plan,projectId,denied,errorMessage,showTrials}:{
  page:ExperimentUsage;plan:ExperimentManifest;projectId:string;denied:()=>void;
  errorMessage:(code:string)=>string;showTrials:(index:number)=>void;
}) {
  const [costs,setCosts]=useState<CandidateCosts[]>();
  const [busy,setBusy]=useState(false);
  const [error,fail]=useState('');
  const amount=(value:string|null)=>money(value,page.currency);
  async function check() {
    setBusy(true);fail('');setCosts(undefined);
    try {
      const result=await window.harniqo.experiment({action:'candidateCosts',projectId,id:page.experiment_id,
        sha256:page.sha256,asOf:page.as_of});
      if(!result.ok) {
        if(result.error==='access_denied'||result.error==='sign_in_required') {denied();return;}
        if(result.error==='history_not_found') fail('报告已清理或当前账号无权读取费用。');
        else if(['cursor_expired','invalid_workbench_input','invalid_workbench_response'].includes(result.error))
          fail('账单与当前报告不一致，未显示候选费用。请刷新实验报告。');
        else fail(errorMessage(result.error));
      } else if('costs' in result&&result.costs.length===plan.candidates.length) setCosts(result.costs);
      else throw Error();
    } catch {fail('未取得完整账单，请重试。');}
    finally {setBusy(false);}
  }
  return <section aria-label="候选费用核对">
    <button type="button" disabled={busy} onClick={()=>void check()}>{costs?'重新核对各候选费用':'核对各候选费用'}</button>
    {busy&&<p role="status">正在核对全部 {page.planned} 项试验的执行与评分账单…</p>}
    {error&&<p role="alert">{error}</p>}
    {costs&&<>
      <p role="status">已核对全部 {page.planned} 项试验。合计只含已结算费用，重试已计入执行费用。存储按项目另计。</p>
      <table aria-label="各候选费用">
        <thead><tr><th>候选</th><th>已结算合计</th><th>已结算明细</th><th>其他账单</th></tr></thead>
        <tbody>{costs.map((c,i)=><tr key={i}>
          <th scope="row">{i+1} · <bdi>{plan.candidates[i]!.pin?.name??plan.candidates[i]!.deployment_id}</bdi><br/>
            <button type="button" onClick={()=>showTrials(i+1)}>查看候选 {i+1} 的试验</button></th>
          {!c.admitted?<td colSpan={3}>未受理</td>:<>
            <td><strong>{c.settled?amount(c.amount):'暂无结算'}</strong><br/>已受理 {c.admitted} 项 · 已结算 {c.settled} 笔</td>
            <td>模型 {amount(c.model)} · 环境 {amount(c.environment)}
              {c.retry!==null&&<div>其中重试 {amount(c.retry)}</div>}
              <div>评分 {amount(c.grading)}</div></td>
            <td>未结算 {c.pending} 笔{c.held!==null&&' · 预留 '+amount(c.held)}
              <div>未定价 {c.unpriced} 笔 · 已释放 {c.released} 笔</div></td>
          </>}
        </tr>)}</tbody>
      </table>
    </>}
  </section>;
}

export function UsagePanel({plan,projectId,errorMessage,denied}:{plan:ExperimentManifest;projectId:string;
  errorMessage:(code:string)=>string;denied:()=>void}) {
  const [page,setPage]=useState<ExperimentUsage>();
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [after,setAfter]=useState(0);
  const id=plan.draft.experiment_id;
  useEffect(()=>{setPage(undefined);setAfter(0);setError('');},[id,projectId]);
  async function load(position:number) {
    setBusy(true);setError('');setAfter(position);setPage(undefined);
    try {
      const result=await window.harniqo.experiment({action:'usage',projectId,id,after:position});
      if(!result.ok) {
        if(result.error==='access_denied'||result.error==='sign_in_required') {denied();return;}
        if(result.error==='invalid_workbench_response') {
          setError('试验 '+(position+1)+'–'+Math.min(position+30,plan.trials.length)+' 的费用未通过核对，已隐藏本页账单。');
        } else setError(result.error==='history_not_found'?'费用明细不可用。查看他人实验的费用需要团队共享和项目读取权限。':errorMessage(result.error));
      } else if('usage' in result) {
        setPage(result.usage);
      } else throw Error();
    } catch {setError('未取得实验用量，请重试。');}
    finally {setBusy(false);}
  }
  return <section className="experiment-usage">
    <div className="actions">
      <button disabled={busy} type="button" onClick={()=>void load(after)}>{error?'重新核对费用':page?'刷新费用':'查看实验用量与费用'}</button>
      {page&&<button type="button" disabled={busy} onClick={()=>{setPage(undefined);setAfter(0);}}>收起费用</button>}
    </div>
    {busy&&<p role="status">正在核对账单…</p>}
    {error&&<p role="alert">{error}</p>}
    {page&&<>
      <Summary page={page} maxSpend={plan.draft.max_spend}/>
      <div className="actions">
        <button disabled={busy||!after} type="button" onClick={()=>void load(after-30)}>上一页费用</button>
        <span>试验 {after+1}–{after+page.items.length} / {page.planned}</span>
        <button disabled={busy||after+30>=page.planned} type="button" onClick={()=>void load(after+30)}>下一页费用</button>
      </div>
      <table aria-label="实验执行与评分账单"><BillHead/>
        <tbody>{page.items.map(item=><TrialBill key={item.ordinal} item={item} currency={page.currency} grades={page.grading.items.filter(g=>g.ordinal===item.ordinal)}/>)}</tbody></table>
    </>}
  </section>;
}
