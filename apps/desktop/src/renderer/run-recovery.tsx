import { useEffect, useRef, useState } from 'react';
import type { HarnessRun, RunRecovery } from '../shared/interface';

const guidance: Record<NonNullable<RunRecovery['category']>,string> = {
  uncertain:'执行状态未确认。平台仍在核对执行端，期间请勿重复下发。取消也需等待停止回执。',
  continuation:'原生会话无法续接。可在工作台选择可用的分支或其他 Harness，核对要带入的指令、摘要和文件后再下发。原会话状态不会自动迁移。',
  authorization:'执行前的项目授权已撤销，请联系项目管理员核对提交权限。',
  native_authorization:'原生服务拒绝了连接器的身份凭据。请由部署管理员核对账号、密码和访问权限。',
  model_mismatch:'原生会话或回复中的模型、提供方与部署配置不符，已拦截回复。请联系管理员核对会话和部署配置。',
  file_boundary:'文件权限或工作目录与部署配置不符，或文件操作超出审批范围。请先核对工作目录和权限，再确认文件名和内容与审批一致。仅在本次任务的输出目录新建文件。',
  model_authorization:'最近一次模型请求未获授权，请由部署管理员检查模型访问权限与凭据。',
  model_rate_limit:'最近一次模型请求受到限流，请等待服务额度恢复后再执行。',
  model:'最近一次模型请求返回错误，请检查模型服务、所选模型和请求限制。',
  budget:'执行额度触发限制。请在用量中核对限制项，调整配置后再下发。',
  execution_deadline:'已达到执行时限，宿主已确认停止任务。之前的操作可能已经生效，请先核对结果再决定是否重新执行。若使用 Hermes，在同一会话继续下发可能需要等待最多 5 分钟，让上一轮的会话锁自然到期。',
  execution:'执行失败。请核对下方时间线、工具结果和用量，确认已有操作的影响。',
};

type Props = {
  run:HarnessRun;
  offline:boolean;
  message:(code:string)=>string;
  accepted:(runId:string,acceptedAt:string)=>void;
};

function RerunConfirmation({id, sending, uncertain, execute, back}:{
  id:string; sending:boolean; uncertain:boolean; execute:()=>void; back:()=>void;
}) {
  const [notice,setNotice]=useState<string>();
  useEffect(()=>{
    // Reconcile a lost command receipt with its original key. It is not a new
    // decision to start another run, so don't gate it on a usage lookup.
    if (uncertain) return;
    let current=true;
    const unavailable='无法核对原任务的模型响应，可能仍有未结费用。请先查看本次用量。';
    void window.harniqo.readHarnessRunUsage(id).then(result=>{
      if (!current) return;
      if (!result.ok) {
        setNotice(unavailable);
        return;
      }
      if (!result.gateway) {
        setNotice('原任务无受管网关记录，无法确认模型请求是否全部返回。');
        return;
      }
      const count=result.gateway.authorizedRequests-result.gateway.confirmedResponses;
      setNotice(count>0 ? `原任务有 ${count} 次模型请求尚未确认响应，仍可能产生费用。建议先核对原任务用量。` : '');
    }).catch(()=>{
      if (current) setNotice(unavailable);
    });
    return ()=>{ current=false; };
  },[id,uncertain]);
  const loading=!uncertain && notice===undefined;
  return <>
    {loading && <p role="status">正在核对原任务的模型响应…</p>}
    {!uncertain && notice && <p role="alert">{notice}</p>}
    <p>将以原指令、配置和文件快照在当前会话创建新运行，启动新的执行尝试（Attempt）。可能重复写入或外部操作，并产生新费用。旧审批不会沿用。</p>
    <button type="button" disabled={sending || loading} onClick={execute}>{uncertain ? '重新确认原请求' : '确认再次执行'}</button>
    {!uncertain && <button type="button" disabled={sending} onClick={back}>返回</button>}
  </>;
}

