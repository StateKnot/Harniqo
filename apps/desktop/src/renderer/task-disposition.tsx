import {useRef,useState} from 'react';
import type {DispositionCommand,DispositionImpact} from '@harniqo/client/runtime';
import {categories,labels} from './retention-settings';
import {runDate} from './run-history';

type Scope=DispositionCommand['scope'];
type Operation=Exclude<DispositionCommand['action'],'preview'>;
type Preview={id:string;impact:DispositionImpact};

function Impact({data}:{data:DispositionImpact}) {
  const {effective}=data;
  return <>
    <h4>{data.scope==='session'?'整个会话':'当前任务'} · 共 {data.runs} 条任务，已归档 {data.archived} 条</h4>
    <p>工作区有 {data.active_runs} 条活动任务、{data.uncertain_runs} 条状态待确认任务、
      {data.pending_writers} 条执行或评分未释放、{data.unsettled_runs} 条结算或模型请求待确认。</p>
    <p>关联 {data.branches} 个分支，{data.managed_instances} 个托管实例尚未清理。</p>
    <div className="retention-table">
      <table><thead><tr><th>删除影响范围</th><th>总数</th><th>关联引用</th><th>保留要求</th><th>期限内</th><th>最晚到期</th></tr></thead>
        <tbody>{categories.map(k=>{
          const row=data.categories[k];
          const days=effective.days[k];
          return <tr key={k}><th scope="row">{labels[k]}</th><td>{row.total}</td><td>{row.linked}</td>
            <td>{days===null?'长期保留':days+' 天'}</td><td>{days===null?'—':row.within_retention}</td>
            <td>{row.retain_until?runDate.format(new Date(row.retain_until)):'—'}</td></tr>;
        })}</tbody>
      </table>
    </div>
    {effective.hold&&<p>组织或项目已暂停清理。</p>}
    <p>轨迹按任务计。关联引用、未结束工作、待结算费用和保留要求需要在清理前核对。备份按独立周期保留。</p>
    <p>归档仅调整个人任务列表。会话历史、文件和执行资源都会保留。后续新任务仍会出现在普通列表中。</p>
  </>;
}

