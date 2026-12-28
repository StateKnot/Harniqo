import { useEffect, useRef, useState } from 'react';
import type { Comparison, ComparisonProgress, ComparisonRun } from '@harniqo/client/runtime';
import { ArtifactList, type Baseline } from './artifact-list';

type Event=ComparisonRun['events'][number];
type Item=ComparisonProgress['items'][number];
const kinds:Record<string,string>={
  'tool.started':'开始工具调用','tool.completed':'工具结束','run.status_changed':'状态变化',
  'approval.requested':'请求审批','subtask.updated':'子任务更新',
};
const outcomes:Record<string,string>={succeeded:'成功',failed:'失败',cancelled:'取消'};
function Journal({events,names}:{events:Event[];names:Record<string,string>}) {
  return <ol className="comparison-events">{events.map(event=><li key={event.seq}>
    <small>#{event.seq} · {new Date(event.at).toLocaleString()}</small><br/>
    {kinds[event.type]??event.type} {event.state && (names[event.state]??event.state)} <bdi>{event.name}</bdi>
    {event.outcome && ' · '+(outcomes[event.outcome]??event.outcome)}
    {event.elapsed_ms!==undefined && ' · '+event.elapsed_ms+' ms'}
    {event.reason && ' · '+event.reason}
    {event.call_id && <div>调用 <bdi>{event.call_id}</bdi></div>}
    {event.attempt_id && <small>尝试 {event.attempt_id}</small>}
  </li>)}</ol>;
}

