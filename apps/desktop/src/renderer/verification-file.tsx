import {useState} from 'react';
import type {TrialVerification,VerificationEvidence} from '@harniqo/client/runtime';

export const verdictLabels={passed:'通过',wrong_output:'输出不符',runtime_error:'运行出错',time_limit:'执行超时',output_limit:'输出超限'};
export function GradeChecks({grade,judge=false}:{grade:TrialVerification;judge?:boolean}) {
  return <>
    {grade.verdicts && <ol aria-label="代码测试结果">{grade.verdicts.map((x,i)=><li key={i}>{verdictLabels[x]}</li>)}</ol>}
    {grade.checks && <ol aria-label={judge?'模型评审结果':'评分检查项'}>{grade.checks.map((ok,i)=><li key={i}>{ok?'通过':'未通过'}</li>)}</ol>}
  </>;
}

const methods={
  libvirt_absent_after_confirmed_start:'已启动并确认停止',
  libvirt_absent_without_dispatch:'未派发，已确认实例不存在',
  libvirt_destroy_then_absent:'已强制停止并确认实例不存在',
};
const time=(s:string)=>new Date(s).toLocaleString();

type Props={id:string;projectId:string;ordinal:number;grade:TrialVerification;denied:()=>void};
export function VerificationFile({id,projectId,ordinal,grade,denied}:Props) {
  const [file,setFile]=useState<{evidence:VerificationEvidence;sha256:string}>();
  const [busy,setBusy]=useState(false);
  const [status,setStatus]=useState('');
  const [error,setError]=useState('');
  if(grade.state==='pending'||grade.state==='running') return null;
  async function load() {
    setBusy(true);setError('');setStatus('');
    const scope={id,projectId,ordinal,verificationId:grade.id};
    try {
      const result=await window.harniqo.experiment(file?{action:'exportEvidence',...scope,sha256:file.sha256}:
        {action:'evidence',...scope});
      if(!result.ok) {
        if(result.error==='access_denied'||result.error==='sign_in_required') {setFile(undefined);denied();return;}
        if(result.error==='invalid_workbench_response') {setFile(undefined);setError('证据校验未通过，已停止读取。');return;}
        if(result.error==='invalid_file_name') {setError('请保存为 .json 文件。');return;}
        throw Error();
      }
      if('evidence' in result) setFile(result);
      else if('exported' in result) setStatus(result.exported?'已保存评分证据，文件摘要与归档一致。':'已取消保存。');
      else throw Error();
    } catch {setError(file?'保存未完成，请核对权限和文件位置。':'暂时无法读取评分证据，请刷新进度后重试。');}
    finally {setBusy(false);}
  }
  const e=file?.evidence;
  return <div className="verification-file">
    {e && <div>
      <p><strong>归档已核对 · {e.score===null?'评分异常，无分数':e.score+' 分'}</strong></p>
      <p>发起评分 · {time(e.requested_at)}<br/>分配环境 · {time(e.issued_at)}
        <br/>记录结果 · {time(e.recorded_at)}<br/>完成结算 · {time(e.finished_at)}</p>
      {e.judge && <p>评审模型 · {e.judge.model}<br/>{e.judge.usage?
        '输入 '+e.judge.usage.prompt_tokens+' / 输出 '+e.judge.usage.completion_tokens+' tokens':'模型用量未知'}</p>}
      <p>停机核验 · {methods[e.stop.method]}<br/>{time(e.stop.confirmed_at)}</p>
      <p>归档 SHA-256 · {file.sha256}</p>
      <details><summary>核对试验、输入和环境</summary>
        <p>试验 ID · {e.trial_id}</p>
        <p>候选执行 ID · {e.agent_attempt_id}</p>
        <p>清单 SHA-256 · {e.manifest_sha256}</p>
        <p>输入 SHA-256 · {e.input_sha256}</p>
        <p>回复 SHA-256 · {e.output_sha256}</p>
        {e.artifact_sha256 && <p>产物 SHA-256 · {e.artifact_sha256}</p>}
        <p>环境配置 SHA-256 · {e.environment_sha256}</p>
        <p>停机证明 SHA-256 · {e.stop.proof_sha256}</p>
      </details>
    </div>}
    <button type="button" disabled={busy} onClick={()=>void load()}>{file?'保存评分证据 JSON':'查看评分证据'}</button>
    {status && <p role="status">{status}</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
