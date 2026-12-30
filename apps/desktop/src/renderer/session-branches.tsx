import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { harnessLabel } from '../shared/interface';
import { useTaskCapabilities } from './runtime-catalog';
import type { RequiredCapability, BranchFile, BranchRef, BranchRequest, HarnessDeployment, SessionBranch } from '../shared/interface';
import { PageButtons, usePages } from './directory-pages';
import { labels, diagnostics } from './deployment-preparations';

type Props = {
  root: HarnessDeployment; targets: HarnessDeployment[]; branch?: SessionBranch;
  runId?: string; reply?: string; disabled: boolean; dirty: boolean; chosen: RequiredCapability[];
  select: (id: string, sessionId?: string, request?: BranchRequest, key?: string) => Promise<string | undefined>;
  message: (code: string) => string;
};
const unavailable = () => ({ ok: false, error: 'business_unavailable' }) as const;

function route(item: BranchRef) {
  return item.sourceHarness && item.targetHarness
    ? harnessLabel(item.sourceHarness) + ' → ' + harnessLabel(item.targetHarness) : '会话分支';
}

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
        <span>{new Date(item.createdAt).toLocaleString()} · {route(item)} · {item.preparation ? labels[item.preparation.state] : '独立会话'}<br/>
          会话 <bdi>{item.sessionId}</bdi> · 来源运行 <bdi>{item.sourceRunId}</bdi></span>
        <button type="button" disabled={disabled || branch?.sessionId === item.sessionId}
          onClick={() => void open(item)}>{branch?.sessionId === item.sessionId ? '当前会话' : item.reservedFresh ? '打开交接' : '打开分支'}</button>
      </div>)}
      <PageButtons pages={pages} next={result.nextCursor} />
    </>}
  </div>;
}

const summaryLimit = 8192;

function Creator({ root, targets, runId, reply, select, disabled, message, chosen }: Props & {runId: string}) {
  const candidates = targets.filter(item => item.projectId === root.projectId);
  function reason(item: HarnessDeployment) {
    if (item.canSubmit === false) return '暂不可下发';
    if (item.handoffMode === 'reserved') return '已有待发交接';
    if (item.handoffMode === 'unavailable') return '无可用新会话';
    if (item.handoffMode === 'fresh' && item.harness === root.harness) return '仅接收其他 Harness';
  }
  const [destination, setDestination] = useState(() => reason(root) ? candidates.find(item => !reason(item))?.id ?? '' : root.id);
  const [includePrompt, setIncludePrompt] = useState(false);
  const [summary, setSummary] = useState('');
  const editor = useRef<HTMLTextAreaElement>(null);
  const excess = summary.length - summaryLimit;
  const [files, setFiles] = useState<BranchFile[]>();
  const [checked, setChecked] = useState<string[]>([]);
  const [issue, setIssue] = useState<string>();
  const last = useRef<{ body: string; key: string } | undefined>(undefined);
  const target = candidates.find(item => item.id === destination);
  const reserve = target?.handoffMode === 'fresh';
  const eligible = target && !reason(target) ? target : undefined;
  const checks = useTaskCapabilities(eligible, checked.length > 0, chosen);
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
    if (disabled || !eligible || !checks.ready || !files || excess > 0) return;
    const input = { deploymentId: eligible.id, rootSessionId: eligible.sessionId, runId, includePrompt, summary, fileIds: checked, ...(reserve ? { reserveFresh: true as const } : {}) };
    const body = JSON.stringify(input);
    if (last.current?.body !== body) last.current = { body, key: window.crypto.randomUUID() };
    setIssue(await select(eligible.id, undefined, input, last.current.key));
  }
  return <div className="branch-create">
    <p>来源运行 <bdi>{runId}</bdi></p>
    <p>仅带入选中的内容。原会话记忆、工具状态和其他文件不会转移。打开后需确认下发。</p>
    <label>目标部署
      <select value={destination} disabled={disabled} onChange={e => { setDestination(e.currentTarget.value); setChecked([]); setIssue(undefined); }}>
        {!target && <option value="" disabled>选择可用部署</option>}
        {candidates.map(item =>
          <option key={item.id} value={item.id} disabled={!!reason(item)}>{item.name} · {harnessLabel(item.harness)}{reason(item) && ' · ' + reason(item)}</option>)}
      </select>
    </label>
    {!candidates.some(item => !reason(item)) && <p>本项目暂无可用目标。请选择允许新建分支的部署，或准备其他 Harness 的独立新会话。</p>}
    {target && !reason(target) && <p>{harnessLabel(root.harness)} → {harnessLabel(target.harness)} · {reserve
      ? '将预留该部署从未执行过的独立会话。预留后只能用于本次交接。' : '将新建独立工作区和会话。'}</p>}
    {eligible && <>
      {!checks.data ? <p role="status">正在核对目标能力…</p>
        : !checks.data.ok ? <p role="alert">{message(checks.data.error)}</p>
        : !checks.ready && <p role="alert">目标未满足「{checks.missingLabel}」。请核对任务要求或更换部署。</p>}
      <button type="button" disabled={disabled || !checks.data} onClick={checks.refresh}>刷新目标能力</button>
    </>}
    <label><input type="checkbox" checked={includePrompt} disabled={disabled}
      onChange={e => setIncludePrompt(e.currentTarget.checked)}/> 带入来源指令</label>
    {reply && <div>
      <button type="button" disabled={disabled || !!summary} onClick={() => {
        setSummary(reply);
        editor.current?.focus();
      }}>将回复填入摘要</button>
      <small>可编辑后再交接。请核对内容，移除不需要发给目标的部分。</small>
    </div>}
    <label>交接摘要（可选）
      <textarea ref={editor} rows={3} maxLength={summaryLimit} value={summary} disabled={disabled}
        aria-invalid={excess > 0} onChange={e => setSummary(e.currentTarget.value)}/>
    </label>
    {excess > 0 && <p role="alert">摘要超出 {excess} 个字符，请精简到 {summaryLimit} 个字符以内再交接。</p>}
    {files?.map(file => <label key={file.id}>
      <input type="checkbox" disabled={disabled || (!checks.canAttach && !checked.includes(file.id))} checked={checked.includes(file.id)}
        onChange={e => setChecked(e.currentTarget.checked ? [...checked, file.id] : checked.filter(id => id !== file.id))}/>
      <bdi>{file.name}</bdi> · {file.sizeBytes.toLocaleString()} 字节
    </label>)}
    {!!files?.length && checks.data?.ok && !checks.canAttach && <p>该目标不支持传递文件。</p>}
    {issue && <p role="alert">{message(issue)}{last.current && ' 若回执未确认，可原样重试或查看目标部署的分支列表。'}</p>}
    <button type="button" onClick={() => void create()} disabled={disabled || !eligible || !checks.ready || !files || excess > 0}>{reserve ? '预留并打开交接' : '创建并打开分支'}</button>
  </div>;
}

