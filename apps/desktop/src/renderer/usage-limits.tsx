import {useEffect,useState,type FormEvent} from 'react';
import type {UsageLimits,UsageLimitsChange} from '@harniqo/client/runtime';

const bytes=(value:string)=>BigInt(value).toLocaleString('zh-CN')+' B';
const when=(value:string)=>new Date(value).toLocaleString('zh-CN');
type Scope='organization'|'project';
const names={organization:'组织',project:'项目'};

function Summary({limits,scope}:{limits:UsageLimits;scope:Scope}) {
  const target=limits[scope];
  if(!target) return null;
  const funds=target.money;
  const statement=scope==='project'?limits.project.money:null;
  // The account counter can drift. Pair the ledger amount with the ledger count.
  const pending=statement?BigInt(statement.awaiting_bills)-BigInt(statement.count_delta):0n;
  const exhausted=target.storage_limit!==null && BigInt(target.storage_used)>=BigInt(target.storage_limit);
  return <section aria-label={names[scope]+'配额'}>
    <h4>{names[scope]}用量</h4>
    <dl className="admission-facts">
      <div><dt>已受理</dt><dd>{target.admitted_runs} / {target.run_limit} 次</dd></div>
      <div><dt>并发占用</dt><dd>{target.active_reservations} / {target.concurrent_limit}</dd></div>
      <div><dt>文件存储</dt><dd>{bytes(target.storage_used)} / {target.storage_limit===null?'未设上限':bytes(target.storage_limit)}</dd></div>
    </dl>
    {exhausted&&<p role="status">{names[scope]}文件存储已满。删除确认后释放空间。</p>}
    {funds?<><h5>资金 · {funds.currency}</h5>
      <dl className="admission-facts">
        <div><dt>限额</dt><dd>{funds.amount_limit}</dd></div>
        <div><dt>预留合计</dt><dd>{funds.held}</dd></div>
        <div><dt>已结算</dt><dd>{funds.settled}</dd></div>
        <div><dt>可用余额</dt><dd>{funds.available}</dd></div>
      </dl>
      {funds.available.startsWith('-')&&<p role="alert">已超出{names[scope]}资金限额，新增预留将被拒绝。</p>}
    </>:<p>尚未设置{names[scope]}资金限额。</p>}
    {scope==='organization'&&limits.organization?.currencies.map(row=>
      <p key={row.currency}>{row.currency} · 已预留 {row.held}，其中待结算 {row.pending_hold}（{row.awaiting_bills} 笔），已结算 {row.settled}</p>)}
    {statement&&<>
      <p>运行预留 {statement.per_run_hold} / 次，评分预留 {statement.per_verification_hold??'未配置'} / 次。</p>
      <p>在途预留 {statement.reserved}，待结算 {statement.pending_hold}（{pending.toString()} 笔）。</p>
      {statement.settled_count==='0'?<p>尚未收到账单，实际费用未知。</p>:<>
        <h5>已导入账单 · {statement.settled_count} 笔，含 {statement.corrected_count} 笔更正</h5>
        <dl className="admission-facts">
          <div><dt>模型</dt><dd>{statement.model}</dd></div>
          <div><dt>执行环境</dt><dd>{statement.environment}</dd></div>
          <div><dt>存储</dt><dd>{statement.storage??'尚无账单'}</dd></div>
          <div><dt>评分</dt><dd>{statement.grading}</dd></div>
          <div><dt>合计</dt><dd>{statement.billed}</dd></div>
        </dl>
        <p>其中重试 {statement.retry_included}，已计入模型与执行环境。</p>
        {pending>0n&&<p>待结费用未计入合计。</p>}
      </>}
      {statement.alerts.includes('account_mismatch')&&<p role="alert">账户与账本不一致。账户待结 {statement.awaiting_bills} 笔，预留差额 {statement.held_delta}，结算差额 {statement.settled_delta}，待结笔数差 {statement.count_delta}。</p>}
      {statement.alerts.includes('charge_mismatch')&&<p role="alert">费用明细与账单不一致，请核查原始凭证。</p>}
      {statement.alerts.includes('unpriced_activity')&&<p role="status">未定价的运行 {statement.unpriced_runs} 次、评分 {statement.unpriced_grades} 次，费用未知。</p>}
    </>}
  </section>;
}