export function RunRecoveryPanel({run,offline,message,accepted}:Props) {
  const [info,setInfo]=useState(run.recovery);
  const [error,setError]=useState('');
  const [pending,setPending]=useState<'confirm'|'uncertain'>();
  const uncertain = pending==='uncertain' || info?.rerunUnconfirmed;
  const confirming = uncertain || pending==='confirm';
  const [sending,setSending]=useState(false);
  const [checking,setChecking]=useState(false);
  const [refresh,setRefresh]=useState(0);
  const lock=useRef(false);
  const alive=useRef(true);
  const diagnosis=run.state==='failed' || run.state==='reconciling';
  useEffect(()=>{
    alive.current=true;
    return ()=>{ alive.current=false; };
  },[]);
  useEffect(()=>{ if (run.recovery) setInfo(run.recovery); },[run.recovery]);
  // A terminal stream frame can precede the detailed projection.
  useEffect(()=>{
    let active=true;
    if (!diagnosis || offline || (run.recovery && !refresh)) { setChecking(false); return; }
    setChecking(true);
    void window.harniqo.readHarnessRun(run.id).then(result=>{
      if (!active) return;
      if (result.ok && result.run.revision===run.revision && result.run.state===run.state) {
        setInfo(result.run.recovery);
        setError('');
        if (result.run.recovery?.nextRunId) setPending(undefined);
      } else {
        setInfo(undefined);
        setError(result.ok ? 'task_changed' : result.error);
      }
    }).catch(()=>{ if (active) setError('business_unavailable'); })
      .finally(()=>{ if (active) setChecking(false); });
    return ()=>{active=false;};
  },[run.id,run.revision,run.state,run.recovery,diagnosis,offline,refresh]);

  async function execute() {
    if (lock.current || checking || !confirming || !run.revision || !info?.canRerun || offline) return;
    lock.current=true;
    setSending(true);
    try {
      // The platform permits exactly one successor per failed Run. Both panels
      // and a newly opened desktop can reconstruct the same independent command.
      const key='rerun:'+run.id+':'+run.revision;
      const result=await window.harniqo.rerunHarnessRun(run.id,run.revision,key)
        .catch(()=>({ok:false,error:'business_unavailable'} as const));
      if (!alive.current) return;
      if (result.ok) {
        setInfo({...info,canRerun:false,nextRunId:result.runId});
        setPending(undefined);
        setError('');
        accepted(result.runId,result.acceptedAt);
      } else if (['business_unavailable','invalid_workbench_response','sign_in_required'].includes(result.error)) {
        setPending('uncertain');
        setChecking(true);
        setRefresh(n=>n+1);
      } else {
        setPending(undefined);
        setError(result.error);
        setInfo({...info,canRerun:false});
      }
    } finally {
      lock.current=false;
      setSending(false);
    }
  }

  if (!diagnosis && !run.recovery?.previousRunId) return null;
  const category=info?.category ?? run.failureHint ?? (run.state==='reconciling' ? 'uncertain' : 'execution');
  return <section aria-label="运行诊断与恢复" className="workbench-notice">
    {info?.previousRunId && <p>本次执行来自失败任务 <bdi>{info.previousRunId}</bdi>，原任务用量单独保留。</p>}
    {diagnosis && <>
      <strong>运行诊断</strong>
      <p>{checking && !run.failureHint ? '正在核对最新运行记录…' : guidance[category]}</p>
      {info?.lastEventAt && <p>最近持久化事件 · {new Date(info.lastEventAt).toLocaleString()}</p>}
      {error && <p role="alert">{message(error)}</p>}
      {info?.nextRunId ? <p role="status">已受理新运行 <bdi>{info.nextRunId}</bdi>，可在任务中心按编号查看。</p>
        : run.state==='failed' && <>
          {uncertain && <p role="status">提交回执未确认。{offline || error || !info?.canRerun || checking
            ? '请等待连接恢复或刷新诊断，暂勿另行下发。'
            : '尚未查到新运行。重新确认将沿用原请求编号。'}</p>}
          {!offline && !sending && !checking && <button type="button" onClick={()=>setRefresh(n=>n+1)}>刷新诊断</button>}
          {info?.canRerun && run.revision && !offline && !error && !checking && (confirming ?
            <RerunConfirmation id={run.id} sending={sending} uncertain={!!uncertain} execute={()=>void execute()} back={()=>setPending(undefined)}/>
          : <button type="button" onClick={()=>setPending('confirm')}>再次执行</button>)}
          {category!=='continuation' && !uncertain && !info?.canRerun && !offline && !error && !checking && <p>此记录当前无法直接重跑。请核对最新会话、部署和提交权限，或创建分支。</p>}
        </>}
    </>}
  </section>;
}