export function TaskDisposition({runId,changed}:{runId:string;changed:(notice:string)=>void}) {
  const [preview,setPreview]=useState<Preview>();
  const [notice,setNotice]=useState('');
  const [deleting,setDeleting]=useState(false);
  const [exporting,setExporting]=useState(false);
  const [retry,setRetry]=useState<Operation>();
  const [busy,setBusy]=useState(false);
  const lock=useRef(false);
  const data=preview?.impact;
  const blocked=data&&!!(data.active_runs||data.uncertain_runs||data.pending_writers);
  async function submit(id:string,body:DispositionCommand) {
    if(lock.current) return;
    lock.current=true;
    setBusy(true);
    setDeleting(false);
    setNotice('');
    const result=await window.harniqo.taskDisposition(runId,id,body)
      .catch(()=>({ok:false,error:'business_unavailable'} as const));
    lock.current=false;
    setBusy(false);
    if(!result.ok) {
      if(body.action!=='preview'&&['business_unavailable','invalid_workbench_response'].includes(result.error)) {
        setRetry(body.action);
        setNotice('回执尚未确认，可使用原请求重试。');
        return;
      }
      setRetry(undefined);
      setPreview(undefined);
      setNotice(result.error==='disposition_changed'?'任务或策略已变化，请重新预览。':
        result.error==='access_denied'?'无权查看任务或管理保留策略。':'暂时无法读取或更新任务数据，请重新预览。');
      return;
    }
    setRetry(undefined);
    if(result.committed) {
      setPreview(undefined);
      const message=result.committed.action==='delete_traces'
        ?'已删除 '+result.committed.changed+' 条任务的执行轨迹。指令和最终回复已保留。'
        :(result.committed.action==='archive'?'已归档 ':'已恢复 ')+result.committed.changed+' 条任务。当前范围已归档 '+
        result.archived+' 条，可在任务中心筛选「已归档」。';
      setNotice(message);
      changed(message);
    } else setPreview({id,impact:result});
  }
  async function save() {
    if(!preview||lock.current) return;
    lock.current=true;
    setBusy(true);
    setExporting(true);
    setNotice('');
    const result=await window.harniqo.exportTaskData(runId,preview.id)
      .catch(()=>({ok:false,error:'business_unavailable'} as const));
    lock.current=false;
    setBusy(false);
    setExporting(false);
    if(result.ok) {
      setNotice(result.saved?'数据包已保存。'+(result.prunedRuns?'其中 '+result.prunedRuns+' 条任务的早期轨迹已裁剪。':'')+
        '文件 SHA-256 '+result.sha256:'已取消保存。');
    } else if(['access_denied','sign_in_required','disposition_changed','history_not_found'].includes(result.error)) {
      setPreview(undefined);
      setNotice('权限或数据范围已变化，未保存文件。请重新预览。');
    } else setNotice(result.error==='download_integrity_failed'?'数据包校验失败，未保存文件。':
      result.error==='invalid_file_name'?'请使用 .tar 文件名。':'未完成导出，请检查连接、文件权限和磁盘空间后重试。');
  }
  function inspect(scope:Scope) {
    if(!busy) {
      setPreview(undefined);
      void submit(crypto.randomUUID(),{action:'preview',scope,confirmation:null});
    }
  }
  function confirm(action:Operation) {
    if(!preview) return;
    const confirmation=action==='delete_traces'?preview.impact.trace_confirmation:preview.impact.confirmation;
    if(confirmation) void submit(preview.id,{action,scope:preview.impact.scope,confirmation});
  }
  return <section className="project-budget retention" aria-label="任务数据管理">
    <div className="workbench-heading">
      <button type="button" disabled={busy||!!retry} onClick={()=>inspect('run')}>任务数据 · 导出、归档与清理</button>
      <button type="button" disabled={busy||!!retry} onClick={()=>inspect('session')}>会话数据 · 导出、归档与清理</button>
    </div>
    {busy&&<p role="status">{exporting?'正在导出并校验数据包…':'正在核对任务数据…'}</p>}
    {notice&&<p role="status" style={{overflowWrap:"anywhere"}}>{notice}</p>}
    {data&&<>
      <Impact data={data}/>
      {!retry&&<>
        <p>数据包包含指令、回复、留存轨迹、输入文件、产物、关联报告和审批记录，可能含敏感业务数据。请保存在可信位置，已保存的副本无法远程撤回。</p>
        <button type="button" disabled={busy} onClick={()=>void save()}>{data.scope==='session'?'导出会话数据包':'导出任务数据包'}</button>
      </>}
      {blocked&&<p>工作区仍在执行或状态待确认，暂不能归档或物理删除。</p>}
      {retry?<button type="button" disabled={busy} onClick={()=>confirm(retry)}>重试原请求</button>:<>
        {!blocked&&data.archived<data.runs&&<button type="button" disabled={busy} onClick={()=>confirm('archive')}>
          确认归档 {data.runs-data.archived} 条任务</button>}
        {!!data.archived&&<button type="button" disabled={busy} onClick={()=>confirm('restore')}>恢复 {data.archived} 条任务</button>}
      </>}
      {!data.trace_confirmation&&data.categories.traces.total>0&&<p>暂不能删除轨迹。需要保留管理权限、所有轨迹到期、
        工作区执行和结算完成、事件和最终回复完整，且无暂停要求或关联报告。</p>}
      {data.trace_confirmation&&!retry&&<>
        <h4>清理到期轨迹</h4>
        <p>仅删除{data.scope==='session'?'本会话':'当前任务'}中 {data.categories.traces.total} 条任务的事件和原生日志。
          指令、最终回复、文件和审批记录保留。已导出的副本和独立备份不受影响。</p>
        {deleting?<div role="group" aria-label="确认删除轨迹">
          <p>删除后无法在客户端回放这些事件，此操作不可撤销。</p>
          <button type="button" disabled={busy} onClick={()=>setDeleting(false)}>取消删除</button>
          <button type="button" disabled={busy} onClick={()=>confirm('delete_traces')}>确认删除 {data.categories.traces.total} 条任务的轨迹</button>
        </div>:<button type="button" disabled={busy} onClick={()=>setDeleting(true)}>删除到期轨迹…</button>}
      </>}
      {retry==='delete_traces'&&<p>将重试已确认的轨迹删除请求，范围不变。</p>}
      <button type="button" disabled={busy} onClick={()=>{setPreview(undefined);setRetry(undefined);setNotice('');}}>关闭预览</button>
    </>}
  </section>;
}
