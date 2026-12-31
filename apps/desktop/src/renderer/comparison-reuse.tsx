import { useRef,useState } from 'react';
import type { ReactNode } from 'react';
import type { Comparison,ComparisonPlan,ComparisonPresets,ComparisonProgress,ComparisonReview } from '@harniqo/client/runtime';
import type { ComparisonAction } from '../shared/interface';

type Props={
  deploymentId:string;saved:Comparison;progress:ComparisonProgress|undefined;
  choice:string|undefined;reviews:ComparisonReview[];
  recovery:string|false|undefined;refresh:()=>void;
  open:(next:Comparison)=>void;denied:()=>void;errorMessage:(code:string)=>string;
  renderPlan:(plan:ComparisonPlan)=>ReactNode;
};

export function ComparisonReuse({deploymentId,saved,choice,reviews,progress,recovery,refresh,open,denied,errorMessage,renderPlan}:Props) {
  const {id,plan}=saved;
  const [presets,setPresets]=useState<ComparisonPresets>();
  // Only our own acknowledged choice can prefill an untouched form. Never infer
  // intent from candidate order or the newest review written by another member.
  const [draftRoot,setRoot]=useState<string>();
  const root=draftRoot??choice??'';
  const candidate=plan.candidates.find(c=>c.session_id===root);
  const choices=reviews.filter(r=>r.review.kind==='choice');
  const [name,setName]=useState('');
  const [previous,setPrevious]=useState('');
  const [prompt,setPrompt]=useState(plan.draft.prompt);
  const [limit,setLimit]=useState(plan.draft.concurrency);
  const [preview,setPreview]=useState<ComparisonPlan>();
  const [confirm,setConfirm]=useState(false);
  const [missing,setMissing]=useState<string>();
  const [retry,setRetry]=useState(false);
  const [busy,setBusy]=useState(false);
  const [issue,setIssue]=useState('');
  const [notice,setNotice]=useState('');
  const pending=useRef(new Map<string,string>());
  const selected=presets?.items.find(p=>p.id===previous);
  const label=selected?.source.name??name.trim();
  const ready=preview?.draft.prompt===prompt && preview.draft.concurrency===limit ? preview : undefined;
  const changed=ready?.candidates.some((c,i)=>c.configuration_sha256!==plan.candidates[i]?.configuration_sha256
    ||c.deployment_revision_id!==plan.candidates[i]?.deployment_revision_id || c.release_id!==plan.candidates[i]?.release_id);
  function key(action:string) {
    let value=pending.current.get(action);
    if(!value){value=crypto.randomUUID();pending.current.set(action,value);}
    return value;
  }
  async function act(action:ComparisonAction) {
    if(busy) return;
    setBusy(true);setIssue('');setNotice('');
    if(action.action==='copyPreview') setPreview(undefined);
    const rerun=action.action==='derive' && action.kind==='rerun';
    if(rerun || action.action==='rerunLookup') {
      setConfirm(false);setMissing(undefined);setRetry(false);
    }
    try {
      const result=await window.harniqo.comparison(deploymentId,action);
      if(!result.ok) {
        if(result.error==='sign_in_required' || (result.error==='access_denied' && (action.action==='export'||action.action==='presets'))) {
          denied();return;
        }
        if(action.action==='publish' && result.error==='access_denied') {
          setPresets(old=>old&&{...old,can_publish:false});
          setIssue('当前账号没有发布预设的权限。可刷新预设与权限后重试。');
          return;
        }
        if(rerun || action.action==='rerunLookup') refresh();
        if(action.action==='rerunLookup') {
          setIssue('未能核实上次重跑，请稍后再次查询。没有提交新的执行。');
        } else if(action.action==='export' && result.error==='invalid_workbench_response') {
          setIssue('无法核对对比摘要，未保存文件。请重新打开这条对比记录，核对候选结果后再导出。');
        } else if(result.error==='comparison_changed') {
          setIssue(action.action==='publish'?'预设版本冲突。刷新后选择当前版本再发布。':'原配置、输入或预算已变化，请重新预览副本。');
          setPreview(undefined);
        } else if(result.error==='history_not_found' && action.action==='copyPreview') {
          setIssue('未找到可复用的个人部署或附件。可在单任务对比中使用项目预设并自行提供输入。');
        } else setIssue(errorMessage(result.error));
      } else if('rerunMissing' in result && action.action==='rerunLookup') {
        setMissing(action.ticket);
      } else if('presets' in result) {
        setPresets(result.presets);setPrevious('');
      } else if('published' in result && action.action==='publish' && candidate) {
        const p=result.published;
        setPresets(old=>old&&{...old,items:[p,...old.items.filter(item=>item.id!==p.id)]});
        // Publishing another version requires an explicit choice of its parent.
        setPrevious('');setName('');setRoot(undefined);
        setNotice('已发布项目预设 '+p.source.name+' · v'+p.version+' · '+candidate.name);
      } else if('plan' in result) setPreview(result.plan);
      else if('comparison' in result) open(result.comparison);
      else if('exported' in result) setNotice(result.exported?'已保存对比结果摘要。':'已取消导出。');
    } catch {
      if(rerun || action.action==='rerunLookup') {
        refresh();
        setIssue('重跑结果未确认，请刷新执行状态并查询回执。');
      } else setIssue('未收到回执，请保持内容不变后重试。');
    }
    finally {setBusy(false);}
  }
  const load=(cursor:string|null)=>void act({action:'presets',id,cursor});
  return <>
  {recovery===false && <p role="alert">无法读取本机重跑记录。请检查应用数据目录权限并刷新执行状态。</p>}
  {recovery && <fieldset disabled={busy}>
    <legend>上次重跑尚未确认</legend>
    <p>查询只读取原请求的结果，不会启动新任务。查到回执后会打开该次重跑。</p>
    <button type="button" onClick={()=>void act({action:'rerunLookup',id,ticket:recovery})}>查询重跑回执</button>
    {issue && <p role="alert">{issue}</p>}
    {missing===recovery && <>
      <p role="status">尚未查到回执，服务器仍可能在处理原请求。可以稍后再查。</p>
      {progress?.can_control && <>
        <label><input type="checkbox" checked={retry} onChange={e=>setRetry(e.currentTarget.checked)}/>
          确认沿用原快照和原请求。若此前未受理，将启动执行并占用预算。</label>
        <button type="button" disabled={!retry} onClick={()=>void act({action:'derive',id,kind:'rerun',
          digest:plan.snapshot_sha256,key:key('rerun'),ticket:recovery})}>沿用原请求重试</button>
      </>}
    </>}
  </fieldset>}
  <details className="comparison-reuse" onToggle={event=>{
    if(event.target===event.currentTarget && event.currentTarget.open && !presets) load(null);
  }}>
    <summary>复用、重跑与导出</summary>
    {!recovery && issue && <p role="alert">{issue}</p>}
    {notice && <p role="status">{notice}</p>}
    {busy && <p role="status">处理中…</p>}
    <button type="button" disabled={busy} onClick={()=>load(null)}>刷新预设与权限</button>
    {presets?.can_publish && <fieldset disabled={busy}>
      <legend>发布项目预设</legend>
      <label>固定候选配置<select value={root} onChange={e=>{setRoot(e.currentTarget.value);setNotice('');}}>
        <option value="">请选择候选配置</option>
        {plan.candidates.map((c,i)=><option key={c.session_id} value={c.session_id}>{i+1} · {c.name} · {c.harness} · {c.model}</option>)}
      </select></label>
      {candidate && <p>将发布 <bdi>{candidate.name}</bdi> · 配置摘要 {candidate.configuration_sha256.slice(0,12)}
        {choice===root && ' · 本次已选择'}</p>}
      {!!choices.length && <details>
        <summary>从本页选择记录中复用配置</summary>
        {choices.map(({id:reviewId,review})=>{
          const pin=plan.candidates.find(c=>c.session_id===review.root_id);
          const job=progress?.items.find(item=>item.root_id===review.root_id);
          if(!pin || !review.run_id || job?.run_id!==review.run_id) return null;
          return <div key={reviewId}>
            <p><bdi>{pin.name}</bdi> · <bdi>{review.task_scope}</bdi> · 运行 {review.run_id}</p>
            <button type="button" disabled={root===pin.session_id}
              onClick={()=>{setRoot(pin.session_id);setNotice('');}}>使用这项选择</button>
          </div>;
        })}
      </details>}
      <label>版本来源<select value={previous} onChange={e=>{
        if(root) setRoot(root);
        setPrevious(e.currentTarget.value);setNotice('');
      }}>
        <option value="">新预设</option>
        {presets.items.map(p=><option key={p.id} value={p.id}>{p.source.name} · 从 v{p.version} 发布新版</option>)}
      </select></label>
      {presets.next_cursor && <button type="button" onClick={()=>load(presets.next_cursor)}>更早预设</button>}
      {!selected && <label>预设名称<input maxLength={80} value={name} onChange={e=>{
        if(root) setRoot(root);
        setName(e.currentTarget.value);setNotice('');
      }}/></label>}
      <p>只固定选中的配置版本。其他成员使用自己的部署和输入，原有对比不变。</p>
      <button type="button" disabled={!label||!candidate} onClick={()=>void act({action:'publish',id,name:label,rootId:root,
        previousId:previous||null,key:key(JSON.stringify(['publish',label,root,previous]))})}>发布预设</button>
    </fieldset>}
    {presets?.can_submit && <fieldset disabled={busy}>
      <legend>复制为新对比</legend>
      <label>副本指令<textarea rows={3} maxLength={65536} value={prompt} onChange={e=>setPrompt(e.currentTarget.value)}/></label>
      <label>副本最大并发<select value={limit} onChange={e=>setLimit(Number(e.currentTarget.value))}>
        {plan.candidates.map((c,i)=><option value={i+1} key={c.session_id}>{i+1}</option>)}
      </select></label>
      <p>复用原附件，重新核对当前已发布配置。副本保存后需另行启动。</p>
      <button type="button" disabled={!prompt.trim()} onClick={()=>void act({action:'copyPreview',id,prompt,concurrency:limit})}>预览副本</button>
      {ready && <>
        {changed && <p role="alert">候选版本与原对比不同，请核对下方配置。</p>}
        {renderPlan(ready)}
        <button type="button" disabled={!!ready.blockers.length} onClick={()=>void act({action:'derive',id,kind:'copy',
          digest:ready.snapshot_sha256,key:key('copy:'+ready.snapshot_sha256)})}>保存副本</button>
      </>}
    </fieldset>}
    {recovery===undefined && progress?.can_control && progress.items.length>0 && <fieldset disabled={busy}>
      <legend>按原快照重跑</legend>
      <p>新建对比并立即调度 {plan.candidates.length} 个候选，重新占用预算。条件改变时会停止提交。</p>
      <label><input type="checkbox" checked={confirm} onChange={e=>setConfirm(e.currentTarget.checked)}/> 确认启动新的执行</label>
      <button type="button" disabled={!confirm} onClick={()=>void act({action:'derive',id,kind:'rerun',
        digest:plan.snapshot_sha256,key:key('rerun')})}>新建并重跑</button>
    </fieldset>}
    <p>JSON 摘要包含运行身份、状态、指标、选择次数和内容摘要。指令、回复、文件名及人工备注不写入文件。</p>
    <button type="button" disabled={busy} onClick={()=>void act({action:'export',id})}>导出结果摘要</button>
  </details>
  </>;
}
