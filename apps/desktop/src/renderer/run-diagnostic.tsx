import { useEffect, useRef, useState } from 'react';
import type { DiagnosticPreview } from '../shared/interface';

export function RunDiagnostic({runId,message,onAccessLost}:{
  runId:string;message:(code:string)=>string;onAccessLost:(code:string)=>void;
}) {
  const [preview,setPreview]=useState<DiagnosticPreview>();
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  const [error,setError]=useState('');
  const ticket=useRef('');
  const alive=useRef(false);
  const discard=(id:string)=>{
    if (id) void window.harniqo.runDiagnostic({action:'discard',runId,ticket:id}).catch(()=>{});
  };
  useEffect(()=>{
    alive.current=true;
    return ()=>{alive.current=false;discard(ticket.current);};
  },[runId]);

  function close() {
    discard(ticket.current);
    ticket.current='';
    setPreview(undefined);
    setNotice('');
  }

  async function proceed() {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    const result=await window.harniqo.runDiagnostic(preview?{action:'save',runId,ticket:preview.ticket}:{action:'preview',runId})
      .catch(()=>({ok:false,error:'business_unavailable'} as const));
    if (!alive.current) {
      if (result.ok && 'preview' in result) discard(result.preview.ticket);
      return;
    }
    setBusy(false);
    if (!result.ok) {
      close();
      if (['access_denied','history_not_found','sign_in_required'].includes(result.error)) {
        onAccessLost(result.error);
        return;
      }
      setError(message(result.error));
    } else if ('preview' in result) {
      ticket.current=result.preview.ticket;
      setPreview(result.preview);
    } else if (result.saved) {
      ticket.current='';
      setPreview(undefined);
      setNotice('诊断包已保存到本机，未上传。');
    } else {
      setNotice('已取消保存，仍可检查预览。');
    }
  }
  return <section className="run-diagnostic" aria-label="脱敏诊断包">
    {preview && <>
      <h4>诊断包预览</h4>
      <p>下方是将保存的全部内容。包含构建版本、运行状态和可用的工具统计，已排除指令、回复、文件内容、凭据及服务器地址。</p>
      <pre tabIndex={0}>{preview.json}</pre>
      <p>SHA-256 <code>{preview.sha256}</code></p>
      <p>仅保存到你选择的位置。预览五分钟内有效，分享前请核对内容。</p>
    </>}
    <button type="button" disabled={busy} onClick={()=>void proceed()}>
      {busy?'正在核对…':preview?'保存诊断包到本机':'预览脱敏诊断包'}
    </button>
    {preview && <button type="button" disabled={busy} onClick={close}>关闭预览</button>}
    {error && <p role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}
