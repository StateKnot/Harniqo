import { isPluginHarness } from '@harniqo/client/harness-id';
import { WorkspaceReadiness } from './workspace-availability';
import { executionRequirements } from '@harniqo/client/execution-requirements';
import { CandidateConditions } from './result-tables';
import { CandidateVersion } from './runtime-catalog';
import { PendingLink } from './pending-navigation';
import { DelegatedStop } from './delegated-stop';
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ComparisonReuse } from './comparison-reuse';
import { ComparisonOverview, Measurements, ReviewEditor, useComparisonAnalysis } from './comparison-analysis';
import { CandidateResult } from './comparison-results';
import type { Baseline } from './artifact-list';
import type { ComparisonPresets, ComparisonDirectory, ComparisonCommand, ComparisonProgress, Comparison, ComparisonPage, ComparisonPlan } from '@harniqo/client/runtime';
import { harnessLabel, type ComparisonAction, type HarnessDeployment, type SelectedFile } from '../shared/interface';

const reasons: Record<string,string> = {
  budget:'项目预算或并发上限不足。请减少候选或降低并发。',
  project_quota:'项目剩余运行次数不足。请减少候选或增加项目额度。',
  organization_quota:'组织剩余运行次数不足。请减少候选或增加组织额度。',
  project_concurrency:'超过项目并发上限。请降低最大并发。',
  organization_concurrency:'超过组织并发上限。请降低最大并发。',
  spend:'扣除已预留和已结算费用后，可用金额不足。请减少候选或调整预算。',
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

function Snapshot({plan}:{plan:ComparisonPlan}) {
  const {draft, budget, files} = plan;
  const restrictions=plan.candidates.map(c=>executionRequirements(c,!!files.length,draft.require_approval).issues);
  return <section aria-label="对比快照">
    <h3>{draft.mode==='harness'?'固定条件比较 Harness':'比较完整配置组合'}</h3>
    <p className="comparison-prompt"><bdi>{draft.prompt}</bdi></p>
    <p>{files.length ? files.map(f=>f.filename).join('、') : '无附件'} · 初始记忆为空 · {draft.require_approval?'要求工具审批':'沿用部署审批策略'}</p>
    <p>计划运行 {budget.planned_runs} 次，项目上限 {budget.run_limit} 次 · 计划并发 {draft.concurrency}，项目并发上限 {budget.concurrent_limit}
      {budget.spend ? ` · 计划预留 ${budget.spend.planned_hold}，金额上限 ${budget.spend.amount_limit} ${budget.spend.currency}` : ' · 未设置金额预算'}</p>
    {plan.differences.length>0 && <p>条件差异 · {plan.differences.map(k=>labels[k]??k).join('、')}</p>}
    <CandidateConditions pins={plan.candidates}/>
    <p>模型名称可能是网关路由。实际使用的模型和生效参数需逐次核对上游调用记录。</p>
    {plan.blockers.map(k=><p key={k} role="alert">{reasons[k]??'该配置无法保存。'}</p>)}
    <div className="comparison-grid">{plan.candidates.map((c,i)=><article key={c.session_id}>
      <strong><bdi>{c.name}</bdi></strong>
      <CandidateVersion item={c}/>
      {isPluginHarness(c.harness) && <p>此插件需要一个独立实例，派发时检查是否就绪。不会占用当前对话。</p>}
      {plan.blockers.includes('approval') && restrictions[i]!.has('approval') &&
        <p role="alert"><bdi>{c.name}</bdi> 不满足工具审批要求，请更换候选或调整部署策略。</p>}
      {plan.blockers.includes('files') && restrictions[i]!.has('files') &&
        <p role="alert"><bdi>{c.name}</bdi> 不满足文件要求，请检查文件能力和输入读取权限。</p>}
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

// The project boundary outlives a temporary deployment reload. Keep only the
// identity of an open view, never its results, permissions or last command.
type Bookmark={scope:string; id:string; digest:string};
type Views={history?:Bookmark; panel?:Bookmark};
const Navigation=createContext<RefObject<Views>|null>(null);

export function ComparisonNavigation({enabled,children}:{enabled:boolean;children:ReactNode}) {
  const views=useRef<Views>({});
  useLayoutEffect(()=>{if(!enabled) views.current={};},[enabled]);
  return <Navigation.Provider value={views}>{children}</Navigation.Provider>;
}

function useComparisonView(deploymentId:string, sessionId='') {
  const views=useContext(Navigation);
  const slot=deploymentId?'panel':'history';
  const scope=deploymentId+'/'+sessionId;
  const [resume,setResume]=useState(()=>{
    const prior=views?.current[slot];
    return prior?.scope===scope?prior:undefined;
  });
  const [open,setOpen]=useState(!!resume);
  const [saved,setSaved]=useState<Comparison>();
  const [failure,setFailure]=useState('');
  const [attempt,setAttempt]=useState(0);
  useLayoutEffect(()=>{
    if(!views) return;
    if(open && saved) views.current[slot]={scope,id:saved.id,digest:saved.plan.snapshot_sha256};
    else if(!open || !resume) delete views.current[slot];
  },[open,saved,resume,scope,slot,views]);

  const retry=()=>{setFailure('');setAttempt(n=>n+1);};
  useEffect(()=>{
    if(!resume || !open) return;
    let current=true;
    const interrupted=()=>{
      if(!current) return;
      setFailure('连接中断，尚未恢复对比。');
      window.addEventListener('online',retry,{once:true});
    };
    void window.harniqo.comparison(deploymentId,{action:'read',id:resume.id}).then(result=>{
      if(!current) return;
      if(!result.ok && ['business_unavailable','interrupted'].includes(result.error)) return interrupted();
      if(result.ok && 'comparison' in result && result.comparison.id===resume.id &&
          result.comparison.plan.snapshot_sha256===resume.digest) setSaved(result.comparison);
      else setFailure('无法确认原对比或访问权限，请重新选择。');
      setResume(undefined);
    },interrupted);
    return ()=>{current=false;window.removeEventListener('online',retry);};
  },[resume,open,attempt,deploymentId]);

  const recovery=<>
    {failure && <p role="alert">{failure}</p>}
    {resume && (failure ? <>
      <button type="button" onClick={retry}>重试恢复对比</button>
      <button type="button" onClick={()=>{setFailure('');setResume(undefined);}}>放弃恢复</button>
    </> : <p role="status">正在恢复原对比…</p>)}
  </>;
  function toggle(show:boolean) {
    setOpen(show);
    if(!show) {setResume(undefined);setFailure('');}
  }
  return {open,toggle,saved,setSaved,resume,recovery,clearFailure:()=>setFailure('')};
}

type Props = {
  target:HarnessDeployment; targets:HarnessDeployment[]; prompt:string; files:SelectedFile[];
  disabled:boolean; errorMessage:(code:string)=>string;
};

export function ComparisonPanel({target,targets,prompt,files,disabled,errorMessage}:Props) {
  const {open,toggle,saved,setSaved,resume,recovery,clearFailure}=useComparisonView(target.id,target.sessionId);
  const [selected,setSelected]=useState<string[]>([]);
  const [combination,setCombination]=useState(false);
  const [approval,setApproval]=useState(false);
  const [limit,setLimit]=useState(1);
  const [busy,setBusy]=useState(false);
  const [issue,setIssue]=useState('');
  const [preview,setPreview]=useState<{signature:string;plan:ComparisonPlan;key:string}>();
  const [page,setPage]=useState<ComparisonPage>();
  const [presets,setPresets]=useState<ComparisonPresets>();
  const [presetId,setPresetId]=useState('');
  const preset=presets?.items.find(p=>p.id===presetId);
  const options=targets.filter(t=>t.projectId===target.projectId && t.id!==target.id);
  const identity=(t:HarnessDeployment)=>t.id+'/'+t.sessionId;
  const others=selected.map(key=>options.find(t=>identity(t)===key)).filter(t=>t!==undefined);
  const missing=others.length!==selected.length;
  const candidates=[target,...others];
  const sessions=candidates.map(t=>t.sessionId);
  const concurrency=Math.min(limit,sessions.length);
  const handles=files.map(f=>f.handle);
  const signature=JSON.stringify([candidates.map(t=>[identity(t),t.harness,t.name,t.canSubmit,t.handoffMode,t.canUpload]),
    missing,combination,approval,concurrency,prompt,handles,presetId]);
  const generation=useRef(0);
  useLayoutEffect(()=>{
    generation.current++;
    setPreview(undefined);
  },[signature]);
  const unavailable=candidates.flatMap(t=>{
    const blocked=t.canSubmit===false?'无提交权限':t.handoffMode==='reserved'?'已被会话交接预留':'';
    if(blocked) return [{target:t,reason:blocked,files:false}];
    return handles.length && !t.canUpload?[{target:t,reason:'暂不支持接收附件',files:true}]:[];
  });
  const current=!missing && !unavailable.length && preview?.signature===signature ? preview : undefined;
  const blocked=busy || disabled;
  async function act(action:ComparisonAction) {
    if (busy || resume) return;
    const request=generation.current;
    clearFailure();
    setBusy(true);
    setIssue('');
    if (action.action==='preview') { setPreview(undefined); setSaved(undefined); }
    try {
      const result=await window.harniqo.comparison(target.id,action);
      if(action.action==='preview' && request!==generation.current) {
        setIssue('候选或输入已变化，请重新预览。');
        return;
      }
      if (!result.ok) {
        setIssue(errorMessage(result.error));
        if(['comparison_changed','deployment_changed','access_denied','files_unavailable'].includes(result.error)) setPreview(undefined);
      } else if ('presets' in result) {
        setPresets(result.presets);setPresetId('');
      } else if ('page' in result) setPage(result.page);
      else if ('comparison' in result) {
        setSaved(result.comparison);
        setPreview(undefined);
        if (action.action==='save') setPage(undefined);
      } else if ('plan' in result) setPreview({plan:result.plan,signature,key:crypto.randomUUID()});
    } catch { setIssue('未收到回复，请重试。'); }
    finally { setBusy(false); }
  }

  return <details className="comparison" open={open} onToggle={event=>toggle(event.currentTarget.open)}>
    <summary>单任务对比</summary>
    {recovery}
    {!resume && <>
    <p>使用上方指令和附件。预览会上传附件，保存后项目成员可查看。此步骤不会执行任务。</p>
    <fieldset disabled={blocked || target.canSubmit===false}>
      <legend>选择同项目的 2 至 16 个部署</legend>
      <button type="button" onClick={()=>void act({action:'presets',cursor:null})}>查看项目预设</button>
      {presets && <>
        {!presets.items.length && <p>暂无项目预设。</p>}
        <label>复用已发布候选<select disabled={missing} value={presetId} onChange={e=>{
          const id=e.currentTarget.value;
          setPresetId(id);
          const pin=presets.items.find(p=>p.id===id);
          const candidate=options.find(t=>t.id===pin?.deployment_id);
          if(candidate && !others.includes(candidate)) setSelected([...selected,identity(candidate)]);
        }}>
          <option value="">不使用预设</option>
          {presets.items.map(p=>{
            const t=targets.find(t=>t.projectId===target.projectId && t.id===p.deployment_id);
            return <option key={p.id} value={p.id} disabled={!t||t.canSubmit===false||t.handoffMode==='reserved'
              ||(t.id!==target.id && others.length>=15 && !others.includes(t))}>
              {p.source.name} · v{p.version} · {t?.name??'缺少个人部署'} · {p.configuration_sha256.slice(0,12)}</option>;
          })}
        </select></label>
        {presets.next_cursor && <button type="button" onClick={()=>void act({action:'presets',cursor:presets.next_cursor})}>下一页预设</button>}
        {preset && <p>固定预设 {preset.source.name} · v{preset.version}，发布版本变化时将阻止保存。</p>}
      </>}
      <label><input type="checkbox" checked disabled/> {target.name} · {harnessLabel(target.harness)}（当前）</label>
      {missing && <div role="alert">
        <p>有 {selected.length-others.length} 个候选已不可用或更换了会话。请移除失效候选，重新选择后再预览。</p>
        <button type="button" onClick={()=>{
          setSelected(others.map(identity));
          if(preset && !candidates.some(t=>t.id===preset.deployment_id)) setPresetId('');
        }}>移除失效候选</button>
      </div>}
      {options.map(t=><label key={identity(t)}><input type="checkbox" checked={others.includes(t)}
        disabled={missing || t.id===preset?.deployment_id || (!others.includes(t) && (t.canSubmit===false || t.handoffMode==='reserved' || others.length>=15))}
        onChange={e=>setSelected(e.currentTarget.checked?[...selected,identity(t)]:selected.filter(key=>key!==identity(t)))}/>
        {' '}{t.name} · {harnessLabel(t.harness)}</label>)}
      {!options.length && <p>此项目还需要一个已发布的部署。</p>}
      <label>比较方式 <select value={combination?'configuration':'harness'} onChange={e=>setCombination(e.currentTarget.value==='configuration')}>
        <option value="harness">固定条件比较 Harness</option><option value="configuration">比较完整配置组合</option>
      </select></label>
      <label>最大并发 <select value={concurrency} onChange={e=>setLimit(Number(e.currentTarget.value))}>
        {sessions.map((id,i)=><option key={id} value={i+1}>{i+1}</option>)}
      </select></label>
      <label><input type="checkbox" checked={approval} onChange={e=>setApproval(e.currentTarget.checked)}/> 要求所有候选支持工具审批</label>
      {unavailable.map(({target:t,reason,files:missingFiles})=><p role="alert" key={t.sessionId}>
        <bdi>{t.name}</bdi> {reason}。{t.id===target.id?'请切换当前部署':t.id===preset?.deployment_id?'请切换预设后移除此候选':'请移除此候选'}
        {missingFiles?'或移除附件。':'。'}
      </p>)}
      <button type="button" disabled={missing || !!unavailable.length || !others.length || !prompt.trim()} onClick={()=>void act({action:'preview',handles,...(presetId?{presetId}:{}),
        draft:{mode:combination?'configuration':'harness',prompt,session_ids:sessions,concurrency,require_approval:approval,input_snapshot_id:null}})}>
        预览条件与预算</button>
    </fieldset>
    {busy && <p role="status">正在处理对比…</p>}
    {issue && <p role="alert">{issue}</p>}
    {current && <>
      <Snapshot plan={current.plan}/>
      <WorkspaceReadiness plan={current.plan} deploymentId={target.id}/>
      <p>保存对比不会预留额度。开始对比和分派各候选时会再次核对预算。</p>
      <button type="button" disabled={blocked || current.plan.blockers.length>0 || target.canSubmit===false}
        onClick={()=>void act({action:'save',...(presetId?{presetId}:{}),digest:current.plan.snapshot_sha256,key:current.key})}>保存对比</button>
    </>}
    {open && saved && <SavedComparison key={saved.id} deploymentId={target.id} saved={saved} open={next=>{setPage(undefined);setSaved(next);}} errorMessage={errorMessage}
      denied={()=>{setSaved(undefined);setPage(undefined);setIssue('该对比已不可访问。');}}/>}
    <button type="button" disabled={busy} onClick={()=>void act({action:'list',cursor:null})}>查看项目对比</button>
    {page && <div className="comparison-history">
      {!page.items.length && <p>暂无对比记录。</p>}
      {page.items.map(item=><button type="button" key={item.id} disabled={busy} onClick={()=>void act({action:'read',id:item.id})}>
        {new Date(item.created_at).toLocaleString()} · {item.candidates} 个候选 · <bdi>{item.prompt_preview}</bdi></button>)}
      {page.next_cursor && <button type="button" disabled={busy} onClick={()=>void act({action:'list',cursor:page.next_cursor})}>下一页</button>}
    </div>}
    </>}
  </details>;
}
const stateNames:Record<ComparisonProgress['items'][number]['state'],string>={
  pending:'等待调度',preparing:'准备独立工作区',accepted:'已受理',queued:'排队中',provisioning:'正在准备执行环境',
  running:'执行中',waiting_approval:'等待审批',waiting_input:'等待补充输入',stopping:'正在停止',
  reconciling:'执行状态核对中',succeeded:'执行结束',failed:'执行失败',cancelled:'已取消',
};
const failures:Record<string,string>={
  FORBIDDEN:'提交权限已撤销',REVISION_CONFLICT:'环境、预算或发布版本已变化，请重新预览',
  CONFIGURATION_UNAVAILABLE:'独立工作区准备失败',CAPABILITY_UNSUPPORTED:'候选缺少必需能力',
  ISOLATED_WORKSPACE_UNAVAILABLE:'没有可用的独立实例',BUDGET_EXCEEDED:'预算不足',
  DEPLOYMENT_DRAINING:'部署已暂停接收任务',ADMISSION_FAILED:'运行未能入队',UPSTREAM_UNAVAILABLE:'执行端暂不可用',
};
type SavedProps={open:(next:Comparison)=>void;deploymentId:string;saved:Comparison;errorMessage:Props['errorMessage'];denied:()=>void};
function SavedComparison(props:SavedProps) {
  return <>
    <p role="status">已保存的对比 · {props.saved.id}</p>
    {props.saved.origin && <p>来源 · {props.saved.origin.kind==='preset'?'预设 '+props.saved.origin.preset_id
      :props.saved.origin.kind==='rerun'?'已提交重跑':'复制自'} · 对比 {props.saved.origin.comparison_id} · 原快照 {props.saved.origin.snapshot_sha256}</p>}
    <details><summary>查看任务、附件与候选配置</summary><Snapshot plan={props.saved.plan}/></details>
    <Execution {...props}/>
  </>;
}

function Execution({deploymentId,saved,errorMessage,denied,open}:SavedProps) {
  const [expanded,setExpanded]=useState<string>();
  const [baseline,pin]=useState<Baseline>();
  const [progress,setProgress]=useState<ComparisonProgress>();
  const [recovery,setRecovery]=useState<string|false>();
  const context={deploymentId,saved,errorMessage,denied};
  const grid=useRef<HTMLDivElement>(null);
  const {analysis,measurements,updates,history,savedReview,choice}=useComparisonAnalysis(context,progress);
  const [busy,setBusy]=useState(false);
  const [issue,setIssue]=useState('');
  const [refresh,setRefresh]=useState(0);
  const [budgetDenied,setBudgetDenied]=useState(false);
  const keys=useRef(new Map<string,string>());
  const sequence=useRef(0);
  const {id,plan}=saved;
  const done=(state:string)=>['succeeded','failed','cancelled'].includes(state);

  async function request(command?:ComparisonCommand) {
    const n=++sequence.current;
    let action:ComparisonAction={action:'progress',id};
    if(command) {
      setBusy(true);
      if(command.action==='start') setBudgetDenied(false);
      const token=command.action==='start'?'start':command.root_id;
      const key=keys.current.get(token)??crypto.randomUUID();
      keys.current.set(token,key);
      action={action:'command',id,body:command,key};
    }
    try {
      const result=await window.harniqo.comparison(deploymentId,action);
      if(n!==sequence.current) return;
      if(!result.ok) {
        if(['access_denied','sign_in_required','history_not_found'].includes(result.error)) {denied();return;}
        if(command?.action==='start' && result.error==='budget_exceeded') {
          setBudgetDenied(true);
          setIssue('');
          return;
        }
        setIssue(errorMessage(result.error));
      } else if('progress' in result) {
        setRecovery(result.rerunUnavailable?false:result.rerunTicket);
        setProgress(result.progress);
        setIssue('');
      }
    } catch {
      if(n===sequence.current) setIssue('连接已中断，请刷新执行状态。');
    } finally {
      if(n===sequence.current) {
        setBusy(false);
        setRefresh(v=>v+1);
      }
    }
  }
  useEffect(()=>{
    if(busy) return;
    const active=progress?.items.some(item=>!done(item.state));
    if(refresh && !active && !issue) return;
    const reconnect=()=>void request();
    const timer=window.setTimeout(reconnect,refresh?(issue?5000:1800):0);
    window.addEventListener('online',reconnect);
    return ()=>{window.clearTimeout(timer);window.removeEventListener('online',reconnect);};
  },[progress,busy,refresh,issue]);

  return <section aria-label="候选执行" className="comparison-execution">
    <ComparisonReuse {...context} choice={choice} reviews={analysis?.items??[]} progress={progress} recovery={recovery} refresh={()=>void request()} open={open} renderPlan={p=><>
      <Snapshot plan={p}/><WorkspaceReadiness plan={p} deploymentId={deploymentId} comparisonId={saved.id}/>
    </>}/>
    <h3>候选执行</h3>
    {expanded && <button type="button" onClick={()=>setExpanded(undefined)}>返回并排对比</button>}
    {issue && <p role="alert">{issue} 当前状态可能已过期。</p>}
    {progress && !progress.items.length && <>
      {budgetDenied && <p role="alert">当前运行次数、并发上限或可用金额不足，未启动任何候选。请核对预算后重试。</p>}
      <p>尚未执行。每个候选使用独立工作区，最多同时运行 {plan.draft.concurrency} 个。</p>
      {progress.can_control && <WorkspaceReadiness plan={plan} deploymentId={deploymentId} comparisonId={saved.id}/>}
      {progress.can_control && <button type="button" disabled={busy}
        onClick={()=>void request({action:'start',snapshot_sha256:plan.snapshot_sha256})}>开始对比</button>}
    </>}
    {progress && progress.items.length>0 && !expanded &&
      <ComparisonOverview saved={saved} items={progress.items} measurements={measurements}
        names={stateNames} updates={updates} jump={i=>grid.current?.querySelectorAll<HTMLElement>(':scope > article')[i]?.focus()}/>}
    {progress?.items.some(item=>item.run_id) && <p>网关可能只返回模型组名。确认实际执行模型时，请核对供应商的调用记录。</p>}
    {progress && progress.items.length>0 && <div ref={grid} className="comparison-grid">
      {progress.items.map((item,i)=><article key={item.root_id} tabIndex={-1} hidden={!!expanded && expanded!==item.root_id}
        className={expanded===item.root_id?'comparison-expanded':''}>
        <strong><bdi>{plan.candidates[i]?.name}</bdi> · {stateNames[item.state]}</strong>
        <PendingLink run={item.run_id} state={item.state} attempt={item.attempt_id} label="查看候选待办"
          candidate={{position:i+1,name:plan.candidates[i]!.name}}/>
        {item.issue && <p role="alert">{failures[item.issue]??item.issue}</p>}
        {measurements[i] && <Measurements metric={measurements[i]}/>}
        {analysis?.can_review && <ReviewEditor {...context} item={item} savedReview={savedReview}/>}
        {item.run_id && <CandidateResult key={item.run_id} saved={saved} item={item} deploymentId={deploymentId}
          expanded={expanded===item.root_id} expand={()=>setExpanded(item.root_id)}
          names={stateNames} denied={denied} message={errorMessage} baseline={baseline} pin={pin}/>}
        {progress.can_delegate_stop && !issue && !done(item.state) && item.state!=='stopping' &&
          <DelegatedStop label="代停此候选" disabled={busy} submit={reason=>void request({
            action:'cancel',root_id:item.root_id,snapshot_sha256:plan.snapshot_sha256,administrator_reason:reason,
          })}/>}
        {progress.can_control && !done(item.state) && item.state!=='stopping' &&
          <button type="button" disabled={busy} onClick={()=>void request({
            action:'cancel',root_id:item.root_id,snapshot_sha256:plan.snapshot_sha256,
          })}>取消此候选</button>}
      </article>)}
    </div>}
    <button type="button" disabled={busy} onClick={()=>void request()}>刷新执行状态</button>
    {busy && <span role="status"> 正在提交…</span>}
    {history}
  </section>;
}
export function ComparisonHistory({errorMessage}:Pick<Props,'errorMessage'>) {
  const [page,setPage]=useState<ComparisonDirectory>();
  const [busy,setBusy]=useState(false);
  const [issue,setIssue]=useState('');
  const {open,toggle,saved,setSaved,resume,recovery,clearFailure}=useComparisonView('');
  const denied=()=>{
    setPage(undefined);
    setSaved(undefined);
    setIssue('该对比已不可访问。');
  };
  async function load(action:Extract<ComparisonAction,{action:'directory'|'read'}>) {
    if(busy || resume) return;
    clearFailure();
    setBusy(true);
    setIssue('');
    try {
      const result=await window.harniqo.comparison('',action);
      if(!result.ok) {
        if(['access_denied','sign_in_required','history_not_found'].includes(result.error)) denied();
        else setIssue(errorMessage(result.error));
      } else if('directory' in result) setPage(result.directory);
      else if('comparison' in result) setSaved(result.comparison);
    } catch {setIssue('连接中断，请重试。');}
    finally {setBusy(false);}
  }
  const first=()=>void load({action:'directory',cursor:null});
  return <details className="comparison" open={open} onToggle={event=>{
    const show=event.currentTarget.open;
    toggle(show);
    if(show&&!open&&!saved) first();
  }}>
    <summary>对比记录</summary>
    {recovery}
    {busy && <p role="status">读取对比中…</p>}
    {issue && <p role="alert">{issue}</p>}
    {resume ? null : saved ? <>
      <button type="button" onClick={()=>{setSaved(undefined);first();}}>返回对比记录</button>
      {open && <SavedComparison key={saved.id} saved={saved} open={setSaved} deploymentId="" errorMessage={errorMessage} denied={denied}/>}
    </> : <div className="comparison-history">
      {page && !page.items.length && <p>暂无可查看的对比。</p>}
      {page?.items.map(item=><button type="button" key={item.id} disabled={busy} onClick={()=>void load({action:'read',id:item.id})}>
        {new Date(item.created_at).toLocaleString()} · 项目 {item.project_id} · {item.candidates} 个候选 · <bdi>{item.prompt_preview}</bdi>
      </button>)}
      {page?.next_cursor && <button type="button" disabled={busy} onClick={()=>void load({action:'directory',cursor:page.next_cursor})}>下一页</button>}
      <button type="button" disabled={busy} onClick={first}>刷新对比记录</button>
    </div>}
  </details>;
}
