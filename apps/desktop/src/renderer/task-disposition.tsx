import {forgetReports} from './report-removal';
import {reviewedConfirmation,removalCategory} from '../shared/disposition';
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
    {data.categories.history.total<data.runs&&<p>已清理 {data.runs-data.categories.history.total} 条任务的指令与回复。</p>}
    {data.file_removals&&<p>对象存储回执 · 待回收 {data.file_removals.pending} 个，已确认删除 {data.file_removals.deleted} 个。
      重新打开预览可查看最新状态。</p>}
    {effective.hold&&<p>组织或项目已暂停清理。</p>}
    <p>轨迹按任务计。关联引用、未结束工作、待结算费用和保留要求需要在清理前核对。备份按独立周期保留。</p>
    <p>归档仅调整个人任务列表。会话历史、文件和执行资源都会保留。后续新任务仍会出现在普通列表中。</p>
  </>;
}

export function TaskDisposition({runId,changed,onAccessLost}:{
  runId:string;changed:(notice:string,action:Operation)=>void;onAccessLost:(error:string)=>void;
}) {
  const [preview,setPreview]=useState<Preview>();
  const [notice,setNotice]=useState('');
  const [deleting,setDeleting]=useState<Operation>();
  const [exporting,setExporting]=useState(false);
  const [retry,setRetry]=useState<Operation>();
  const [busy,setBusy]=useState(false);
  const lock=useRef(false);
  const data=preview?.impact;
  const blocked=data&&!!(data.active_runs||data.uncertain_runs||data.pending_writers);
  function discardIfRevoked(error:string) {
    if(!['access_denied','sign_in_required','history_not_found'].includes(error)) return false;
    setRetry(undefined);
    setPreview(undefined);
    onAccessLost(error);
    return true;
  }
  async function submit(id:string,body:DispositionCommand) {
    if(lock.current) return;
    lock.current=true;
    setBusy(true);
    setDeleting(undefined);
    setNotice('');
    const result=await window.harniqo.taskDisposition(runId,id,body)
      .catch(()=>({ok:false,error:'business_unavailable'} as const));
    lock.current=false;
    setBusy(false);
    if(!result.ok) {
      if(discardIfRevoked(result.error)) return;
      if(body.action!=='preview'&&['business_unavailable','invalid_workbench_response'].includes(result.error)) {
        setRetry(body.action);
        setNotice('回执尚未确认，可使用原请求重试。');
        return;
      }
      setRetry(undefined);
      setPreview(undefined);
      setNotice(result.error==='disposition_changed'?'任务或策略已变化，请重新预览。':
        '暂时无法读取或更新任务数据，请重新预览。');
      return;
    }
    setRetry(undefined);
    if(result.committed) {
      setPreview(undefined);
      const category=removalCategory(result.committed.action);
      if(category==='reports'&&data?.report_selection) forgetReports(data.report_selection);
      const message=category==='history'
        ?'已清理 '+result.committed.changed+' 条任务的指令与回复，执行状态和用量记录保留。'
        :category==='reports'?'已清理 '+result.committed.changed+' 份报告及其人工标注，执行记录和账单保留。'
        :category==='audit'?'已清理 '+result.committed.changed+' 条审批与澄清审计记录。'
        :category==='inputs'||category==='artifacts'
        ?'已移除 '+result.committed.changed+' 个'+labels[category]+'的访问入口。当前范围待回收 '+result.file_removals!.pending+
          ' 个，存储已确认删除 '+result.file_removals!.deleted+' 个。'
        :result.committed.action==='delete_traces'
        ?'已删除 '+result.committed.changed+' 条任务的执行轨迹。指令和最终回复已保留。'
        :(result.committed.action==='archive'?'已归档 ':'已恢复 ')+result.committed.changed+' 条任务。当前范围已归档 '+
        result.archived+' 条，可在任务中心筛选「已归档」。';
      setNotice(message);
      changed(message,result.committed.action);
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
    if(!result.ok&&discardIfRevoked(result.error)) return;
    if(result.ok) {
      setNotice(result.saved?'数据包已保存。'+(result.prunedRuns?'其中 '+result.prunedRuns+' 条任务的早期轨迹已裁剪。':'')+
        '文件 SHA-256 '+result.sha256:'已取消保存。');
    } else if(result.error==='disposition_changed') {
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
    const confirmation=reviewedConfirmation(preview.impact,action);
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
      {!retry&&data.categories.reports.total>0&&(
        !reviewedConfirmation(data,'delete_reports')
          ?<p>关联报告暂不能清理。请核对报告所有权、保留权限和期限，以及全部候选和试验的执行、评分和结算状态。</p>
          :deleting==='delete_reports'?<div role="group" aria-label="确认清理关联报告">
            <p>将清理整份报告，包括其他候选和试验的人工标注。所有成员都将无法再读取或导出该报告。此操作不可撤销。</p>
            <ul>{data.report_selection!.map(r=><li key={r.kind+r.id}>{r.kind==='comparison'?'比较':'实验'}报告 {r.id}
              {' · '}{r.runs} 条任务，{r.reviews} 条标注</li>)}</ul>
            <p>保留执行计划、运行记录、自动评分依据、账单和导出登记。已下载副本和独立备份不受影响。</p>
            <button type="button" disabled={busy} onClick={()=>setDeleting(undefined)}>取消删除</button>
            <button type="button" disabled={busy} onClick={()=>confirm('delete_reports')}>确认清理 {data.categories.reports.total} 份报告</button>
          </div>:<button type="button" disabled={busy} onClick={()=>setDeleting('delete_reports')}>清理到期报告…</button>)}
      {!retry&&(['history','audit'] as const).map(kind=>{
        const count=data.categories[kind].total;
        if(!count) return null;
        const action=kind==='history'?'delete_history':'delete_audit';
        const name=kind==='history'?'运行历史':'审批与澄清审计';
        if(!reviewedConfirmation(data,action)) return <p key={kind}>{name}暂不能清理。请核对权限、保留期限和工作区状态。
          {kind==='history'?'关联分支、重跑、报告或未到期的轨迹会阻止清理。':'尚未处理的请求和保留中的报告会阻止清理。'}</p>;
        return <div key={kind}>
          {deleting===action?<div role="group" aria-label={'确认清理'+name}>
            <p>{data.scope==='session'?'整个会话':'当前任务'}将清理 {count} 条{name}。此操作不可撤销。
              {kind==='history'?<>将移除原指令、最终回复和 {data.categories.traces.total} 条任务的回放事件。
                清理后不能重跑或创建分支。保留执行状态、费用、文件和独立审计记录。</>
              :'将移除审批摘要、澄清问题、答复和操作明细，无法再从平台导出。执行状态和结算记录保留。'}
              已保存的副本、原生工作区和备份不受影响。</p>
            <button type="button" disabled={busy} onClick={()=>setDeleting(undefined)}>取消删除</button>
            <button type="button" disabled={busy} onClick={()=>confirm(action)}>确认清理 {count} 条{name}</button>
          </div>:<button type="button" disabled={busy} onClick={()=>setDeleting(action)}>清理到期{name}…</button>}
        </div>;
      })}
      {!retry&&(['inputs','artifacts'] as const).map(kind=>{
        const count=data.categories[kind].total;
        if(!count) return null;
        const action=kind==='inputs'?'delete_inputs':'delete_artifacts';
        const name=labels[kind];
        if(!reviewedConfirmation(data,action)) return <p key={kind}>{name}暂不能清理。请核对保留权限与到期时间、暂停要求、
          执行和结算状态、共享引用及写入保护。{kind==='inputs'&&data.scope==='run'&&data.categories.inputs.linked>0&&
          '若同一会话有多条任务共用输入，可查看会话数据。'}</p>;
        return <div key={kind}>
          {deleting===action?<div role="group" aria-label={'确认移除'+name}>
            <p>将移除{data.scope==='session'?'本会话':'当前任务'}的 {count} 个{name}，此操作不可撤销。
              {kind==='inputs'?'原输入快照将无法再用于重跑。':'这些产物将立即停止提供预览和下载。'}
              存储回收确认后释放配额。备份、工作区和已下载副本不受影响。</p>
            <button type="button" disabled={busy} onClick={()=>setDeleting(undefined)}>取消删除</button>
            <button type="button" disabled={busy} onClick={()=>confirm(action)}>确认移除 {count} 个{name}</button>
          </div>:<button type="button" disabled={busy} onClick={()=>setDeleting(action)}>清理到期{name}…</button>}
        </div>;
      })}
      {retry&&removalCategory(retry)&&retry!=='delete_traces'&&<p>将重试已确认的{labels[removalCategory(retry)!]}清理请求，范围不变。</p>}
      {!data.trace_confirmation&&data.categories.traces.total>0&&<p>暂不能删除轨迹。需要保留管理权限、所有轨迹到期、
        工作区执行和结算完成、事件和最终回复完整，且无暂停要求或关联报告。</p>}
      {reviewedConfirmation(data,'delete_traces')&&!retry&&<>
        <h4>清理到期轨迹</h4>
        <p>仅删除{data.scope==='session'?'本会话':'当前任务'}中 {data.categories.traces.total} 条任务的事件和原生日志。
          指令、最终回复、文件和审批记录保留。已导出的副本和独立备份不受影响。</p>
        {deleting==='delete_traces'?<div role="group" aria-label="确认删除轨迹">
          <p>删除后无法在客户端回放这些事件，此操作不可撤销。</p>
          <button type="button" disabled={busy} onClick={()=>setDeleting(undefined)}>取消删除</button>
          <button type="button" disabled={busy} onClick={()=>confirm('delete_traces')}>确认删除 {data.categories.traces.total} 条任务的轨迹</button>
        </div>:<button type="button" disabled={busy} onClick={()=>setDeleting('delete_traces')}>删除到期轨迹…</button>}
      </>}
      {retry==='delete_traces'&&<p>将重试已确认的轨迹删除请求，范围不变。</p>}
      <button type="button" disabled={busy} onClick={()=>{setPreview(undefined);setRetry(undefined);setNotice('');}}>关闭预览</button>
    </>}
  </section>;
}
