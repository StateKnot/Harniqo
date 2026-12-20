import { useEffect, useRef, useState } from 'react';
import type { BranchFile, BranchRef, BranchRequest, HarnessDeployment, SessionBranch } from '../shared/interface';
import { PageButtons, usePages } from './directory-pages';
import { labels, diagnostics } from './deployment-preparations';

type Props = {
  root: HarnessDeployment; targets: HarnessDeployment[]; branch?: SessionBranch;
  runId?: string; disabled: boolean; dirty: boolean;
  select: (id: string, sessionId?: string, request?: BranchRequest, key?: string) => Promise<string | undefined>;
  message: (code: string) => string;
};
const unavailable = () => ({ ok: false, error: 'business_unavailable' }) as const;

function Directory({ root, branch, select, disabled, message }: Props) {
  const pages = usePages();
  const [result, setResult] = useState<Awaited<ReturnType<typeof window.harniqo.listSessionBranches>>>();
  const [issue, setIssue] = useState<string>();
  useEffect(() => {
    let active = true;
    setResult(undefined);
    void window.harniqo.listSessionBranches(root.id, pages.cursor ?? undefined).catch(unavailable)
      .then(value => { if (active) setResult(value); });
    return () => { active = false; };
  }, [root.id, pages.key]);
  async function open(item: BranchRef) {
    setIssue(await select(root.id, item.sessionId));
  }
  return <div>
    <button type="button" onClick={pages.reload}>刷新分支列表</button>
    {!result && <p role="status">正在读取分支…</p>}
    {result && !result.ok && <p role="alert">{message(result.error)}</p>}
    {issue && <p role="alert">{message(issue)}</p>}
    {result?.ok && <>
      {!result.branches.length && <p>此部署暂无分支。</p>}
      {result.branches.map(item => <div className="branch-row" key={item.sessionId}>
        <span>{new Date(item.createdAt).toLocaleString()} · {labels[item.preparation.state]}<br/>
          会话 <bdi>{item.sessionId}</bdi> · 来源运行 <bdi>{item.sourceRunId}</bdi></span>
        <button type="button" disabled={disabled || branch?.sessionId === item.sessionId}
          onClick={() => void open(item)}>{branch?.sessionId === item.sessionId ? '当前分支' : '打开分支'}</button>
      </div>)}
      <PageButtons pages={pages} next={result.nextCursor} />
    </>}
  </div>;
}

function Creator({ root, targets, runId, select, disabled, message }: Props & {runId: string}) {
  const [destination, setDestination] = useState(root.id);
  const [includePrompt, setIncludePrompt] = useState(false);
  const [summary, setSummary] = useState('');
  const [files, setFiles] = useState<BranchFile[]>();
  const [checked, setChecked] = useState<string[]>([]);
  const [issue, setIssue] = useState<string>();
  const last = useRef<{ body: string; key: string } | undefined>(undefined);
  const target = targets.find(item => item.id === destination && item.projectId === root.projectId);
  useEffect(() => {
    let active = true;
    void window.harniqo.readBranchInputs(runId).catch(unavailable).then(result => {
      if (!active) return;
      if (result.ok) setFiles(result.files);
      else setIssue(result.error);
    });
    return () => { active = false; };
  }, [runId]);
  async function create() {
    if (!target || !files) return;
    const input = { deploymentId: target.id, rootSessionId: target.sessionId, runId, includePrompt, summary, fileIds: checked };
    const body = JSON.stringify(input);
    if (last.current?.body !== body) last.current = { body, key: window.crypto.randomUUID() };
    setIssue(await select(target.id, undefined, input, last.current.key));
  }
  return <div className="branch-create">
    <p>来源运行 <bdi>{runId}</bdi></p>
    <p>新建独立工作区，仅带入选中的内容。原会话记忆、工具状态和其他文件不会转移。创建后仍需确认下发。</p>
    <label>目标部署
      <select value={destination} disabled={disabled} onChange={e => { setDestination(e.currentTarget.value); setChecked([]); }}>
        {targets.filter(item => item.projectId === root.projectId).map(item =>
          <option key={item.id} value={item.id} disabled={item.canSubmit === false}>{item.name} · {item.harness}</option>)}
      </select>
    </label>
    <label><input type="checkbox" checked={includePrompt} disabled={disabled}
      onChange={e => setIncludePrompt(e.currentTarget.checked)}/> 带入来源指令</label>
    <label>交接摘要（可选）
      <textarea rows={3} maxLength={8192} value={summary} disabled={disabled} onChange={e => setSummary(e.currentTarget.value)}/>
    </label>
    {files?.map(file => <label key={file.id}>
      <input type="checkbox" disabled={disabled || !target?.canUpload} checked={checked.includes(file.id)}
        onChange={e => setChecked(e.currentTarget.checked ? [...checked, file.id] : checked.filter(id => id !== file.id))}/>
      <bdi>{file.name}</bdi> · {file.sizeBytes.toLocaleString()} 字节
    </label>)}
    {!!files?.length && !target?.canUpload && <p>该目标不支持传递文件。</p>}
    {issue && <p role="alert">{message(issue)}{last.current && ' 若回执未确认，可原样重试或查看目标部署的分支列表。'}</p>}
    <button type="button" onClick={() => void create()} disabled={disabled || !target || target.canSubmit === false || !files
      || (!!checked.length && !target.canUpload)}>创建并打开分支</button>
  </div>;
}

export function SessionBranches(props: Props) {
  const { root, branch, runId, disabled, dirty, select, message } = props;
  const [panel, setPanel] = useState<'list'|'create'>();
  const [issue, setIssue] = useState<string>();
  const prep = branch?.preparation;
  return <section aria-label="会话分支" className="session-branches">
    {branch && prep && <>
      <p role="status">当前分支 · {labels[prep.state]} {prep.diagnostic_code && diagnostics[prep.diagnostic_code]}</p>
      <p>来源部署 <bdi>{branch.sourceDeploymentId}</bdi> · 会话 <bdi>{branch.sourceSessionId}</bdi><br/>
        来源运行 <bdi>{branch.sourceRunId}</bdi> · 独立工作区 <bdi>{branch.workspaceId}</bdi></p>
      <details><summary>查看带入内容</summary>
        <p>来源指令 · {branch.sourcePrompt ?? '未选择'}</p><p>交接摘要 · {branch.summary || '未填写'}</p>
        {branch.files.map(f => <p key={f.id}><bdi>{f.name}</bdi> · {f.sizeBytes.toLocaleString()} 字节</p>)}
      </details>
      <button type="button" disabled={disabled} onClick={async () => setIssue(await select(root.id, branch.sessionId))}>刷新分支状态</button>
      <button type="button" disabled={disabled || dirty} onClick={async () => setIssue(await select(root.id))}>返回主会话</button>
    </>}
    <button type="button" aria-expanded={panel === 'list'} onClick={() => setPanel(panel === 'list' ? undefined : 'list')}>会话分支</button>
    {runId && <button type="button" aria-expanded={panel === 'create'} onClick={() => setPanel(panel === 'create' ? undefined : 'create')}>从选中运行创建分支</button>}
    {issue && <p role="alert">{message(issue)}</p>}
    {dirty && (panel || branch) && <p>请先发送或清空草稿并移除本地附件，再切换会话。</p>}
    {panel === 'list' && <Directory {...props} disabled={disabled || dirty}/>}
    {panel === 'create' && runId && <Creator key={runId} {...props} runId={runId} disabled={disabled || dirty}/>}
  </section>;
}