export function CandidateResult({saved,item,deploymentId,expanded,expand,message,names,denied,baseline,pin}:{
  saved:Comparison;item:Item;deploymentId:string;expanded:boolean;expand:()=>void;
  message:(code:string)=>string;names:Record<string,string>;denied:()=>void;
  baseline:Baseline|undefined;pin:(value:Baseline|undefined)=>void;
}) {
  const [latest,setDetail]=useState<ComparisonRun>();
  // Retention can advance without a run revision change. Neither an older
  // page nor a late refresh may bring back events below the known floor.
  const [floor,setFloor]=useState(0);
  const [issue,setIssue]=useState('');
  const [retry,setRetry]=useState(0);
  const [older,setOlder]=useState<ComparisonRun>();
  const [paging,setPaging]=useState(false);
  const [pageIssue,setPageIssue]=useState('');
  // A failed lookup invalidates both the current view and any older page
  // still in transit. A retry starts from the latest authorized snapshot.
  const generation=useRef(0);
  const pageGeneration=useRef(0);
  function unavailable(error:string) {
    if(error!=='history_not_found' && error!=='invalid_workbench_response') return false;
    generation.current++;
    pageGeneration.current++;
    setDetail(undefined);
    setOlder(undefined);
    setPaging(false);
    setPageIssue('');
    setIssue(message(error));
    return true;
  }
  const {id,plan}=saved;
  const runId=item.run_id!;
  const candidate=plan.candidates.find(c=>c.session_id===item.root_id)!;
  useEffect(()=>{
    let active=true,timer:number|undefined,loading=false;
    async function read() {
      if(!active||loading) return;
      const current=generation.current;
      loading=true;
      window.clearTimeout(timer);
      let delay=5000;
      try {
        const result=await window.harniqo.comparison(deploymentId,{action:'result',id,runId,before:null});
        if(!active || current!==generation.current) return;
        if(!result.ok) {
          if(['access_denied','sign_in_required'].includes(result.error)) {
            active=false;
            denied();
            return;
          }
          if(unavailable(result.error)) return;
          setIssue(message(result.error));
        } else if('detail' in result) {
          const value=result.detail;
          setFloor(previous=>Math.max(previous,value.pruned_through));
          setDetail(previous=>previous && previous.revision>value.revision ? previous : value);
          setIssue('');
          if(value.ended_at) delay=0;
          else delay=3000;
        }
      } catch { if(active && current===generation.current) setIssue('读取运行时连接中断。'); }
      finally {
        loading=false;
        if(active && current===generation.current && delay) timer=window.setTimeout(()=>void read(),delay);
      }
    }
    void read();
    window.addEventListener('online',read);
    return ()=>{ active=false;window.clearTimeout(timer);window.removeEventListener('online',read); };
  },[id,runId,deploymentId,item.state,retry]);

  useEffect(()=>{
    if(!expanded) {
      setOlder(undefined);
      setPaging(false);
      setPageIssue('');
    }
    return ()=>{pageGeneration.current++;};
  },[expanded]);

  async function page(before:number) {
    const current=pageGeneration.current;
    setPaging(true);
    setPageIssue('');
    try {
      const result=await window.harniqo.comparison(deploymentId,{action:'result',id,runId,before});
      if(current!==pageGeneration.current) return;
      if(!result.ok) {
        if(['access_denied','sign_in_required'].includes(result.error)) denied();
        else if(!unavailable(result.error)) setPageIssue(message(result.error));
      } else if('detail' in result) {
        const value=result.detail;
        setFloor(previous=>Math.max(previous,value.pruned_through));
        setOlder(value);
      }
    } catch { if(current===pageGeneration.current) setPageIssue('未能读取更早的事件。'); }
    finally {if(current===pageGeneration.current) setPaging(false);}
  }
  const detail=latest && latest.pruned_through<floor ? {
    ...latest,pruned_through:floor,events:latest.events.filter(e=>e.seq>floor),
    next_before:latest.next_before && latest.next_before>floor+1 ? latest.next_before : null,
    preview:null,error:null,
  } : latest;
  const journal=older && older.pruned_through>=floor ? older : detail;
  const tools=detail?.events.filter(e=>e.type.startsWith('tool.'));
  return <>
    <p>运行 <bdi>{runId}</bdi></p>
    {issue && <p role="alert">{issue} {detail && '结果可能已过期。'}<button type="button" onClick={()=>setRetry(v=>v+1)}>重试读取</button></p>}
    {!detail && !issue && <p role="status">正在读取运行…</p>}
    {detail && journal && <>
      <p>计划模型 <bdi>{candidate.model}</bdi><br/>
        上报模型 <bdi>{detail.served_model??'未上报或记录冲突'}</bdi></p>
      {detail.served_model && detail.served_model!==candidate.model && <p role="alert">上报模型与计划不一致，请核对网关路由。</p>}
      {detail.input_matches ? <p>指令和附件一致 · {detail.input_sha256.slice(0,12)}</p>
        : <p role="alert">指令或附件与对比快照不一致，请勿按相同输入比较。</p>}
      {detail.state==='failed' && <p role="alert">运行失败 · {detail.error??'未记录错误码'}</p>}
      <h4>回复</h4>
      {!detail.output_text && detail.preview && <small>最近的流式片段，尚无完整回复</small>}
      <pre className="comparison-reply" dir="auto">{detail.output_text||detail.preview||(detail.output_text===''?'回复为空。':detail.ended_at?'未记录回复':'等待回复')}</pre>
      <h4>工具过程</h4>
      {tools?.length ? <Journal events={tools} names={names}/> : <p>最近事件中没有工具记录。</p>}
      {detail.next_before && <small>可在原始运行中翻阅更早的过程。</small>}
      {detail.pruned_through>0 && <p>截至 #{detail.pruned_through} 的事件已过保留期。</p>}
      <h4>产物</h4>
      {!detail.artifacts.length && <p>暂无已发布产物。</p>}
      {detail.artifacts.map(a=><details key={a.id}>
        <summary><bdi>{a.filename}</bdi> · {a.size_bytes} 字节</summary>
        <p>SHA-256 {a.sha256}</p><p>尝试 {a.attempt_id}</p>
      </details>)}
      {detail.more_artifacts && <p>仅列出前 64 项。</p>}
      {!expanded && <button type="button" onClick={expand}>查看原始运行</button>}
      {expanded && <section aria-label="原始运行">
        <h4>原始运行 · {names[detail.state]} · 版本 {detail.revision}</h4>
        <p>对比 {id} · 候选 {detail.root_id}</p>
        <p>会话 {detail.session_id} · 工作区 {detail.workspace_id}</p>
        <p>输入快照 {detail.input_snapshot_id} · 摘要 {detail.input_sha256}</p>
        <p>部署版本 {detail.deployment_revision_id} · 配置版本 {detail.configuration_revision_id}</p>
        <p>执行尝试 {detail.attempt_id??'尚未分配'} · 受理于 {new Date(detail.accepted_at).toLocaleString()}</p>
        {!!detail.artifacts.length && <ArtifactList onAccessLost={denied} runId={runId} projectId={plan.project_id}
          baseline={baseline} pin={pin} message={message}/>}
        <h4>运行事件 · 从新到旧</h4>
        {journal.events.length ? <Journal events={journal.events} names={names}/> : <p>暂无可查事件。</p>}
        {pageIssue && <p role="alert">{pageIssue}</p>}
        {journal.next_before && <button type="button" disabled={paging} onClick={()=>void page(journal.next_before!)}>更早事件</button>}
        {older && journal===older && <button type="button" disabled={paging} onClick={()=>{setOlder(undefined);setPageIssue('');}}>最新事件</button>}
      </section>}
    </>}
  </>;
}
