import {useImperativeHandle,useRef,useState,type Ref} from 'react';
import type {ExperimentManifest,ExperimentProgress,JudgeVerifier,TrialReview,TrialReviewPage,TrialVerification} from '@harniqo/client/runtime';

const decisions={pass:'通过',fail:'未通过',uncertain:'无法判断'};
const terminal=(v:TrialVerification)=>['passed','failed','verifier_error'].includes(v.state);
export const reviewable=(t:ExperimentProgress['items'][number])=>
  !!t.verification && terminal(t.verification) && (!t.judge||terminal(t.judge));
export type ReviewTarget={ordinal:number;back:()=>void};
export type OpenReview=(target:ReviewTarget)=>void;
type Props={
  ref:Ref<OpenReview>;
  plan:ExperimentManifest;progress:ExperimentProgress;denied:()=>void;refresh:()=>void;
  errorMessage:(code:string)=>string;gradeReasons:Map<string,string>;
};

export function TrialReviews({ref,plan,progress,denied,refresh,errorMessage,gradeReasons}:Props) {
  const panel=useRef<HTMLDetailsElement>(null);
  const [source,setSource]=useState<ReviewTarget>();
  const [selection,select]=useState<number>();
  const [page,show]=useState<TrialReviewPage>();
  const [busy,setBusy]=useState(false);
  const [issue,setIssue]=useState('');
  const [decision,decide]=useState<TrialReview['decision']|''>('');
  const [reason,explain]=useState('');
  const [requestKey,rotate]=useState(()=>crypto.randomUUID());
  const [confirmed,confirm]=useState(false);
  const [stale,setStale]=useState(false);
  const [needsCheck,setNeedsCheck]=useState(false);
  const id=progress.experiment_id,projectId=plan.dataset.project_id;
  const ready=progress.items.filter(reviewable);
  const unreviewed=ready.filter(t=>!t.review_count);
  const chosen=ready.find(t=>t.ordinal===selection)??unreviewed[0]??ready[0];
  const label=(ordinal:number)=>{
    const t=plan.trials[ordinal-1]!;
    const pin=plan.candidates[t.candidate-1]!.pin;
    return '试验 '+ordinal+' · 任务 '+t.task+' · 候选 '+t.candidate+(pin?' '+pin.name:'')+' · 第 '+t.repetition+' 次';
  };
  const edit=()=>{rotate(crypto.randomUUID());confirm(false);};
  // Keep one editor and one pending review key per open experiment.
  useImperativeHandle(ref,()=>target=>{
    if(!panel.current) return;
    panel.current.open=true;
    panel.current.querySelector('summary')?.focus();
    setSource(target);
    if(busy || decision || reason) return;
    show(undefined);
    setStale(false);setNeedsCheck(false);edit();
    void open(target.ordinal);
  });
  function failure(error:string) {
    if(error==='access_denied'||error==='sign_in_required') {show(undefined);denied();return;}
    if(error==='experiment_changed') {setStale(true);setIssue('人审记录有变化，请刷新后核对新意见。');return;}
    setIssue(errorMessage(error));
  }
  async function open(ordinal:number,before:number|null=null) {
    if(busy) return;
    setBusy(true);setIssue('');select(ordinal);
    try {
      const response=await window.harniqo.experiment({action:'reviews',projectId,id,ordinal,before});
      if(!response.ok) {failure(response.error);return;}
      if(!('reviews' in response)) throw Error();
      const result=response.reviews;
      if(before!==null && page) {
        if(result.revision!==page.revision||result.evidence_sha256!==page.evidence_sha256) {
          failure('experiment_changed');return;
        }
        show({...page,records:[...page.records,...result.records],next_before:result.next_before});
      } else {
        // A read alone must not turn an uncertain write into a new opinion.
        // Refreshing an unchanged page preserves the original retry key.
        if(page && (page.revision!==result.revision || page.evidence_sha256!==result.evidence_sha256)
          && (decision || reason)) setNeedsCheck(true);
        setStale(false);show(result);confirm(false);
      }
    } catch {setIssue('未能读取人审证据，请重试。');}
    finally {setBusy(false);}
  }
  async function save() {
    if(!page||!decision||!reason.trim()||busy||stale||needsCheck) return;
    setBusy(true);setIssue('');
    try {
      const response=await window.harniqo.experiment({action:'review',projectId,id,key:requestKey,
        body:{ordinal:page.evidence.ordinal,revision:page.revision,evidence_sha256:page.evidence_sha256,decision,reason:reason.trim()}});
      if(!response.ok) {failure(response.error);return;}
      if(!('review' in response)) throw Error();
      show({...page,revision:response.review.revision,records:[response.review,...page.records]});
      decide('');explain('');rotate(crypto.randomUUID());confirm(true);refresh();
    } catch {setIssue('未收到保存回执。保留原意见重试可找回记录。');}
    finally {setBusy(false);}
  }
  const e=page?.evidence;
  const rating=(v:TrialVerification,title:string,policy:JudgeVerifier|undefined)=><div>
    <strong>{title} · {v.state==='passed'?'通过':v.state==='failed'?'未通过':'评分异常'}</strong>
    {v.reason && v.reason!=='matched' && <p>{gradeReasons.get(v.reason)??v.reason}</p>}
    {policy && <p>评审模型 · {policy.model}</p>}
    {policy && <ol>{policy.rubric.map((s,i)=><li key={i}>{s} · {v.checks?.[i]===undefined?'无结论':v.checks[i]?'通过':'未通过'}</li>)}</ol>}
    {!policy && v.checks && <p>逐项检查 · {v.checks.map(ok=>ok?'通过':'未通过').join(' / ')}</p>}
    {v.verdicts && <p>代码用例 · {v.verdicts.join(' / ')}</p>}
  </div>;
  return <details className="trial-reviews" ref={panel}>
    <summary>抽样人审 · 可复核 {ready.length} 项 · 未复核 {unreviewed.length} 项</summary>
    {source && <button type="button" onClick={()=>{source.back();setSource(undefined);}}>
      返回报告中的试验 {source.ordinal}</button>}
    {busy && <p role="status">正在处理试验 {selection} 的人审记录…</p>}
    {source && page && source.ordinal!==page.evidence.ordinal && <p role="alert">
      {decision||reason ? '试验 '+page.evidence.ordinal+' 有未保存的人审意见。请先保存或放弃草稿。' : ''}
      当前仍在查看试验 {page.evidence.ordinal}。请返回报告重新打开试验 {source.ordinal}。
    </p>}
    {!ready.length && <p>自动评分结束后可复核，评分异常也会保留。</p>}
    {chosen && !page && <fieldset disabled={busy}>
      <label>复核对象<select value={chosen.ordinal} onChange={event=>select(Number(event.currentTarget.value))}>
        {ready.map(item=><option key={item.ordinal} value={item.ordinal}>{label(item.ordinal)} · {item.review_count?'已审 '+item.review_count+' 次':'未复核'}</option>)}
      </select></label>
      <div className="actions">
        <button type="button" onClick={()=>void open(chosen.ordinal)}>查看候选回复与评分</button>
        <button type="button" disabled={!unreviewed.length} onClick={()=>void open(unreviewed[Math.floor(Math.random()*unreviewed.length)]!.ordinal)}>随机抽取未复核项</button>
      </div>
    </fieldset>}
    {page && e && <article>
      <h4>{label(e.ordinal)}</h4>
      <p>任务指令</p><pre>{e.prompt}</pre>
      <p>成功条件 · {e.success_condition}</p>
      <p>候选回复</p><pre>{e.output||'（空回复）'}</pre>
      {rating(e.verification,e.policy&&!e.judge?'模型评审':'客观评分',e.judge?undefined:e.policy)}
      {e.judge && rating(e.judge,'附加模型评审',e.policy)}
      <details><summary>核对评分证据</summary>
        <p>Run · {e.run_id}</p><p>执行 ID · {e.agent_attempt_id}</p>
        <p>评分 ID · {e.verification.id}</p>{e.judge && <p>模型评审 ID · {e.judge.id}</p>}
        <p>回复 SHA-256 · {e.output_sha256}</p>{e.artifact_sha256 && <p>产物 SHA-256 · {e.artifact_sha256}</p>}
        <p>证据 SHA-256 · {page.evidence_sha256}</p>
      </details>
      <h4>人审记录 · {page.revision} 条</h4>
      {page.records.map(r=><div className="review-note" key={r.id}>
        <b>第 {r.revision} 条 · {decisions[r.decision]}</b>
        <p>{new Date(r.created_at).toLocaleString()} · {r.author_id}</p><pre>{r.reason}</pre>
      </div>)}
      {page.next_before && <button disabled={busy} onClick={()=>void open(e.ordinal,page.next_before)}>加载更早意见</button>}
      {needsCheck && <>
        <p role="alert">人审记录或评分证据已更新。请核对最新记录，若原意见已保存，可放弃草稿并返回抽样。</p>
        <button type="button" disabled={busy||stale} onClick={()=>{edit();setNeedsCheck(false);}}>核对后继续编辑</button>
      </>}
      <fieldset disabled={busy||stale||needsCheck}>
        <legend>追加人审意见，保留原评分</legend>
        <label>结论<select value={decision} onChange={event=>{edit();decide(event.currentTarget.value as typeof decision);}}>
          <option value="">请选择</option>
          {Object.entries(decisions).map(([key,label])=><option key={key} value={key}>{label}</option>)}
        </select></label>
        <label>复核理由<textarea rows={3} maxLength={1024} value={reason} onChange={event=>{edit();explain(event.currentTarget.value);}}/></label>
        <button type="button" disabled={!decision||!reason.trim()} onClick={()=>void save()}>保存人审意见</button>
      </fieldset>
      {confirmed && <p role="status">人审意见已保存，原评分已保留。</p>}
      <button type="button" disabled={busy} onClick={()=>void open(e.ordinal)}>刷新人审记录</button>
      <button type="button" disabled={busy} onClick={()=>{
        show(undefined);decide('');explain('');setIssue('');setStale(false);setNeedsCheck(false);edit();
      }}>{reason||decision?'放弃草稿并返回抽样':'返回抽样'}</button>
    </article>}
    {issue && <p role="alert">{issue}</p>}
  </details>;
}