export function SessionBranches({ref,...props}: Props & {ref?: Ref<() => void>}) {
  const { root, branch, runId, disabled, dirty, select, message } = props;
  const [panel, setPanel] = useState<'list'|'create'>();
  const createButton = useRef<HTMLButtonElement>(null);
  useImperativeHandle(ref,()=>()=>{
    if (!runId || disabled) return;
    setPanel('create');
    createButton.current?.focus({preventScroll:true});
    createButton.current?.scrollIntoView({block:'start'});
  },[runId,disabled]);
  const [issue, setIssue] = useState<string>();
  const prep = branch?.preparation;
  return <section aria-label="会话分支" className="session-branches">
    {!branch && root.handoffMode === 'reserved' && <button type="button" disabled={disabled || dirty}
      onClick={async () => setIssue(await select(root.id, root.sessionId))}>打开待发送交接</button>}
    {branch && <>
      <p role="status">{route(branch)} · {prep ? labels[prep.state] : branch.hasRuns ? '已下发' : '请核对内容后下发'}
        {prep?.diagnostic_code && diagnostics[prep.diagnostic_code]}</p>
      <p>目标会话 <bdi>{branch.sessionId}</bdi></p>
      <p>来源部署 <bdi>{branch.sourceDeploymentId}</bdi> · 会话 <bdi>{branch.sourceSessionId}</bdi><br/>
        来源运行 <bdi>{branch.sourceRunId}</bdi> · 独立工作区 <bdi>{branch.workspaceId}</bdi></p>
      <details><summary>查看带入内容</summary>
        <p>来源指令 · {branch.sourcePrompt ?? '未选择'}</p><p>交接摘要 · {branch.summary || '未填写'}</p>
        {branch.files.map(f => <p key={f.id}><bdi>{f.name}</bdi> · {f.sizeBytes.toLocaleString()} 字节</p>)}
      </details>
      <button type="button" disabled={disabled} onClick={async () => setIssue(await select(root.id, branch.sessionId))}>刷新分支状态</button>
      {!branch.reservedFresh && <button type="button" disabled={disabled || dirty} onClick={async () => setIssue(await select(root.id))}>返回主会话</button>}
    </>}
    <button type="button" aria-expanded={panel === 'list'} onClick={() => setPanel(panel === 'list' ? undefined : 'list')}>会话分支</button>
    {runId && <button ref={createButton} type="button" aria-expanded={panel === 'create'} onClick={() => setPanel(panel === 'create' ? undefined : 'create')}>创建分支或切换 Harness</button>}
    {issue && <p role="alert">{message(issue)}</p>}
    {dirty && !branch && root.handoffMode === 'reserved'
      ? <p role="alert">此会话已预留。请先复制并清空原草稿，移除本地附件，再打开交接。</p>
      : dirty && (panel || branch) && <p>请先发送或清空草稿并移除本地附件，再切换会话。</p>}
    {panel === 'list' && <Directory {...props} disabled={disabled || dirty}/>}
    {panel === 'create' && runId && <Creator key={runId} {...props} runId={runId} disabled={disabled || dirty}/>}
  </section>;
}
