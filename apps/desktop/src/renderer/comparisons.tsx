import { useState } from 'react';
import type { Comparison, ComparisonPage, ComparisonPlan } from '@harniqo/client/runtime';
import { HARNESS_LABELS, type ComparisonAction, type HarnessDeployment, type SelectedFile } from '../shared/interface';

const reasons: Record<string,string> = {
  budget:'项目预算或并发上限不足。请减少候选或降低并发。',
  capability:'候选无法满足已发布的能力要求。',
  files:'有候选无法读取输入文件。',
  approval:'有候选无法执行所需的工具审批。',
  conditions:'固定条件不一致。请移除不匹配的候选，或明确改为比较完整配置组合。',
  delegation:'委派组合只能参与完整配置比较。',
};
const labels: Record<string,string> = {
  model:'模型', endpoint_ref:'模型端点', parameters_sha256:'推理参数', profile:'执行方式',
  environment_sha256:'环境', network_sha256:'网络', limits:'资源', memory_policy:'记忆',
  tool_policy:'工具权限', skills:'技能', mcp:'MCP', approval_enabled:'审批',
  required_capabilities:'必需能力', disabled_by_policy:'策略禁用项', integration_mode:'接入方式',
  capabilities:'可用能力', stop_guarantee:'停止保证',
};
const modes = {managed_native:'受管原生',external_native:'外接原生',delegated_composition:'委派组合'};

function Snapshot({plan}:{plan:ComparisonPlan}) {
  const {draft, budget, files} = plan;
  return <section aria-label="对比快照">
    <h3>{draft.mode==='harness'?'固定条件比较 Harness':'比较完整配置组合'}</h3>
    <p className="comparison-prompt"><bdi>{draft.prompt}</bdi></p>
    <p>{files.length ? files.map(f=>f.filename).join('、') : '无附件'} · 初始记忆为空 · {draft.require_approval?'要求工具审批':'沿用部署审批策略'}</p>
    <p>计划运行 {budget.planned_runs} 次，项目上限 {budget.run_limit} 次 · 并发 {draft.concurrency} / {budget.concurrent_limit}
      {budget.spend ? ` · 计划预留 ${budget.spend.planned_hold} / ${budget.spend.amount_limit} ${budget.spend.currency}` : ' · 未设置金额预算'}</p>
    {plan.differences.length>0 && <p>条件差异 · {plan.differences.map(k=>labels[k]??k).join('、')}</p>}
    {plan.blockers.map(k=><p key={k} role="alert">{reasons[k]??'该配置无法保存。'}</p>)}
    <div className="comparison-grid">{plan.candidates.map(c=><article key={c.session_id}>
      <strong><bdi>{c.name}</bdi> · {modes[c.integration_mode]}</strong>
      <p>{c.harness} {c.harness_version} · {c.stage} · {c.profile}</p>
      <p>{c.model} · {c.endpoint_ref}</p>
      <p>{c.limits.vcpus} vCPU · {c.limits.memory_mib} MiB 内存 · {c.limits.wall_time_seconds} 秒</p>
      <p>{c.memory_policy==='workspace'?'工作区记忆':'记忆关闭'} · {c.approval_enabled?'已启用审批':'未启用审批'}</p>
      <p>环境 {c.environment_sha256.slice(0,12)} · 参数 {c.parameters_sha256.slice(0,12)}</p>
      <details><summary>版本、资源与权限</summary><pre>{JSON.stringify(c,null,2)}</pre></details>
    </article>)}</div>
    <details><summary>核对输入与预算</summary><pre>{JSON.stringify({
      input_sha256:plan.input_sha256,files,budget,snapshot_sha256:plan.snapshot_sha256,
    },null,2)}</pre></details>
  </section>;
}

type Props = {
  target:HarnessDeployment; targets:HarnessDeployment[]; prompt:string; files:SelectedFile[];
  disabled:boolean; errorMessage:(code:string)=>string;
};

