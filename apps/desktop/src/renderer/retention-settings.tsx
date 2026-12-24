import {useState, type FormEvent} from 'react';
import type {RetentionCategory,RetentionChange,RetentionSettings} from '@harniqo/client/runtime';

export const labels={inputs:'输入文件',history:'运行历史',traces:'原始轨迹',artifacts:'产物',reports:'报告',audit:'审批审计'};
export const categories=Object.keys(labels) as RetentionCategory[];
const names={project:'项目',organization:'组织'};
type Scope=RetentionChange['scope'];
type Command={key:string;body:RetentionChange};
const days=(n:number|null,minimum=false)=>n===null?(minimum?'无限制':'长期保留'):n+' 天';

function Overview({data}:{data:RetentionSettings}) {
  const preview=data.preview;
  const impact=preview?.impact;
  return <>
    <p>组织版本 {data.organization.revision} · 项目版本 {data.project.revision}</p>
    <p>{data.organization.hold?'组织已暂停清理。':''}{data.project.hold?'项目已暂停清理。':''}
      项目未设置期限的数据将长期保留。已设置期限的类别受组织最低天数约束。</p>
    {preview && impact && <>
      <h4>{names[preview.scope]}变更预览 · 涉及 {impact.projects} 个项目</h4>
      <p>活动任务 {impact.active_runs} · 状态待确认 {impact.uncertain_runs} · 待结算或请求未确认 {impact.unsettled_runs}</p>
      <p>变更后本项目{preview.effective.hold?'暂停清理':'按表中期限计算'}。总数、受保护和预计到期数量按变更范围统计。</p>
    </>}
    <div className="retention-table">
      <table>
        <thead><tr><th>数据</th><th>组织最低</th><th>项目设置</th><th>当前期限</th>
          {preview&&<><th>变更后</th><th>总数</th><th>受保护</th><th>预计到期</th></>}</tr></thead>
        <tbody>{categories.map(k=>{
          const count=impact?.categories[k];
          return <tr key={k}><th scope="row">{labels[k]}</th><td>{days(data.organization.days[k],true)}</td>
            <td>{days(data.project.days[k])}</td><td>{days(data.effective.days[k])}</td>
            {preview&&count&&<><td>{days(preview.effective.days[k])}</td><td>{count.total}</td>
              <td>{count.protected}</td><td>{count.due}</td></>}</tr>;
        })}</tbody>
      </table>
    </div>
    <p>保存后，站点会按已启用的清理选项处理到期执行轨迹、输入文件、产物、运行历史、报告和审批审计。历史清理会移除指令与回复。备份按独立周期保留。运行中、状态待确认或待结算的工作区受保护。</p>
  </>;
}

export function RetentionPanel({projectId}:{projectId:string}) {
  const [open,setOpen]=useState(false);
  const [data,setData]=useState<RetentionSettings>();
  const [scope,setScope]=useState<Scope>();
  const [pending,setPending]=useState<Command>();
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  const [uncertain,setUncertain]=useState(false);
  function clearEdit() {
    setScope(undefined);
    setPending(undefined);
    setUncertain(false);
    setMessage('');
  }
  async function load(command?:Command) {
    setBusy(true);
    setMessage('');
    if(!command) { clearEdit(); setData(undefined); }
    const result=await window.harniqo.retentionSettings(projectId,command)
      .catch(()=>({ok:false,error:'business_unavailable'} as const));
    setBusy(false);
    if(!result.ok) {
      if(['access_denied','sign_in_required','retention_changed','deployment_changed'].includes(result.error)) {
        clearEdit();
        setData(undefined);
        setMessage(result.error==='retention_changed'?'策略或受影响数据已变化，请刷新后重新预览。':'当前无法访问该项目的保留设置，请检查登录状态和权限。');
      } else if(command?.body.confirmation) {
        setUncertain(true);
        setMessage('保存结果尚未确认。可重试同一次保存，或刷新查看服务端当前策略。');
      } else setMessage('未能读取保留策略或生成预览，请检查设置和连接后重试。');
      return;
    }
    setData(result);
    if(result.preview&&command) {
      setPending({key:command.key,body:{...command.body,confirmation:result.preview.confirmation}});
    } else if(command) {
      clearEdit();
      setMessage('已保存'+names[command.body.scope]+'策略，确认版本 '+result.committed_revision+'。表格显示当前策略。');
    }
  }
  function preview(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!scope||!data||pending||busy) return;
    const form=new FormData(event.currentTarget);
    const reason=String(form.get('reason')??'').trim();
    if(!reason) { setMessage('请填写调整原因。'); return; }
    const values={...data[scope].days};
    for(const k of categories) values[k]=form.get(k)?Number(form.get(k)):null;
    void load({key:crypto.randomUUID(),body:{scope,days:values,hold:form.has('hold'),reason,
      organization_revision:data.organization.revision,project_revision:data.project.revision,confirmation:null}});
  }
  return <section className="project-budget retention" aria-label="数据保留策略">
    <div className="workbench-heading">
      <button type="button" disabled={busy} aria-expanded={open} onClick={()=>{
        setOpen(!open);
        if(open) {clearEdit();setData(undefined);} else void load();
      }}>{open?'收起保留设置':'数据保留设置'}</button>
      {open&&<button type="button" disabled={busy} onClick={()=>void load()}>刷新保留策略</button>}
    </div>
    {open&&<>
      {busy&&<p role="status">正在核对保留策略…</p>}
      {message&&<p role="status">{message}</p>}
      {data&&<>
        <Overview data={data}/>
        {scope?<form className="limits-form" onSubmit={preview}>
          <fieldset disabled={busy||!!pending}>
            <legend>调整{names[scope]}策略 · 单位为天，留空表示{scope==='project'?'长期保留':'不设最低天数'}</legend>
            {categories.map(k=><label key={k}>{labels[k]}<input name={k} type="number" min="1" max="36500" step="1"
              defaultValue={data[scope].days[k]??''}/></label>)}
            <label><input name="hold" type="checkbox" defaultChecked={data[scope].hold}/> 暂停{names[scope]}清理</label>
            <label>调整原因<input name="reason" required maxLength={240} placeholder="将写入变更记录"/></label>
            {!pending&&<div className="limits-actions"><button type="submit">预览影响</button>
              <button type="button" onClick={clearEdit}>取消调整</button></div>}
          </fieldset>
          {pending&&<div className="limits-actions">
            <button disabled={busy} type="button" onClick={()=>void load(pending)}>
              {uncertain?'重试同一次保存':'确认保存'+names[scope]+'策略'}</button>
            {!uncertain&&<button type="button" disabled={busy} onClick={()=>{
              setPending(undefined);setData({...data,preview:null});setMessage('');
            }}>返回修改</button>}
          </div>}
        </form>:<>
          {data.can_manage_project&&<button type="button" disabled={busy} onClick={()=>{clearEdit();setScope('project');}}>调整项目策略</button>}
          {data.can_manage_organization&&<button type="button" disabled={busy} onClick={()=>{clearEdit();setScope('organization');}}>调整组织策略</button>}
        </>}
      </>}
    </>}
  </section>;
}
