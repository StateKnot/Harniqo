import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RunFile } from '../shared/interface';
import { previewFormat, previewLimit } from '../shared/preview';
import { ArtifactPreview, type Inspected } from './artifact-preview';
import { runDate } from './run-history';

export type Baseline = { projectId: string; runId: string; id: string; sha256: string };

function supported(file: RunFile) {
  const format = previewFormat(file.name);
  return !!format && file.sizeBytes <= previewLimit(format);
}

type Scope={runId:string;projectId:string;message:(error:string)=>string;onAccessLost:(error:string)=>void};

function inputReference(file:RunFile) {
  return 'snapshotId' in file ? {snapshotId:file.snapshotId,sha256:file.sha256} : undefined;
}

export function RunInputs(props:Scope) {
  const [expanded,setExpanded]=useState(false);
  return <details onToggle={event=>setExpanded(event.currentTarget.open)}>
    <summary>查看输入附件</summary>
    {expanded && <ArtifactList {...props} inputs/>}
  </details>;
}

type FileListProps = Scope & (
  {inputs:true;baseline?:never;pin?:never} |
  {inputs?:false;baseline:Baseline|undefined;pin:(value:Baseline|undefined)=>void}
);

export function ArtifactList(props: FileListProps) {
  // A different card can change the shared baseline during a preview or save.
  // Unmount the old state so late replies cannot populate the new comparison.
  const {projectId, runId, inputs, baseline} = props;
  const scope = JSON.stringify([projectId,runId,inputs,baseline?.projectId,baseline?.runId,baseline?.id,baseline?.sha256]);
  return <ScopedFiles key={scope} {...props}/>;
}