export function ComparisonPanel({target,targets,prompt,files,disabled,errorMessage}:Props) {
  const [selected,setSelected]=useState<string[]>([]);
  const [combination,setCombination]=useState(false);
  const [approval,setApproval]=useState(false);
  const [limit,setLimit]=useState(1);
  const [busy,setBusy]=useState(false);
  const [issue,setIssue]=useState('');
  const [preview,setPreview]=useState<{signature:string;plan:ComparisonPlan;key:string}>();
  const [saved,setSaved]=useState<Comparison>();
  const [page,setPage]=useState<ComparisonPage>();
  const options=targets.filter(t=>t.projectId===target.projectId && t.id!==target.id);
  const others=selected.filter(id=>options.some(t=>t.sessionId===id));
  const sessions=[target.sessionId,...others];
  const concurrency=Math.min(limit,sessions.length);
  const handles=files.map(f=>f.handle);
  const signature=JSON.stringify([sessions,combination,approval,concurrency,prompt,handles]);
  const current=preview?.signature===signature ? preview : undefined;
  const blocked=busy || disabled;
  async function act(action:ComparisonAction) {
    if (busy) return;
    setBusy(true);
    setIssue('');
    if (action.action==='preview') { setPreview(undefined); setSaved(undefined); }
    try {
      const result=await window.harniqo.comparison(target.id,action);
      if (!result.ok) {
        setIssue(errorMessage(result.error));
        if(result.error==='comparison_changed') setPreview(undefined);
      } else if ('page' in result) setPage(result.page);
      else if ('comparison' in result) {
        setSaved(result.comparison);
        setPreview(undefined);
        if (action.action==='save') setPage(undefined);
      } else setPreview({plan:result.plan,signature,key:crypto.randomUUID()});
    } catch { setIssue('未收到回复，请重试。'); }
    finally { setBusy(false); }
  }

  return <details className="comparison">
    <summary>单任务对比</summary>
    <p>使用上方指令和附件。预览会上传附件，保存后项目成员可查看。此步骤不会执行任务。</p>
    <fieldset disabled={blocked || target.canSubmit===false}>
      <legend>选择同项目的 2 至 16 个部署</legend>
      <label><input type="checkbox" checked disabled/> {target.name} · {HARNESS_LABELS[target.harness]}（当前）</label>
      {options.map(t=><label key={t.sessionId}><input type="checkbox" checked={others.includes(t.sessionId)}
        disabled={t.canSubmit===false || t.handoffMode==='reserved' || (others.length>=15 && !others.includes(t.sessionId))}
        onChange={e=>setSelected(e.currentTarget.checked?[...others,t.sessionId]:others.filter(id=>id!==t.sessionId))}/>
        {' '}{t.name} · {HARNESS_LABELS[t.harness]}</label>)}
      {!options.length && <p>此项目还需要一个已发布的部署。</p>}
      <label>比较方式 <select value={combination?'configuration':'harness'} onChange={e=>setCombination(e.currentTarget.value==='configuration')}>
        <option value="harness">固定条件比较 Harness</option><option value="configuration">比较完整配置组合</option>
      </select></label>
      <label>最大并发 <select value={concurrency} onChange={e=>setLimit(Number(e.currentTarget.value))}>
        {sessions.map((id,i)=><option key={id} value={i+1}>{i+1}</option>)}
      </select></label>
      <label><input type="checkbox" checked={approval} onChange={e=>setApproval(e.currentTarget.checked)}/> 要求所有候选支持工具审批</label>
      <button type="button" disabled={!others.length || !prompt.trim()} onClick={()=>void act({action:'preview',handles,
        draft:{mode:combination?'configuration':'harness',prompt,session_ids:sessions,concurrency,require_approval:approval,input_snapshot_id:null}})}>
        预览条件与预算</button>
    </fieldset>
    {busy && <p role="status">正在处理对比…</p>}
    {issue && <p role="alert">{issue}</p>}
    {current && <>
      <Snapshot plan={current.plan}/>
      <button type="button" disabled={blocked || current.plan.blockers.length>0 || target.canSubmit===false}
        onClick={()=>void act({action:'save',digest:current.plan.snapshot_sha256,key:current.key})}>保存对比</button>
    </>}
    {saved && <><p role="status">已保存的对比 · {saved.id}</p><Snapshot plan={saved.plan}/></>}
    <button type="button" disabled={busy} onClick={()=>void act({action:'list',cursor:null})}>查看项目对比</button>
    {page && <div className="comparison-history">
      {!page.items.length && <p>暂无对比记录。</p>}
      {page.items.map(item=><button type="button" key={item.id} disabled={busy} onClick={()=>void act({action:'read',id:item.id})}>
        {new Date(item.created_at).toLocaleString()} · {item.candidates} 个候选 · <bdi>{item.prompt_preview}</bdi></button>)}
      {page.next_cursor && <button type="button" disabled={busy} onClick={()=>void act({action:'list',cursor:page.next_cursor})}>下一页</button>}
    </div>}
  </details>;
}