function EditLimits({limits,scope,save,busy,cancel}:{limits:UsageLimits;scope:Scope;
    save:(body:UsageLimitsChange)=>void;busy:boolean;cancel:()=>void}) {
  const [price,setPrice]=useState(false);
  const current=limits[scope]!;
  const project=limits.project.money;
  const unit=current.money?.currency??limits.organization?.money?.currency;
  function submit(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form=new FormData(event.currentTarget);
    const field=(key:string)=>String(form.get(key)??'').trim();
    const values={revision:current.revision,run_limit:Number(field('runs')),concurrent_limit:Number(field('parallel')),
      storage_limit:field('storage')||null,reason:field('reason')};
    const money={currency:field('currency'),amount_limit:field('amount')};
    save(scope==='organization'?{...values,scope,money:price?money:null}:{...values,scope,
      money:price?{...money,previous_revision_id:project?.revision_id??null,per_run_hold:field('runHold'),
        per_verification_hold:field('gradeHold')}:null});
  }
  return <form className="limits-form" onSubmit={submit}>
    <fieldset disabled={busy}>
      <legend>调整{names[scope]}配额 · 版本 {current.revision}</legend>
      <label>运行总次数<input type="number" required min={Math.max(1,current.admitted_runs)} max={2147483647} name="runs" defaultValue={current.run_limit}/></label>
      <label>并发上限<input type="number" required min="1" max={2147483647} name="parallel" defaultValue={current.concurrent_limit}/></label>
      <label>文件存储上限（字节，留空取消限制）<input name="storage" inputMode="numeric" pattern="0|[1-9][0-9]{0,17}" defaultValue={current.storage_limit??''}/></label>
      <label><input type="checkbox" checked={price} onChange={e=>setPrice(e.currentTarget.checked)}/> 同时设置资金限额</label>
      {price&&<>
        <label>币种<input name="currency" required pattern="[A-Z]{3}" readOnly={!!unit} defaultValue={unit} placeholder="CNY"/></label>
        <label>资金限额<input name="amount" required inputMode="decimal" defaultValue={current.money?.amount_limit}/></label>
        {scope==='project'?<>
          <label>每次运行预留<input name="runHold" inputMode="decimal" required defaultValue={project?.per_run_hold}/></label>
          <label>每次评分预留<input name="gradeHold" inputMode="decimal" required defaultValue={project?.per_verification_hold??''}/></label>
        </>:<p>启用后，未配置同币种预留的项目将无法下发新指令。</p>}
      </>}
      <label>调整原因<input name="reason" required maxLength={240} placeholder="将写入审计记录"/></label>
      <div className="limits-actions"><button type="submit">保存{names[scope]}配额</button><button type="button" onClick={cancel}>取消调整</button></div>
    </fieldset>
  </form>;
}

export function UsagePanel({deploymentId,onChange}:{deploymentId:string;onChange:()=>void}) {
  const [limits,setLimits]=useState<UsageLimits>();
  const [busy,setBusy]=useState(true);
  const [message,setMessage]=useState('');
  const [edit,setEdit]=useState<Scope>();
  const [refresh,setRefresh]=useState(0);
  useEffect(()=>{
    let alive=true;
    setLimits(undefined);setEdit(undefined);setMessage('');setBusy(true);
    void window.harniqo.usageLimits(deploymentId).then(r=>{
      if(!alive) return;
      if(r.ok) setLimits(r);
      else setMessage(r.error==='access_denied'?'无权查看该项目用量。':r.error==='invalid_workbench_response'
        ?'用量或账单数据无法核对，请刷新后再查看。':'无法读取用量，请检查平台版本和连接。');
    }).catch(()=>{if(alive)setMessage('无法读取用量。');}).finally(()=>{if(alive)setBusy(false);});
    return ()=>{alive=false;};
  },[deploymentId,refresh]);
  async function save(body:UsageLimitsChange) {
    if(busy) return;
    setBusy(true);setMessage('');
    const r=await window.harniqo.usageLimits(deploymentId,{key:crypto.randomUUID(),body})
      .catch(()=>({ok:false,error:'business_unavailable'}) as const);
    setBusy(false);
    if(r.ok) {
      setLimits(r);setEdit(undefined);setMessage('已保存'+names[body.scope]+'配额。');onChange();
    } else if(r.error==='invalid_workbench_input') {
      setMessage('请核对次数、并发、币种和预留金额。金额须为正数，最多 12 位小数。首次定价前须结清在途任务。');
    } else {
      setEdit(undefined);setLimits(undefined);
      setMessage(r.error==='access_denied'?'当前账号没有调整权限。':r.error==='limits_changed'
        ?'配额已被修改，请刷新后重新核对。':'未能确认保存结果，请刷新并核对调整记录。');
    }
  }
  return <div className="usage-panel">
    <div className="workbench-heading"><strong>用量与配额</strong>
      <button type="button" disabled={busy||!!edit} onClick={()=>setRefresh(x=>x+1)}>刷新用量</button>
    </div>
    {busy&&<p role="status">{edit?'正在保存…':'正在读取用量…'}</p>}
    {limits&&<>
      <small>截至 {when(limits.observed_at)} · 文件占用含待清理对象</small>
      <Summary limits={limits} scope="project"/>
      {limits.organization?<Summary limits={limits} scope="organization"/>:<>
        {limits.organization_storage_exhausted&&<p role="status">组织文件存储已满。</p>}
      </>}
      {limits.organization_funds_exhausted&&<p role="status">组织预算不足或项目缺少同币种定价，新指令将被拒绝。</p>}
      <p>金额来自当前账单，最多保留 12 位小数。外部自带密钥的费用可能延迟入账，限额只约束平台新增预留。</p>
      {limits.organization&&<>
        {edit?<EditLimits limits={limits} scope={edit} busy={busy} save={save} cancel={()=>setEdit(undefined)}/>:
          <div className="limits-actions">{(['project','organization'] as const).map(s=>
            <button type="button" key={s} onClick={()=>{setEdit(s);setMessage('');}}>调整{names[s]}配额</button>)}</div>}
        <details><summary>最近调整记录（最多 20 条）</summary>
          {limits.history.length===0?<p>暂无调整记录。</p>:<ol>{limits.history.map(x=>
            <li key={x.scope+x.revision}>{when(x.changed_at)} · {names[x.scope]}版本 {x.revision} · <bdi>{x.reason}</bdi> · 操作者 {x.actor_id}</li>)}</ol>}
        </details>
      </>}
    </>}
    {message&&<p role="status">{message}</p>}
  </div>;
}