function ScopedFiles({runId, projectId, baseline, pin, message, inputs, onAccessLost}: FileListProps) {
  // A picker or preview may finish after navigation. Never discard a different
  // task, and do not refetch files when only the parent callback changes.
  const discard = useRef<typeof onAccessLost | undefined>(undefined);
  useLayoutEffect(() => {
    discard.current = onAccessLost;
    return () => { discard.current = undefined; };
  }, [onAccessLost]);
  const heading=useRef<HTMLHeadingElement>(null);
  const title=inputs?'输入附件':'运行产物';
  const [artifacts, setArtifacts] = useState<RunFile[]>();
  const [origin, setOrigin] = useState<RunFile[]>();
  const [issue, setIssue] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState('');
  const [saved, setSaved] = useState<string>();
  const [current, setCurrent] = useState<Inspected>();
  const [previous, setPrevious] = useState<Inspected>();
  const base = origin?.find(file => file.id === baseline?.id && file.sha256 === baseline.sha256);
  useEffect(() => {
    let active = true;
    setArtifacts(undefined);
    setOrigin(undefined);
    setIssue(undefined);
    setCurrent(undefined);
    setPrevious(undefined);
    setSaved(undefined);
    async function refresh() {
      if(inputs) {
        const result=await window.harniqo.listHarnessInputs(runId)
          .catch(()=>({ok:false,error:'business_unavailable'}) as const);
        if (!active) return;
        if (result.ok) setArtifacts(result.files);
        else failed(result.error);
        return;
      }
      const list = (id: string) => window.harniqo.listHarnessArtifacts(id)
        .catch(() => ({ok:false,error:'business_unavailable'}) as const);
      const result = await list(runId);
      if (!active) return;
      if (!result.ok) { failed(result.error); return; }
      setArtifacts(result.artifacts);
      if (!baseline || baseline.projectId !== projectId) return;
      const initial = baseline.runId === runId ? result : await list(baseline.runId);
      if (!active) return;
      if (!initial.ok || !initial.artifacts.some(f => f.id === baseline.id && f.sha256 === baseline.sha256)) {
        if (!initial.ok && (initial.error==='access_denied' || initial.error==='sign_in_required')) failed(initial.error);
        else setIssue(initial.ok ? 'history_not_found' : initial.error);
      } else setOrigin(initial.artifacts);
    }
    void refresh();
    return () => { active = false; };
  }, [runId, projectId, baseline, attempt, inputs]);

  function failed(error: string, comparing = false) {
    // A missing baseline can belong to a different run. It doesn't invalidate
    // the selected task. A project-level denial applies to both.
    if (error==='access_denied' || error==='sign_in_required' || (!comparing && error==='history_not_found')) {
      discard.current?.(error);
    }
    setIssue(error);
    if (['access_denied', 'sign_in_required', 'history_not_found', 'invalid_workbench_response',
      'files_unavailable', 'download_integrity_failed', 'download_unavailable'].includes(error)) {
      // Return to the file list only if the removed row still owns focus.
      const row=document.activeElement?.closest('li');
      if(row && heading.current?.closest('section')?.contains(row)) heading.current.focus();
      setCurrent(undefined);
      setPrevious(undefined);
      setOrigin(undefined);
      setArtifacts(undefined);
    }
  }

  async function save(file: RunFile) {
    if (busy) return;
    setBusy('正在下载并校验文件…'); setSaved(undefined); setIssue(undefined);
    const reference = 'snapshotId' in file ? {snapshotId:file.snapshotId,sha256:file.sha256}
      : {attemptId:file.attemptId,sha256:file.sha256,name:file.name};
    const result = await window.harniqo.saveHarnessArtifact(runId, file.id, reference)
      .catch(() => ({ ok: false, error: 'business_unavailable' }) as const);
    setBusy('');
    if (!result.ok) failed(result.error);
    else if (result.saved) setSaved(file.id);
  }

  async function load(file: RunFile, page: number, left: boolean) {
    if (busy) return;
    setBusy('正在校验并生成只读预览…'); setSaved(undefined); setIssue(undefined);
    if (!left && current?.file.id !== file.id) { setCurrent(undefined); setPrevious(undefined); }
    const result = await window.harniqo.previewHarnessArtifact(file.runId, file.id, file.sha256, page, inputReference(file))
      .catch(() => ({ ok: false, error: 'business_unavailable' }) as const);
    setBusy('');
    if (!result.ok) { failed(result.error,left); return; }
    const set = left ? setPrevious : setCurrent;
    set({file, page, result:result.preview});
  }

  const otherRun = base && base.runId !== runId;
  const removed = otherRun && artifacts ? origin?.filter(a => !artifacts.some(f => f.name === a.name)) : undefined;
  return <section className="workbench-artifacts" aria-label={title}>
    <div className="workbench-heading">
      <h4 ref={heading} tabIndex={-1}>{title}{artifacts && ' · ' + artifacts.length}</h4>
      <button type="button" disabled={!!busy} onClick={() => setAttempt(value => value + 1)}>{inputs?'刷新附件':'刷新产物'}</button>
    </div>
    {baseline && <div className="artifact-buttons">
      <span>比较基准 · {base ? <bdi>{base.name} · 运行 {base.runId}</bdi> : '等待校验'}</span>
      <button type="button" disabled={!!busy} onClick={() => pin(undefined)}>清除基准</button>
    </div>}
    {issue && <p role="alert">{message(issue)}</p>}
    {busy && <p role="status">{busy}</p>}
    {artifacts?.length === 0 && <p>{inputs?'本次任务没有输入附件。':'当前没有已发布的产物。'}</p>}
    {!!removed?.length && <p>仅基准任务有的文件 · {removed.map(f => <bdi key={f.id}>{f.name}　</bdi>)}</p>}
    {!!artifacts?.length && <>
      <p>支持 UTF-8 文本（1 MiB 内），以及 PNG、JPEG、PDF、DOCX、XLSX、PPTX（12 MiB 内）。网页与脚本只展示源码。保存后请自行确认文件来源。</p>
      <ul>{artifacts.map(file => {
        const before = otherRun && origin?.filter(a => a.name === file.name);
        const shown = current?.file.id === file.id;
        return <li key={file.id}>
          <strong><bdi>{file.name}</bdi></strong> · {file.sizeBytes.toLocaleString()} 字节
          {before && <strong> · {!before.length ? '新增' : before.some(a => a.sha256 === file.sha256) ? '相同' : '已更改'}</strong>}
          {'snapshotId' in file ? <p><bdi>{file.mediaType}</bdi> · 输入快照 <bdi>{file.snapshotId}</bdi></p> : <>
            <p><bdi>{file.mediaType}</bdi> · {runDate.format(new Date(file.publishedAt))}</p>
            <p>来源任务 <bdi>{file.runId}</bdi> · 执行尝试 <bdi>{file.attemptId}</bdi></p>
          </>}
          <p>SHA-256 <code>{file.sha256}</code></p>
          <div className="artifact-buttons">
            {supported(file) ? <button type="button" disabled={!!busy} onClick={() => {
              if (shown) { setCurrent(undefined); setPrevious(undefined); }
              else void load(file,1,false);
            }}>{shown ? '关闭预览' : '预览'}</button> : <span>此格式或大小仅支持保存</span>}
            <button type="button" aria-disabled={!!busy} aria-label={'保存文件 · '+file.name}
              onClick={() => void save(file)}>保存文件</button>
            {pin && file.id !== base?.id && <button type="button" disabled={!!busy} onClick={() => pin({projectId,runId,id:file.id,sha256:file.sha256})}>设为基准</button>}
            {shown && base && base.id !== file.id && supported(base) && !previous &&
              <button type="button" disabled={!!busy} onClick={() => void load(base,1,true)}>与基准对比</button>}
          </div>
          {saved === file.id && <p role="status"><bdi>{file.name}</bdi> · 文件已通过校验并保存。</p>}
          {shown && <ArtifactPreview current={current} previous={previous} load={load} busy={!!busy} />}
        </li>;
      })}</ul>
    </>}
  </section>;
}
