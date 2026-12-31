import {isPluginHarness} from '@harniqo/client/harness-id';
import { useRunWithdrawal } from './use-run-page';
import { PendingLink, PendingNavigation } from './pending-navigation';
import { projectDirectory, projectLabels } from '../shared/workbench-projects';
import type { DesktopVersionRequirement, ListedDeployment } from '../shared/interface';
import { DelegatedStop } from './delegated-stop';
import { TeamPanel } from './team';
import {RetentionPanel} from './retention-settings';
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Datasets } from './datasets';
import { ComparisonPanel, ComparisonHistory, ComparisonNavigation } from './comparisons';
import {TaskDisposition} from './task-disposition';
import { RunDiagnostic } from './run-diagnostic';
import { RunRecoveryPanel } from './run-recovery';
import { CapabilityChecks, RuntimeCatalog, useCapabilities } from './runtime-catalog';
import type { WorkTask } from '../shared/interface';
import { TaskCenter } from './task-center';
import { ProjectInteractions } from './project-interactions';
import { QuestionInbox } from './question-inbox';
import { ToolApprovals } from './tool-approvals';
import { SessionBranches } from './session-branches';
import { harnessLabel } from '../shared/interface';
import type { RequiredCapability, BranchRequest, SessionBranch, HarnessUploadProgress, SelectedFile, HarnessDeployment, HarnessRun, HarnessRunHistoryItem, HarnessStopReceipt } from '../shared/interface';

import { ConfigurationFacts } from './configuration-facts';
import { ProjectDeploymentManagement } from './project-deployments';
import { AdmissionControls, useDeploymentAdmission } from './deployment-admission';
import { RunUsage } from './run-usage';
import { ProjectBudget } from './project-budget';
import { ArtifactList, RunInputs, type Baseline } from './artifact-list';
import { RunHistory } from './run-history';
import { ExecutionIdentity } from './run-identity';
import { RunActivity, RunProgress, RunTimeline } from './run-activity';

const maxInputLength = 16_384;
const initialReconnectInterval = 1_000;
const maxReconnectInterval = 10_000;

const errors: Record<string, string> = {
  comparison_unconfigured: '缺少可用的发布配置。请刷新部署，或请管理员为预绑定服务登记模型与环境。',
  comparison_changed: '候选、预算或输入已变化，请重新预览。',
  capability_unsupported: '所选部署未通过任务所需的能力检查。请刷新能力或更换部署，指令已保留。',
  branch_unsupported: '此目标不能准备独立工作区或不支持所选文件，请选择支持该能力的受管部署。',
  files_unavailable: '此部署尚未启用文件传输。请联系管理员。',
  file_limit_exceeded: '最多选择 16 个文件，单个不超过 64 MiB，总计不超过 256 MiB。',
  file_type_rejected: '只支持普通文件，不能选择文件夹或符号链接。',
  invalid_file_name: '文件名包含不支持的字符，请重命名后重新选择。',
  file_changed: '文件在读取过程中发生变化，请重新选择。',
  file_read_failed: '无法读取所选文件，请检查访问权限后重新选择。',
  file_selection_changed: '所选文件已失效，请重新选择。',
  file_selection_busy: '正在处理本次文件，请完成或确认提交后再修改。',
  upload_expired: '上传已过期，请移除并重新选择文件。',
  upload_integrity_failed: '上传内容校验失败，请重新选择文件。',
  preview_unsupported: '该文件无法安全预览，可能是格式不符、内容损坏、加密或超过限制。可保存原文件。打开前请确认来源。',
  diagnostic_expired: '运行记录已更新或预览已失效，请重新预览诊断包。',
  download_integrity_failed: '下载内容校验失败，未保存该文件。请重试。',
  download_unavailable: '未能完整读取文件。请刷新文件列表，确认仍有访问权限后重试。',
  api_origin_required: '请退出此客户端，重新登录时填写管理员提供的 HTTPS 业务接口地址。',
  business_unavailable: '暂时无法访问业务接口。请检查平台服务及网络连接。',
  submission_pending: '上次提交尚未确认，请查询原指令。',
  submission_changed: '提交记录已变化，请刷新部署。',
  submission_storage_unavailable: '无法读写本机提交记录。请检查磁盘空间和应用数据目录权限，再刷新部署。',
  sign_in_required: '请重新登录后继续。',
  access_denied: '当前账号无权执行此操作。请联系项目管理员。',
  idempotency_conflict: '本次提交编号与服务器记录冲突。',
  invalid_workbench_response: '业务接口返回的数据无法读取。请重试。',
  invalid_workbench_input: '业务接口拒绝了本次输入。请检查部署和指令内容。',
  handoff_changed: '交接状态已变化，本次未下发。请刷新分支状态或部署列表，核对历史后再发送。',
  handoff_already_sent: '此会话已有首条指令。已取消默认附带的交接文件，请核对历史后再继续。',
  deployment_changed: '部署已变更。请刷新部署列表后重新选择。',
  platform_draining: '平台升级期间暂停接收新任务。已接收的任务可继续查看和取消，请在恢复接单后再提交。',
  deployment_draining: '此部署正在排空，无法接收新指令。输入内容已保留。',
  version_incompatible: '客户端与平台版本不兼容。请使用管理员指定的客户端版本后重新登录。',
  platform_changed: '平台或恢复代次已变更。请重新登录，核对原任务状态后再操作。',
  cursor_expired: '此历史位置已失效。请回到最新记录。',
  history_not_found: '此记录已不可用。请刷新历史。',
  upload_quota_exceeded: '上传空间或待处理文件数已达上限。可返回编辑移除附件，或等额度恢复后继续上传。',
  organization_rate_limited: '组织请求过于频繁，请稍后重试。',
  quota_exceeded: '当前会话已有任务，或项目、组织的并发额度已用完。指令已保留。',
  budget_exceeded: '项目或组织的运行预算不足。指令已保留。',
  stop_revision_changed: '运行状态已变化，正在刷新。读取最新状态后可重新请求取消。',
  task_changed: '任务状态已变化，请刷新详情后查看最新记录。',
  user_action_required: '请在客户端手动确认操作。',
  run_already_terminal: '此运行已结束，正在读取最终结果。',
};


const statusLabels: Record<HarnessRun['state'], string> = {
  accepted: '已受理',
  queued: '排队中',
  provisioning: '正在准备执行环境',
  running: '执行中',
  waiting_approval: '等待审批',
  waiting_input: '等待补充输入',
  stopping: '正在停止',
  reconciling: '执行状态核对中',
  succeeded: '执行结束',
  failed: '执行失败',
  cancelled: '已取消',
};

type Catalog = { status: 'loading' } | { status: 'loaded'; deployments: ListedDeployment[]; legacyDirectory?: true }
  | { status: 'error'; error: string; version?: DesktopVersionRequirement };

type Command = { handoffSource?: string; requirements: RequiredCapability[]; key: string; deployment: HarnessDeployment; input: string; handles: string[]; transfer: boolean };
type StopCommand = { administratorReason?: string; key: string; runId: string; revision: number };
type StopOperation = { command: StopCommand } & (
  { status: 'sending' }
  | { status: 'unconfirmed' | 'rejected'; error: string }
  | { status: 'accepted'; receipt: HarnessStopReceipt }
);

type Execution = { status: 'idle' }
  | { status: 'sending'; command: Command }
  | { status: 'interrupted'; command: Command; error: string; progress: HarnessUploadProgress }
  | { status: 'rejected'; error: string; version?: DesktopVersionRequirement }
  | { status: 'unconfirmed'; command: Command; error: string; queryNotice?: string };

type HistoryPage = { status: 'loading' } | { status: 'loaded'; runs: HarnessRunHistoryItem[]; nextCursor: string | null }
  | { status: 'error'; error: string };

type RunSelection = HarnessRunHistoryItem & { submitted?: HarnessRun };
type RunDetail = { selection: RunSelection; run: HarnessRun | undefined; issue?: string };

function handoffDraft(branch: SessionBranch) {
  return [branch.summary, branch.sourcePrompt].filter(Boolean).join('\n\n');
}

function isTerminal(state: HarnessRun['state']): boolean {
  return state === 'succeeded' || state === 'failed' || state === 'cancelled';
}

function compatibilityMessage(result: {error: string; version?: DesktopVersionRequirement}): string {
  if (result.error !== 'version_incompatible' || !result.version) return errorMessage(result.error);
  const {current, minimum, platform} = result.version;
  return `当前客户端为 ${current}，平台 ${platform} 要求客户端至少为 ${minimum}。请更新到兼容版本后重新登录。`;
}

function errorMessage(error: string): string {
  return (Object.hasOwn(errors, error) && errors[error]) || '操作未完成，请重试。';
}

function useRunDetail(selection: RunSelection | undefined) {
  const [detail, setDetail] = useState<RunDetail>();
  const reconnect = useRef<() => void>(undefined);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!selection) return;
    const selected = selection;
    const reader = window.crypto.randomUUID();
    let current = true;
    let interval = initialReconnectInterval;
    let timer: number | undefined = window.setTimeout(() => void read(), 0);

    // A reader owns the validated SSE cursor. Wake its scheduled retry once,
    // without cancelling a pull in flight or replaying the whole Run.
    function resume() {
      if (timer === undefined) return;
      window.clearTimeout(timer);
      void read();
    }
    reconnect.current = resume;
    window.addEventListener('online', resume);

    async function read() {
      timer = undefined;
      const result = await window.harniqo.followHarnessRun(selected.id, reader)
        .catch(() => ({ ok: false, error: 'business_unavailable' }) as const);
      if (!current) return;
      if (!result.ok) {
        const retrying = result.error === 'business_unavailable';
        setDetail(last => ({
          selection: selected,
          run: retrying && last?.selection === selected ? last.run : undefined,
          issue: result.error,
        }));
        if (retrying) {
          timer = window.setTimeout(() => void read(), interval);
          interval = Math.min(interval * 2, maxReconnectInterval);
        }
        return;
      }
      setDetail({ selection: selected, run: result.run });
      interval = initialReconnectInterval;
      if (!isTerminal(result.run.state)) void read();
    }

    return () => {
      current = false;
      reconnect.current = undefined;
      window.removeEventListener('online', resume);
      window.clearTimeout(timer);
      void window.harniqo.unfollowHarnessRun(reader).catch(() => {});
    };
  }, [selection, attempt]);

  const visible = detail?.selection === selection ? detail : undefined;
  const retry = () => setAttempt(value => value + 1);
  return { detail: visible, retry, retryRead: visible?.issue === 'business_unavailable' ? () => reconnect.current?.() : retry };
}

function UploadStatus({ command, files }: { command: Command; files: SelectedFile[] }) {
  const [progress, setProgress] = useState<HarnessUploadProgress>();
  useEffect(() => {
    if (!command.handles.length) return;
    let current = true;
    let timer: number | undefined;
    async function refresh() {
      const result = await window.harniqo.readHarnessUpload(command.key).catch(() => null);
      if (!current) return;
      if (result?.ok) setProgress(result.progress);
      if (!result?.ok || result.progress.stage !== 'submit') timer = window.setTimeout(refresh, 500);
    }
    void refresh();
    return () => { current = false; window.clearTimeout(timer); };
  }, [command]);
  if (!progress) return <p role="status">{files.length ? '正在处理附件…' : '正在提交指令…'}</p>;
  const prompts = { prepare: '正在准备上传', transfer: '正在上传', verify: '正在校验', snapshot: '正在确认输入快照', submit: '正在确认指令提交' };
  const file = files[progress.verified];
  return <p role="status">已校验 {progress.verified}/{progress.total} 个附件。{prompts[progress.stage]}
    {file && <> <bdi>{file.name}</bdi></>}…</p>;
}

const unavailable = () => ({ ok:false, error:'business_unavailable' }) as const;

function goTo(id: string) {
  const target = document.getElementById(id);
  target?.focus({preventScroll:true});
  target?.scrollIntoView({block: id === 'harness-input' ? 'center' : 'start'});
}

export function Workbench({subject, platform}:{subject?:string; platform?:string} = {}) {
  const [directory, setDirectory] = useState<Catalog>({ status: 'loading' });
  const [project, setProject] = useState('');
  const [labels, setLabels] = useState<Awaited<ReturnType<typeof projectLabels>>>();
  const [scopes, setScopes] = useState<string[]>([]);
  const [more, setMore] = useState<string | null>(null);
  const [paging, setPaging] = useState(false);
  const selectionRequest = useRef('');
  const projectSelect = useRef<HTMLSelectElement>(null);
  const restoreFocus = useRef(false);
  const [pageError, setPageError] = useState<string>();
  const projects = useMemo(() => {
    const groups = projectDirectory(directory.status === 'loaded' ? directory.deployments : []);
    return new Map(scopes.map(scope => [scope, groups.get(scope) ?? []]));
  }, [directory, scopes]);
  const duplicateNames = useMemo(() => {
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const name of labels?.names.values() ?? []) {
      if (seen.has(name)) duplicates.add(name);
      seen.add(name);
    }
    return duplicates;
  }, [labels]);
  const catalog = useMemo<Catalog>(() => directory.status !== 'loaded' ? directory :
    { status: 'loaded', deployments: projects.get(project) ?? [] }, [directory, project, projects]);
  const currentProjectId = project.split('/')[1];
  const projectAvailable=projects.has(project) && (directory.status !== 'error' || directory.error === 'business_unavailable');
  const [archiveVersion,setArchiveVersion]=useState(0);
  const [historyNotice,setHistoryNotice]=useState<{id:string;notice:string}>();
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [deploymentId, setDeploymentId] = useState('');
  const [draft, setDraft] = useState('');
  const [quote, setQuote] = useState<{runId:string;sessionId:string;text:string}>();
  const [draftSession, setDraftSession] = useState<string>();
  const [files, setFiles] = useState<SelectedFile[]>([]);
  const [fileBusy, setFileBusy] = useState(false);
  const addFile = useRef<HTMLButtonElement>(null);
  const attachmentList = useRef<HTMLUListElement>(null);
  const attachmentFocus = useRef<number | 'add' | undefined>(undefined);
  const [fileError, setFileError] = useState<string | { duplicateName: string }>();
  const fileMessage = typeof fileError === 'string' ? errorMessage(fileError) : fileError &&
    <>附件重名「<bdi>{fileError.duplicateName}</bdi>」。文件名不区分大小写。本次选择未添加，请重命名或移除同名附件后再选。</>;
  const [execution, setExecution] = useState<Execution>({ status: 'idle' });
  const [history, setHistory] = useState<HistoryPage>({ status: 'loading' });
  const [historyAttempt, setHistoryAttempt] = useState(0);
  const [resyncedSession, setResyncedSession] = useState<string>();
  const historyGeneration = useRef(0);
  const [selection, setSelection] = useState<RunSelection>();
  const [trackedRun, setTrackedRun] = useState<RunSelection>();
  const [stops, setStops] = useState<Record<string, StopOperation>>({});
  const stopping = useRef(new Set<string>());
  const sending = useRef(false);
  const submittedFocus = useRef<string | undefined>(undefined);
  const [baseline, setBaseline] = useState<Baseline>();
  const [branch, setBranch] = useState<SessionBranch>();
  const [recovery, setRecovery] = useState<{ ticket: string; missing?: boolean; error?: string }>();
  const [switching, setSwitching] = useState(false);
  const [transfer, setTransfer] = useState(false);
  // Editing ends the association even if the user later retypes identical text.
  const draftCommand = useRef<string | undefined>(undefined);
  useLayoutEffect(() => { draftCommand.current = undefined; }, [draft, draftSession, files, transfer, quote]);
  const root = catalog.status === 'loaded' ? catalog.deployments.find(item => item.id === deploymentId) : undefined;
  const deployment = branch ? (branch.target.id === root?.id && branch.target.projectId === root.projectId ? branch.target : undefined) : root;
  // Directory updates can replace the root session without a deployment picker
  // change. Drop the old page before rendering children or enabling submission.
  const [historySession, setHistorySession] = useState<string>();
  if (historySession !== deployment?.sessionId) {
    setHistorySession(deployment?.sessionId);
    setHistory({ status: 'loading' });
    setResyncedSession(undefined);
    if (selection?.sessionId !== deployment?.sessionId) setSelection(undefined);
    if (trackedRun?.sessionId !== deployment?.sessionId) setTrackedRun(undefined);
  }
  const admission = useDeploymentAdmission(deployment?.id, fresh => {
    // The main process replaced all targets, including removed and newly eligible peers.
    setDirectory(current => current.status === 'loaded' ? {status:'loaded', ...fresh} : current);
  });
  const selectedIsTracked = selection !== undefined && selection.id === trackedRun?.id;
  const active = useRunDetail(trackedRun);
  const historical = useRunDetail(selectedIsTracked ? undefined : selection);
  const { detail, retry, retryRead } = selectedIsTracked ? active : historical;
  const run = detail?.run ?? (!detail?.issue || detail.issue === 'business_unavailable' ? selection?.submitted : undefined);
  const openHandoff = useRef<() => void>(null);
  const refused = run?.state === 'failed' && (run.failureHint === 'continuation' || run.recovery?.category === 'continuation');
  const handoffReply = run && run.id === selection?.id && run.state === 'succeeded' && !run.historyRemoved &&
    !detail?.issue && run.reply?.trim() ? run.reply : undefined;
  const activeRun = trackedRun !== undefined && (!active.detail?.run || !isTerminal(active.detail.run.state));
  const submitting = execution.status === 'sending' || execution.status === 'unconfirmed' || execution.status === 'interrupted';
  const reviewing = !!selection && selection.sessionId !== deployment?.sessionId;
  const hasDraft = !!(draft || files.length || quote);
  const changedSession = hasDraft && draftSession !== deployment?.sessionId;
  const checks=useCapabilities(deployment,files.length>0 || transfer);
  const pendingHandoff = !branch && root?.handoffMode === 'reserved';
  const pending = root?.pendingTicket;
  const recoveryResult = recovery?.ticket === pending ? recovery : undefined;
  const canSubmit = !pending && !root?.recoveryUnavailable && !pendingHandoff && checks.ready && !switching && !!deployment && (!transfer || !!(branch?.files.length && deployment.canUpload)) && !reviewing && !changedSession && deployment.canSubmit !== false && !admission.selected?.blockSubmit && !activeRun && history.status === 'loaded';
  const pluginReply = deployment && isPluginHarness(deployment.harness) && run?.deploymentId===deployment.id &&
    !reviewing && !changedSession && !pendingHandoff ? handoffReply : undefined;
  // A reference belongs to the selected, readable Run. Never silently send a
  // question on its own if the source changed while the user was editing.
  const readableQuote = !!quote && !!pluginReply && quote.runId===run?.id && quote.sessionId===deployment?.sessionId;
  const instruction = quote && readableQuote ? '【引用的回复】\n'+quote.text+'\n\n【本次指令】\n'+draft : draft;
  const readyToSend = canSubmit && !submitting && !fileBusy && !!draft.trim() && instruction.length<=maxInputLength &&
    (!quote || (readableQuote && !!quote.text.trim()));

  // Position the form after the quote has mounted. Editing it must not steal focus.
  useLayoutEffect(() => {
    if (!quote?.runId) return;
    const input=document.getElementById('harness-input');
    input?.focus({preventScroll:true});
    input?.closest('form')?.scrollIntoView({block:'center'});
  }, [quote?.runId]);

  // Disabling the active button during a native file operation blurs it.
  useLayoutEffect(() => {
    const target = attachmentFocus.current;
    if (fileBusy || target === undefined) return;
    attachmentFocus.current = undefined;
    if (document.activeElement !== document.body) return;
    const actions = attachmentList.current?.querySelectorAll('button');
    if (actions?.length && (target !== 'add' || addFile.current?.disabled)) {
      actions[target === 'add' ? 0 : Math.min(target, actions.length - 1)]?.focus();
    } else if (addFile.current && !addFile.current.disabled) addFile.current.focus();
    else goTo('harness-input');
  }, [fileBusy, files]);

  useLayoutEffect(() => {
    // A background history refresh must never take focus from a draft or an approval.
    if (!submittedFocus.current) return;
    if (submittedFocus.current === selection?.id && deployment) goTo('run-title');
    submittedFocus.current = undefined;
  }, [selection?.id, deployment]);

  useEffect(() => {
    const terminalIds = [run, active.detail?.run].filter(item => item && isTerminal(item.state)).map(item => item!.id);
    if (!terminalIds.length) return;
    setStops(previous => {
      if (!terminalIds.some(id => Object.hasOwn(previous, id))) return previous;
      const remaining = { ...previous };
      for (const id of terminalIds) delete remaining[id];
      return remaining;
    });
  }, [run?.id, run?.state, active.detail?.run?.id, active.detail?.run?.state]);

  useEffect(() => {
    let current = true;
    const timer = window.setTimeout(async () => {
      const requested = selectionRequest.current;
      selectionRequest.current = '';
      if (requested) {
        const result = await window.harniqo.selectWorkbenchProject(requested).catch(unavailable);
        if (current) setDirectory(result.ok ? {status:'loaded',...result} : {status:'error',...result});
        return;
      }
      const available: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await window.harniqo.listWorkbenchProjects(cursor).catch(unavailable);
        if (!current) return;
        if (!page.ok) {
          setDirectory({status:'error', ...page});
          return;
        }
        available.push(...page.projects);
        cursor = page.nextCursor ?? undefined;
      } while (cursor && project && !available.includes(project));
      setScopes(available);
      setMore(cursor ?? null);
      setPageError(undefined);
      const chosen = project || (!cursor && available.length === 1 ? available[0]! : '');
      setProject(chosen);
      if (!available.includes(chosen)) {
        setDirectory({ status: 'loaded', deployments: [] });
        setSelection(undefined);
        setTrackedRun(undefined);
        setBranch(undefined);
        return;
      }
      const result = await window.harniqo.selectWorkbenchProject(chosen).catch(unavailable);
      if (current) setDirectory(result.ok ? {status:'loaded',...result} : {status:'error',...result});
    }, 0);
    return () => {
      current = false;
      window.clearTimeout(timer);
    };
  }, [catalogAttempt]);

  useEffect(() => {
    let current = true;
    setLabels(undefined);
    const targets = scopes.map(scope => {
      const [organizationId, projectId] = scope.split('/');
      return { organizationId:organizationId!, projectId:projectId! };
    });
    void projectLabels(targets, () => current, window.harniqo.readTeam)
      .then(next => { if (current) setLabels(next); }).catch(() => {});
    return () => { current = false; };
  }, [scopes]);

  useEffect(() => {
    if (!restoreFocus.current || directory.status === 'loading' || paging || fileBusy) return;
    restoreFocus.current = false;
    if (document.activeElement === document.body) {
      if (projectSelect.current && !projectSelect.current.disabled) projectSelect.current.focus();
      else goTo('workbench-targets');
    }
  }, [directory.status, paging, fileBusy]);

  async function moreProjects() {
    if (!more || paging) return;
    restoreFocus.current = true;
    setPaging(true);
    const page = await window.harniqo.listWorkbenchProjects(more).catch(unavailable);
    setPaging(false);
    if (!page.ok) { setPageError(page.error); return; }
    setPageError(undefined);
    setScopes(current => current === scopes ? [...current, ...page.projects] : current);
    setMore(page.nextCursor);
  }

  useEffect(() => {
    if (catalog.status !== 'loaded' || hasDraft || submitting || root || switching || fileBusy) return;
    const selected = catalog.deployments.length === 1 ? catalog.deployments[0]!.id : '';
    if (selected !== deploymentId) void changeDeployment(selected);
  }, [catalog]);

  // Compare each new page once with the latest stream state. A stalled
  // reader can miss a question or approval as well as the final reply.
  // A terminal reader no longer receives events. Replace its selection to hide
  // stale content immediately and read the authoritative snapshot. A preview
  // (even the retention placeholder) cannot establish deletion by itself.
  function reconcileDetails(items: HarnessRunHistoryItem[], first = false) {
    function update(previous: RunSelection | undefined) {
      if (!previous) return;
      const latest = items.find(item => item.id === previous.id && item.sessionId === previous.sessionId);
      if (latest) {
        if (isTerminal(latest.state) && (latest.promptPreview !== previous.promptPreview
          || latest.promptPreview === '〔运行历史已清理〕')) return {...latest};
      } else if (first) {
        const observed = previous.id === active.detail?.run?.id ? active.detail.run :
          previous.id === run?.id ? run : undefined;
        if (isTerminal(observed?.state ?? previous.state)) {
          const {submitted: _, ...item} = previous;
          return {...item, promptPreview:'正在刷新历史…'};
        }
      }
      return previous;
    }
    setSelection(update);
    setTrackedRun(update);
  }

  const reconcileHistory = useEffectEvent((runs: HarnessRunHistoryItem[]) => {
    reconcileDetails(runs, true);
    const outstanding = runs.find(item => !isTerminal(item.state));
    if (outstanding && outstanding.id !== trackedRun?.id) {
      setTrackedRun(outstanding);
    } else if (trackedRun && activeRun) {
      const latest = runs.find(item => item.id === trackedRun.id && item.sessionId === trackedRun.sessionId);
      const observed = active.detail?.run?.state ?? trackedRun.state;
      const issue = active.detail?.issue;
      if (latest && (latest.state !== observed || (issue && issue !== 'business_unavailable'))) setTrackedRun({ ...latest });
    }
    setSelection(previous => previous ?? outstanding ?? runs.find(item => item.sessionId === deployment?.sessionId));
  });

  useEffect(() => {
    if (!deploymentId || !deployment) return;
    const generation = ++historyGeneration.current;
    const timer = window.setTimeout(async () => {
      const page = await window.harniqo.listHarnessRuns(deploymentId, undefined, deployment.sessionId)
        .catch(() => ({ ok: false, error: 'business_unavailable' }) as const);
      if (generation !== historyGeneration.current) return;
      if (!page.ok) {
        historyError(page.error);
        return;
      }
      setHistory({ status: 'loaded', runs: page.runs, nextCursor: page.nextCursor });
      reconcileHistory(page.runs);
    }, 0);
    return () => {
      historyGeneration.current++;
      window.clearTimeout(timer);
    };
  }, [deploymentId, deployment?.sessionId, historyAttempt]);

  async function changeDeployment(id: string, nextProject = project) {
    if ((id === deploymentId && nextProject === project) || fileBusy || switching || submitting) return;
    if (nextProject !== project && (hasDraft || !projects.has(nextProject))) return;
    if (id && !projects.get(nextProject)?.some(item => item.id === id)) return;
    // Lock the old composer until the main process releases its file scope.
    setSwitching(true);
    const cleared = await window.harniqo.clearHarnessFiles().catch(() => ({ ok: false, error: 'business_unavailable' }) as const);
    setSwitching(false);
    if (!cleared.ok) { setFileError(cleared.error); return; }
    setFiles([]);
    setFileError(undefined);
    if (nextProject !== project) {
      setDirectory({status:'loading'});
      restoreFocus.current = true;
      selectionRequest.current = nextProject;
      setProject(nextProject);
      setCatalogAttempt(n => n + 1);
      setBaseline(undefined);
      setHistoryNotice(undefined);
      setRecovery(undefined);
      setDraftSession(undefined);
    }
    setDeploymentId(id);
    setBranch(undefined);
    setTransfer(false);
    setExecution({ status: 'idle' });
    setDraft('');
    setQuote(undefined);
    setSelection(undefined);
    setTrackedRun(undefined);
    refreshHistory();
  }

  async function selectSession(id: string, sessionId?: string, input?: BranchRequest, key?: string) {
    if (!projects.get(project)?.some(target => target.id === id)) return 'deployment_changed';
    const refresh = sessionId !== undefined && branch?.sessionId === sessionId;
    if (switching || submitting || fileBusy || (!refresh && hasDraft)) return 'file_selection_busy';
    setSwitching(true);
    try {
      if (input && key) {
        const receipt = await window.harniqo.createSessionBranch(input, key);
        if (!receipt.ok) return receipt.error;
        sessionId = receipt.sessionId;
      }
      let next: SessionBranch | undefined;
      if (sessionId) {
        const result = await window.harniqo.readSessionBranch(id, sessionId);
        if (!result.ok) {
          if (refresh && branch) setBranch({ ...branch, target: { ...branch.target, canSubmit: false } });
          return result.error;
        }
        next = result.branch;
        if (input && next.sourceRunId !== input.runId) return 'invalid_workbench_response';
      }
      setBranch(next);
      if (next?.reservedFresh) {
        const mode = next.hasRuns ? 'unavailable' as const : 'reserved' as const;
        setDirectory(current => current.status !== 'loaded' ? current : { ...current, deployments:
          current.deployments.map(item => item.sessionId === sessionId ? { ...item, handoffMode: mode } : item) });
      }
      if (refresh) {
        refreshHistory();
        if (branch && !branch.hasRuns && next?.hasRuns) {
          // A different client already sent the first turn. Preserve local edits only.
          setTransfer(false);
          setDraft(current => current === handoffDraft(branch) ? '' : current);
          if (execution.status === 'rejected') setExecution({ status: 'idle' });
          return 'handoff_already_sent';
        }
        return;
      }
      setDeploymentId(id);
      setExecution({ status: 'idle' });
      setFileError(undefined);
      setSelection(undefined);
      setTrackedRun(undefined);
      setDraftSession(sessionId);
      setDraft(next && !next.hasRuns ? handoffDraft(next) : '');
      setTransfer(!!next && !next.hasRuns && next.files.length > 0);
      refreshHistory();
    } catch {
      return 'business_unavailable';
    } finally {
      setSwitching(false);
    }
  }

  useRunWithdrawal((id,error) => {
    if (selection?.id===id || trackedRun?.id===id ||
        (history.status==='loaded' && history.runs.some(item=>item.id===id))) historyError(error);
  });

  function historyError(error: string) {
    setHistory({ status: 'error', error });
    if (['access_denied', 'sign_in_required', 'deployment_changed', 'history_not_found'].includes(error)) {
      // A page requested before a file or detail denial cannot restore access.
      historyGeneration.current++;
      setQuote(undefined);
      setBaseline(undefined);
      setSelection(undefined);
      setTrackedRun(undefined);
    }
  }

  function dispositionChanged(action:string) {
    setArchiveVersion(n=>n+1);
    if(action.startsWith('delete_')) {
      if(action==='delete_artifacts') setBaseline(undefined);
      if(action==='delete_history') {
        setQuote(undefined);
        refreshHistory();
        const reload=(prev:RunSelection|undefined)=>{
          if(!prev) return prev;
          const current=prev.id===run?.id?run:active.detail?.run;
          if(!isTerminal(prev.state)&&!(current&&current.id===prev.id&&isTerminal(current.state))) return prev;
          const {submitted:_,...item}=prev;
          return {...item,promptPreview:'正在刷新历史…'};
        };
        setSelection(reload);
        setTrackedRun(reload);
      }
      if(run&&isTerminal(run.state)) retry();
    }
  }

  useEffect(() => {
    if (history.status !== 'error' || history.error !== 'business_unavailable') return;
    window.addEventListener('online', refreshHistory);
    return () => window.removeEventListener('online', refreshHistory);
  }, [history]);

  function refreshHistory() {
    setResyncedSession(undefined);
    setHistory({ status: 'loading' });
    setHistoryAttempt(attempt => attempt + 1);
  }

  const refreshDisabled = paging || switching || submitting || fileBusy || catalog.status === 'loading';
  function refreshCatalog() {
    if (refreshDisabled) return;
    if (execution.status === 'rejected') setExecution({ status: 'idle' });
    setDirectory({ status: 'loading' });
    setCatalogAttempt(attempt => attempt + 1);
  }

  function clearTicket(ticket: string) {
    setDirectory(current => current.status !== 'loaded' ? current : { ...current, deployments: current.deployments.map(item => {
      if (item.pendingTicket !== ticket) return item;
      const { pendingTicket, ...rest } = item;
      return rest;
    }) });
  }

  function clearSubmittedDraft() {
    draftCommand.current = undefined;
    setDraft('');
    setQuote(undefined);
    setTransfer(false);
    setFiles([]);
    setFileError(undefined);
  }

  function markAcceptedSession(sessionId: string) {
    setBranch(current => current?.sessionId === sessionId ? { ...current, hasRuns: true } : current);
    setDirectory(current => current.status !== 'loaded' ? current : { ...current, deployments: current.deployments.map(item =>
      item.sessionId === sessionId && (item.handoffMode === 'fresh' || item.handoffMode === 'reserved')
        ? { ...item, handoffMode: 'unavailable' as const } : item) });
  }

  async function recover(discard: boolean) {
    const live = execution.status === 'unconfirmed' ? execution : undefined;
    const ticket = live ? null : pending;
    if (ticket === undefined || switching || fileBusy || sending.current || (live ? discard : submitting)) return;
    setSwitching(true);
    try {
      const key = live?.command.key ?? draftCommand.current;
      const result = await window.harniqo.recoverHarnessSubmission(live?.command.deployment.id ?? deploymentId,
        ticket, discard, key)
        .catch(() => ({ ok: false, error: 'business_unavailable' }) as const);
      if (ticket === null && live && (!result.ok || !('item' in result))) {
        setExecution({ ...live, queryNotice: result.ok
          ? '暂未查到回执。任务仍可能已受理，可稍后再查。'
          : result.error === 'submission_changed' ? '本机没有匹配的提交记录，请先核对运行历史。'
          : '查询未完成。' + errorMessage(result.error) });
      } else if (!result.ok) {
        if (ticket) setRecovery({ ticket, error: result.error });
        if (result.error === 'submission_changed') setCatalogAttempt(n => n + 1);
      } else if ('missing' in result) {
        if (ticket) setRecovery({ ticket, missing: true });
      } else {
        // A receipt proves a run exists, not that its session can still be opened.
        // Preserve an explicit branch choice or draft. Never replay handoff inputs.
        if ('item' in result && !branch && !hasDraft && root && result.item.sessionId !== root.sessionId) {
          const original = await window.harniqo.readSessionBranch(deploymentId, result.item.sessionId).catch(unavailable);
          if (original.ok && original.branch.hasRuns) {
            setBranch(original.branch);
            setTransfer(false);
          }
        }
        if (pending) clearTicket(pending);
        setRecovery(undefined);
        setExecution({ status: 'idle' });
        if ('item' in result) {
          if (key && key === draftCommand.current && result.matchesDraft) clearSubmittedDraft();
          markAcceptedSession(result.item.sessionId);
          setSelection(result.item);
          setTrackedRun(result.item);
          refreshHistory();
        }
      }
    } finally {
      setSwitching(false);
    }
  }

  async function send(command: Command, confirming = false) {
    if (sending.current || switching) return;
    sending.current = true;
    draftCommand.current = command.key;
    const origin = document.activeElement;
    setExecution({ status: 'sending', command });
    try {
      const result = await window.harniqo.startHarnessRun(command.deployment.id, command.input, command.key, command.handles, command.deployment.sessionId, command.transfer, command.requirements, command.handoffSource)
        .catch(() => ({ ok: false, error: 'business_unavailable' }) as const);
      if (result.ok) {
        const submitted: RunSelection = {
          id: result.run.id, state: result.run.state, acceptedAt: new Date().toISOString(),
          promptPreview: command.input, submitted: result.run, sessionId: command.deployment.sessionId,
        };
        clearSubmittedDraft();
        markAcceptedSession(submitted.sessionId);
        if (pending) clearTicket(pending);
        if (document.activeElement === origin || document.activeElement === document.body) {
          submittedFocus.current = submitted.id;
        }
        setSelection(submitted);
        setTrackedRun(submitted);
        setExecution({ status: 'idle' });
        refreshHistory();
      } else if (result.error === 'business_unavailable' || result.error === 'invalid_workbench_response'
        || result.error === 'upload_quota_exceeded' || (confirming && result.error === 'sign_in_required')
        || (result.error === 'organization_rate_limited' && (confirming || command.handles.length > 0))) {
        const status = command.handles.length ? await window.harniqo.readHarnessUpload(command.key).catch(() => null) : null;
        if (status?.ok && status.progress.canEdit) {
          setExecution({ status: 'interrupted', command, error: result.error, progress: status.progress });
        } else {
          setExecution({ status: 'unconfirmed', command, error: result.error });
        }
      } else {
        setExecution({ status: 'rejected', ...result });
        // A rejected lookup can leave the first submission unresolved. Reload its
        // ticket before allowing another command, keeping the original draft intact.
        if (confirming || result.error === 'submission_pending' || result.error === 'submission_changed') {
          setDirectory({ status: 'loading' });
          setCatalogAttempt(n => n + 1);
        }
        if (result.error === 'deployment_draining') admission.refresh();
        if (result.error === 'capability_unsupported') checks.refresh();
      }
    } finally {
      sending.current = false;
    }
  }

  async function editInterrupted(command: Command) {
    if (sending.current || fileBusy) return;
    sending.current = true;
    setFileBusy(true);
    try {
      const result = await window.harniqo.editHarnessUpload(command.key)
        .catch(() => ({ ok: false, error: 'business_unavailable' }) as const);
      if (!result.ok) { setFileError(result.error); return; }
      setFiles(result.files);
      setFileError(undefined);
      setExecution({ status: 'idle' });
    } finally {
      setFileBusy(false);
      sending.current = false;
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!readyToSend || sending.current || !deployment) return;
    void send({ ...(branch?.reservedFresh && !branch.hasRuns ? { handoffSource: branch.sourceRunId } : {}),
      requirements:checks.required, key: window.crypto.randomUUID(), deployment, input: instruction, transfer, handles: files.map(file => file.handle) });
  }

  async function chooseFiles() {
    if (fileBusy || submitting || !deployment || !checks.canAttach || !canSubmit) return;
    if (document.activeElement === addFile.current) attachmentFocus.current = 'add';
    setFileBusy(true);
    setFileError(undefined);
    const result = await window.harniqo.selectHarnessFiles(deployment.id)
      .catch(() => ({ ok: false, error: 'file_read_failed' }) as const);
    if (result.ok) {
      setDraftSession(deployment.sessionId);
      setFiles(result.files);
    } else if (result.error === 'duplicate_file_name' && 'duplicateName' in result && result.duplicateName) {
      setFileError({ duplicateName: result.duplicateName });
    } else setFileError(result.error);
    setFileBusy(false);
  }

  async function removeFile(handle: string, index: number) {
    if (fileBusy || submitting) return;
    if (attachmentList.current?.contains(document.activeElement)) attachmentFocus.current = index;
    setFileBusy(true);
    const result = await window.harniqo.removeHarnessFile(handle)
      .catch(() => ({ ok: false, error: 'file_read_failed' }) as const);
    if (result.ok) { setFiles(result.files); setFileError(undefined); } else setFileError(result.error);
    setFileBusy(false);
  }

  function stopControls(run:HarnessRun,inTask:boolean,task?:WorkTask) {
    const target = inTask && directory.status==='loaded' ? directory.deployments.find(item=>item.id===run.deploymentId) : deployment;
    const allowed = task?.sharedBy ? task.mayStop : task?.mayStop ?? (target?.canStop && target.id===run.deploymentId);
    if (!allowed || isTerminal(run.state)) return null;
    // A persisted stop supersedes any pending, lost or late command receipt.
    if (run.state === 'stopping') return <div className="workbench-notice">
      <p role="status">已请求取消，正在等待执行端确认停止。</p>
    </div>;
    const stop = stops[run.id];
    const canStop = !!run.revision
      && stop?.status !== 'sending' && stop?.status !== 'unconfirmed'
      && stop?.status !== 'accepted'
      && !(stop?.status === 'rejected' && stop.error === 'stop_revision_changed' && stop.command.revision === run.revision);
    return <div className="workbench-notice">
      {canStop && task?.sharedBy && <DelegatedStop key={run.id} label="代停运行" disabled={false}
        submit={reason=>void requestStop({key:window.crypto.randomUUID(),runId:run.id,revision:run.revision!,administratorReason:reason})}/>}
      {canStop && !task?.sharedBy && <button id={inTask ? 'task-stop' : 'harness-stop'} type="button" onClick={() => void requestStop({
        key: window.crypto.randomUUID(), runId: run.id, revision: run.revision!,
      })}>取消运行</button>}
      {stop?.status === 'sending' && <p role="status">正在请求取消…</p>}
      {stop?.status === 'accepted' && <p role="status">取消请求已受理，正在读取实际执行结果。执行端确认前，任务仍可能继续运行。</p>}
      {stop?.status === 'unconfirmed' && <>
        <p role="alert">尚未确认服务器是否受理取消。任务可能继续运行。{errorMessage(stop.error)}</p>
        <button type="button" onClick={() => void requestStop(stop.command)}>重新确认取消</button>
      </>}
      {stop?.status === 'rejected' && <p role="alert">{errorMessage(stop.error)}</p>}
    </div>;
  }

  async function requestStop(command: StopCommand) {
    if (stopping.current.has(command.runId)) return;
    stopping.current.add(command.runId);
    setStops(previous => ({ ...previous, [command.runId]: { command, status: 'sending' } }));
    try {
      const result = await window.harniqo.stopHarnessRun(command.runId, command.revision, command.key, command.administratorReason)
        .catch(() => ({ ok: false, error: 'business_unavailable' }) as const);
      const operation: StopOperation = result.ok ? { command, status: 'accepted', receipt: result.receipt }
        : { command, status: ['business_unavailable', 'invalid_workbench_response', 'sign_in_required'].includes(result.error)
          ? 'unconfirmed' : 'rejected', error: result.error };
      setStops(previous => ({ ...previous, [command.runId]: operation }));
      // A receipt acknowledges the request. Only the persisted Run snapshot drives the terminal UI.
      active.retry();
      historical.retry();
      if (result.ok) refreshHistory();
    } finally {
      stopping.current.delete(command.runId);
    }
  }

  return (
    <section className="workbench" aria-labelledby="workbench-title" data-catalog-state={catalog.status}>
      <div className="workbench-heading workspace-shortcuts">
        <div className="workspace-name">
          <h2 id="workbench-title" tabIndex={-1}>Harness 工作台</h2>
          {projectAvailable && currentProjectId && <bdi title={currentProjectId}>{labels?.names.get(currentProjectId) ?? currentProjectId}</bdi>}
        </div>
        <nav aria-label="工作台快捷导航">
          {projectAvailable && <>
            <button type="button" onClick={()=>goTo('workbench-targets')}>指令</button>
            {deployment && <button type="button" onClick={()=>goTo('history-title')}>运行历史</button>}
            {directory.status==='loaded' && <button type="button" onClick={()=>goTo('workspace-tasks')}>任务与审批</button>}
            {directory.status==='loaded' && <button type="button" onClick={()=>goTo('workspace-evaluation')}>对比与评测</button>}
          </>}
          <button type="button" onClick={()=>goTo('workspace-admin')}>部署与管理</button>
        </nav>
        <button type="button" disabled={refreshDisabled} onClick={refreshCatalog}>刷新部署</button>
      </div>
      <div className="workbench-context" id="workbench-targets" role="group" tabIndex={-1} aria-label="工作台环境与项目">
        <div className="workspace-platform">
          <strong><bdi>{platform}</bdi></strong>
          <span role="status">{directory.status === 'loaded' ? '已连接' : directory.status === 'loading' ? '正在读取部署' : '部署读取失败'}</span>
        </div>
        {directory.status === 'loaded' && scopes[0] && <>
          <div className="workspace-org">组织 <bdi>{labels?.organization ?? scopes[0].split('/')[0]}</bdi></div>
          <div className="workspace-target">
            <label htmlFor="workbench-project">工作台项目</label>
            <select ref={projectSelect} id="workbench-project" value={projects.has(project) ? project : ''}
              disabled={paging || switching || fileBusy || submitting || hasDraft}
              onChange={event => {
                const scope = event.currentTarget.value;
                const options = projects.get(scope);
                void changeDeployment(options?.length === 1 ? options[0]!.id : '', scope);
              }}>
              <option disabled value="">请选择项目</option>
              {[...projects].map(([scope, targets]) => {
                const id = scope.split('/')[1]!;
                const name = labels?.names.get(id);
                const label = name && !duplicateNames.has(name) ? name : (name ?? '项目')+' · '+id;
                return <option key={scope} value={scope} title={id}>{label}{scope === project && ' · '+targets.length+' 个部署'}{targets.some(t => t.pendingTicket) && ' · 待核对'}</option>;
              })}
            </select>
          </div>
          {catalog.status === 'loaded' && catalog.deployments.length>0 && <div className="workspace-target">
            <label htmlFor="harness-deployment">Harness 部署</label>
            <select id="harness-deployment" value={deploymentId} disabled={switching || submitting || fileBusy || hasDraft} required onChange={event => changeDeployment(event.currentTarget.value)}>
              <option value="" disabled>选择部署</option>
              {catalog.deployments.map(item => <option key={item.id} value={item.id}>{item.name} · {harnessLabel(item.harness)}{item.pendingTicket && ' · 待核对'}</option>)}
            </select>
            {deployment && isPluginHarness(deployment.harness) && <p role="note">
              外部插件 · {deployment.harness.slice(7)}　当前版本支持新会话中的单轮文本指令。文件、工具审批和原生续聊不可用。
            </p>}
          </div>}
          {more && <button type="button" disabled={paging} onClick={() => void moreProjects()}>加载更多项目</button>}
          {pageError && <span role="alert">{errorMessage(pageError)}</span>}
          {project && !projects.has(project) && <span role="alert">原项目已不可见，请重新选择。</span>}
          {hasDraft && projects.size > 1 && <small>切换项目前请先提交或清空草稿和附件。</small>}
        </>}
      </div>
      {fileError && !deployment && !hasDraft && <p role="alert">{fileMessage}</p>}
      <PendingNavigation key={project}>
      <ComparisonNavigation enabled={projectAvailable}>
      {catalog.status === 'loading' && <p role="status">正在读取可用部署…</p>}
      {catalog.status === 'error' && <p className="probe-error" role="alert">{compatibilityMessage(catalog)}</p>}
      {directory.status === 'loaded' && directory.legacyDirectory && <p role="status">
        旧版平台最多返回 100 个授权部署，由客户端筛选当前项目。查看完整项目目录需要升级控制面。
      </p>}
      {directory.status === 'loaded' && !projects.size && <p role="status">当前账号没有可读取的工作台项目。</p>}
      {directory.status === 'loaded' && projects.has(project) && directory.deployments.length === 0 && <p>{directory.legacyDirectory ? '旧版目录中未找到当前项目的部署。' : '当前账号没有可下发指令的个人部署。'}</p>}
      {directory.status === 'loaded' && projects.size > 0 && !project && <p role="status">选择工作台项目后可查看任务、审批、比较、评测和部署。</p>}
      {catalog.status === 'loaded' && !deployment && hasDraft && <div className="workbench-form">
        <p role="alert">原部署已不可用。草稿和附件已保留，刷新部署可再次查找原目标。</p>
        <textarea aria-label="原部署草稿" rows={3} readOnly value={draft} />
        {files.map(file => <bdi key={file.handle}>{file.name}</bdi>)}
        {fileError && <p role="alert">{fileMessage}</p>}
        <button type="button" disabled={switching || fileBusy || submitting} onClick={() => void changeDeployment('')}>放弃原部署草稿和附件</button>
      </div>}
      {catalog.status === 'loaded' && catalog.deployments.length > 0 && <div className="workbench-form" key={project}>
        {root?.recoveryUnavailable && <p role="alert">{errors.submission_storage_unavailable}</p>}
        {pending && !submitting && <section aria-label="核对上次提交">
          <p role="status">{recoveryResult?.error ? errorMessage(recoveryResult.error) : recoveryResult?.missing
            ? '平台暂未查到回执，可稍后再查。移除本机记录不会取消云端任务。'
            : '上次提交的结果尚未确认。查询原指令不会再次下发。'}</p>
          <button type="button" disabled={switching || fileBusy} onClick={() => void recover(false)}>
            {recoveryResult ? '再次查询' : '查询上次提交'}
          </button>
          {recoveryResult?.missing && <button type="button" disabled={switching || fileBusy} onClick={() => void recover(true)}>移除本机记录</button>}
        </section>}
        {hasDraft && deployment && <small>切换部署前请先提交或清空草稿和附件。</small>}
        {deployment && <div className="workbench-notice command-context">
          <details>
            <summary>当前会话 · {deployment.sessionId.slice(0,8)}</summary>
            <p>项目 <bdi>{deployment.projectId}</bdi></p>
            <p>会话 <bdi>{deployment.sessionId}</bdi></p>
          </details>
          <p>项目内有读取权限的成员可以查看指令、附件和执行结果。</p>
          {reviewing ? <>
            <p role="status">历史会话只读。返回当前会话后才能下发指令。</p>
            <button type="button" disabled={submitting || fileBusy} onClick={() => setSelection(
              trackedRun?.sessionId === deployment.sessionId ? trackedRun : history.status === 'loaded'
                ? history.runs.find(item => item.sessionId === deployment.sessionId) : undefined
            )}>返回当前会话</button>
          </> : changedSession ? <>
            <p role="alert">当前会话已变更。草稿和附件仍属于上次选择的会话，尚未下发。</p>
            <button type="button" disabled={switching || submitting || fileBusy} onClick={() => setDraftSession(deployment.sessionId)}>
              将草稿和附件用于当前会话
            </button>
          </> : deployment.canSubmit === false
            ? <p role="status">当前会话暂不可下发指令，仍可查看已获授权的历史记录。</p>
            : selection && <p>{isPluginHarness(deployment.harness)
              ? '此插件单独执行每条指令。可引用选中的回复再提问，或将摘要交给其他 Harness。'
              : '新指令发送到当前会话末尾。查看较早的运行不会回退上下文。'}</p>}
        </div>}
        {root && deployment && <SessionBranches ref={openHandoff} key={deployment.sessionId} root={root} targets={catalog.deployments} chosen={checks.chosen}
          {...(handoffReply ? {reply: handoffReply} : {})}
          {...(branch ? { branch } : {})} {...(run && !run.historyRemoved && isTerminal(run.state) && !detail?.issue ? { runId: run.id } : {})}
          disabled={switching || submitting || fileBusy} dirty={hasDraft} select={selectSession} message={errorMessage} />}
        <form className="command-form" onSubmit={submit}>
          {quote && <div className="reply-quote">
            <div>
              <label htmlFor={readableQuote?'reply-quote':undefined}>引用的回复</label>
              <button type="button" disabled={submitting || switching || fileBusy}
                onClick={()=>{setQuote(undefined);goTo('harness-input');}}>移除引用</button>
            </div>
            {readableQuote ? <>
              <textarea id="reply-quote" rows={3} required value={quote.text} disabled={submitting || switching || fileBusy}
                onChange={event=>setQuote({...quote,text:event.currentTarget.value})}/>
              <small>可修改引用，原回复会保留。仅将引用文字和本次指令发送到 <bdi>{deployment?.name}</bdi>。</small>
              {draft.trim() && <details><summary>查看将发送的完整文本</summary><pre dir="auto">{instruction}</pre></details>}
            </> : <p role="alert">引用来源已变化或不可读。请返回原回复或移除引用。</p>}
          </div>}
          <label htmlFor="harness-input">文本指令</label>
          <textarea id="harness-input" placeholder={deployment ? '输入要交给 '+deployment.name+' 的任务' : '请先选择 Harness 部署'} rows={3} required maxLength={maxInputLength} value={draft} disabled={switching || submitting || !deployment || reviewing || changedSession || (!draft && (pendingHandoff || deployment.canSubmit === false))}
            onChange={event => { setDraftSession(deployment?.sessionId); setDraft(event.currentTarget.value); }} />
          {instruction.length > maxInputLength && <p role="alert">带入内容超过 {maxInputLength} 字符，请精简后下发。</p>}
          {branch && branch.files.length > 0 && <label><input type="checkbox" checked={transfer}
            disabled={switching || submitting || fileBusy || !!files.length || reviewing || (!transfer && !checks.canAttach)}
            onChange={e => setTransfer(e.currentTarget.checked)}/> 本次附上带入的文件 · {branch.files.map(f => f.name).join('、')}</label>}
          <div className="workbench-files">
            <div className="command-actions">
              <button type="button" ref={addFile} onClick={() => void chooseFiles()} disabled={transfer || submitting || fileBusy || !canSubmit || !checks.canAttach || files.length >= 16}>添加文件</button>
              {deployment && <button type="button" onClick={()=>goTo('command-settings')}>任务能力与额度</button>}
              <button id="harness-submit" type="submit" disabled={!readyToSend}>下发指令</button>
            </div>
            {checks.canAttach && <p>最多 16 个文件，单个 64 MiB，总计 256 MiB。选择后固定本次文件内容。</p>}
            {deployment && !checks.ready && <p role="status">
              {!checks.data ? '正在核对任务能力…' : !checks.data.ok ? errorMessage(checks.data.error)
                : checks.busy ? '正在处理授权…' : '未满足「'+checks.missingLabel+'」，请在「任务能力与额度」中核对。'}
            </p>}
            {admission.selected?.blockSubmit && <p role="status">接单状态暂不允许下发，请核对任务能力与额度。</p>}
            {history.status==='error' && deployment && <p role="alert">无法读取会话，请在运行历史中刷新后再下发。</p>}
            {deployment && checks.data?.ok && !checks.canAttach && <p>此部署暂不支持文件输入。</p>}
            {fileBusy && <p role="status">正在准备文件…</p>}
            {fileError && <p role="alert">{fileMessage}</p>}
            {files.length > 0 && <ul ref={attachmentList}>{files.map((file,index) => <li key={file.handle}>
              <bdi>{file.name}</bdi> · {file.sizeBytes.toLocaleString()} 字节{' '}
              <button type="button" aria-label={'移除附件 '+file.name} disabled={switching || submitting || fileBusy} onClick={() => void removeFile(file.handle,index)}>移除</button>
            </li>)}</ul>}
          </div>
        </form>
        {deployment && !branch && <ComparisonPanel key={'comparison-'+deployment.id+'/'+deployment.sessionId} target={deployment} targets={catalog.deployments}
          prompt={draft} files={files} errorMessage={errorMessage}
          disabled={switching || submitting || fileBusy || reviewing || changedSession || pendingHandoff || !!quote || draft.length>maxInputLength}/>}
      </div>}
      {execution.status === 'sending' && <UploadStatus command={execution.command} files={files} />}
      {execution.status === 'interrupted' && <div className="workbench-notice">
        <p role="alert">附件处理已中断，指令尚未下发。{errorMessage(execution.error)}</p>
        <p>已校验 {execution.progress.verified}/{execution.progress.total} 个附件。
          {execution.progress.stage === 'snapshot' ? '无需重新上传。' : <>待处理 <bdi>{files[execution.progress.verified]?.name}</bdi>。</>}
          继续将使用选取时的文件内容。</p>
        <button type="button" disabled={fileBusy} onClick={() => void send(execution.command, true)}>继续上传并下发</button>
        <button type="button" disabled={fileBusy} onClick={() => void editInterrupted(execution.command)}>返回编辑</button>
      </div>}
      {execution.status === 'rejected' && <p className="probe-error" role="alert">{compatibilityMessage(execution)}</p>}
      {execution.status === 'unconfirmed' && <div className="workbench-notice">
        <p className="probe-error" role="alert">尚未确认服务器是否受理。{execution.queryNotice ?? errorMessage(execution.error)}</p>
        <p>仅查询不会重新下发。重试会先查回执，查不到时用原编号再次发送给 <bdi>{execution.command.deployment.name}</bdi>。</p>
        <div className="command-actions">
          <button type="button" disabled={switching} onClick={() => void recover(false)}>{switching ? '正在查询回执…' : '仅查询回执'}</button>
          <button type="button" disabled={switching} onClick={() => void send(execution.command, true)}>按原编号重试下发</button>
        </div>
      </div>}
      {activeRun && !selectedIsTracked && <div className="workbench-notice">
        <p>此会话有未结束的运行。</p>
        <button type="button" onClick={() => setSelection(trackedRun)}>查看当前运行</button>
      </div>}
      {deployment && <div className="workbench-session">
        <section className="workbench-history" aria-labelledby="history-title" data-history-state={history.status}>
          <div className="workbench-heading">
            <h3 id="history-title" tabIndex={-1}>运行历史</h3>
            <button type="button" disabled={history.status === 'loading'} onClick={refreshHistory}>刷新历史</button>
          </div>
          {history.status === 'loading' && <p role="status">正在读取运行历史…</p>}
          {history.status === 'error' && <p className="probe-error" role="alert">{errorMessage(history.error)}</p>}
          {history.status === 'loaded' && resyncedSession === deployment.sessionId &&
            <p role="status">运行历史已变化，已重新加载最新记录。</p>}
          {history.status === 'loaded' && (history.runs.length > 0 ?
            <RunHistory sessionId={deployment.sessionId} key={deployment.sessionId + '/' + historyAttempt} deploymentId={deployment.id} first={history}
              selected={selection?.id} active={active.detail?.run} labels={statusLabels} onSelect={setSelection}
              onPage={items => { setResyncedSession(undefined); reconcileDetails(items); }}
              onReset={expired => {
                refreshHistory();
                if (expired) setResyncedSession(deployment.sessionId);
                if (document.activeElement?.closest('.workbench-history')) goTo('history-title');
              }} onDenied={historyError} errorMessage={errorMessage} />
            : <p>此页没有运行记录。</p>)}
        </section>
        {selection && <section className="workbench-run" aria-labelledby="run-title"
          data-run-state={run?.state} data-run-id={selection.id}
          data-run-read-state={detail?.issue === 'business_unavailable' ? 'reconnecting' : detail?.issue ? 'error'
            : detail?.run ? 'loaded' : 'loading'}>
          <h3 id="run-title" tabIndex={-1}>{deployment.name}</h3>
          <p className="workbench-run-id">运行编号 <bdi>{selection.id}</bdi></p>
          {run && <ExecutionIdentity key={run.id} run={run} />}
          {run?.configuration && <details key={run.id} className="workbench-run-id">
            <summary>本次运行的配置</summary>
            {run.configuration.summary
              ? <p>以下是提交时的配置。实际调用请查看执行记录，工具权限以当前授权为准。</p>
              : <p>平台仅返回版本和摘要，未提供当时的设置明细。</p>}
            <dl className="configuration-facts">
              {run.configuration.summary && <ConfigurationFacts option={run.configuration.summary} historical />}
              <dt>配置修订</dt><dd><code>{run.configuration.revisionId}</code></dd>
              <dt>部署修订</dt><dd><code>{run.configuration.deploymentRevisionId}</code></dd>
              <dt>配置摘要（SHA-256）</dt><dd><code>{run.configuration.sha256}</code></dd>
            </dl>
          </details>}
          {run && <div className="workbench-turn">
            <h4>下发指令</h4>
            <p>{run.prompt ?? selection.promptPreview}</p>
          </div>}
          <div aria-live="polite" tabIndex={-1}>
            {!run && !detail?.issue && <p>正在读取运行详情…</p>}
            {run && <RunProgress run={run} harness={deployment.harness} disconnected={detail?.issue === 'business_unavailable'} label={statusLabels[run.state]} />}
            {run && <PendingLink run={run.id} state={run.state} attempt={run.identity?.attemptId} label="查看本次待办"/>}
            {run?.message && <p className="workbench-run-message">{run.message}</p>}
            {run?.preview && !isTerminal(run.state) && <div className="workbench-turn">
              <h4>执行中的回复</h4>
              <p>{run.preview}</p>
            </div>}
            {run && <RunActivity run={run} />}
            {run?.reply && <div className="workbench-turn workbench-reply">
              <h4>{deployment?harnessLabel(deployment.harness):'Harness'} 回复</h4>
              <p>{run.reply}</p>
            </div>}
          </div>
          {run && pluginReply && deployment.canSubmit!==false && !quote &&
            <button type="button" className="continue-conversation" disabled={!canSubmit || submitting || fileBusy}
              onClick={()=>{
                setDraftSession(deployment.sessionId);
                setQuote({runId:run.id,sessionId:deployment.sessionId,text:pluginReply});
              }}>引用这条回复</button>}
          {run && (refused || handoffReply) && root && !quote && !run.historyRemoved && !detail?.issue && !reviewing && !changedSession && !pendingHandoff &&
            <button type="button" className="continue-conversation" disabled={submitting || switching || fileBusy}
              onClick={()=>openHandoff.current?.()}>选择交接目标</button>}
          {run && !refused && isTerminal(run.state) && !detail?.issue && !reviewing && !changedSession && !pendingHandoff &&
            !activeRun && deployment.canSubmit !== false &&
            <button type="button" className="continue-conversation" disabled={submitting || switching}
              onClick={()=>goTo('harness-input')}>
              {checks.nativeResume && run.state==='succeeded' && !run.historyRemoved ? '继续对话' : '返回输入框'}
            </button>}
          {run && stopControls(run,false)}
          {run && !run.historyRemoved && !detail?.issue && <RunInputs key={'inputs/'+run.id+'/'+archiveVersion}
            runId={run.id} projectId={deployment.projectId} message={errorMessage} onAccessLost={historyError}/>}
          {run && <RunRecoveryPanel key={run.id+'/'+run.revision} run={run} offline={!!detail?.issue} message={errorMessage}
            accepted={(id,acceptedAt)=>{
              const next:RunSelection={id,acceptedAt,state:'accepted',sessionId:selection.sessionId,promptPreview:run.prompt ?? selection.promptPreview};
              setSelection(next);
              setTrackedRun(next);
              refreshHistory();
            }}/>}
          {historyNotice?.id===selection.id&&<p role="status">{historyNotice.notice}</p>}
          {run && !detail?.issue && <TaskDisposition onAccessLost={historyError} key={'archive/'+run.id} runId={run.id} changed={(notice,action)=>{
            setHistoryNotice(action==='delete_history'?{id:run.id,notice}:undefined);
            dispositionChanged(action);
          }}/>}
          {run && !detail?.issue && <RunDiagnostic key={['diagnostic',run.id,run.revision,run.historyRemoved,run.eventsPruned,archiveVersion].join('/')} runId={run.id} message={errorMessage} onAccessLost={historyError}/>}
          {run && <RunTimeline key={'timeline-' + run.id + archiveVersion} run={run} labels={statusLabels} />}
          {run && <RunUsage key={'usage-' + run.id} runId={run.id} terminal={isTerminal(run.state)} failed={run.state === 'failed'} />}
          {run && deployment && (!detail?.issue || detail.issue === 'business_unavailable') && <ArtifactList onAccessLost={historyError} key={run.id + run.state + archiveVersion} runId={run.id} projectId={deployment.projectId}
            pin={setBaseline} baseline={baseline?.projectId === deployment.projectId ? baseline : undefined} message={errorMessage} />}
          {detail?.issue && <div className="workbench-notice">
            <p role={detail.issue === 'business_unavailable' ? 'status' : 'alert'}>
              {detail.issue === 'business_unavailable' ? '事件流暂时中断，正在重新读取运行状态。云端任务可能仍在执行。' : errorMessage(detail.issue)}
            </p>
            <button type="button" onClick={retryRead}>立即查看状态</button>
          </div>}
        </section>}
      </div>}
      {deployment && <section id="command-settings" tabIndex={-1} aria-label="任务能力与额度">
        <div className="workbench-heading">
          <h3>任务能力与额度</h3>
          <button type="button" onClick={()=>goTo('workbench-targets')}>返回指令区</button>
        </div>
        <CapabilityChecks checks={checks} disabled={submitting||switching||fileBusy} message={errorMessage}/>
        <AdmissionControls deployment={deployment} control={admission} disabled={switching || submitting || fileBusy} />
        <ProjectBudget key={deployment.id} deploymentId={deployment.id} activeRun={activeRun}
          rejected={execution.status === 'rejected'} />
        <RetentionPanel key={deployment.projectId} projectId={deployment.projectId} />
      </section>}
      {projectAvailable &&
        <ProjectInteractions>
          {directory.status === 'loaded' && <section id="workspace-evaluation" tabIndex={-1} aria-label="对比与评测">
            <ComparisonHistory errorMessage={errorMessage}/>
            <Datasets targets={directory.deployments} errorMessage={errorMessage} refreshDisabled={refreshDisabled}
              chooseProject={() => { restoreFocus.current = true; refreshCatalog(); }}/>
          </section>}
          <div id="workspace-tasks" tabIndex={-1}>
            <TaskCenter projectId={currentProjectId} ready={directory.status === 'loaded'} archiveVersion={archiveVersion} removed={dispositionChanged}
              stopControls={(run,task)=>stopControls(run,true,task)} refreshHistory={refreshHistory} labels={statusLabels} message={errorMessage} changed={() => setCatalogAttempt(n => n+1)}>
              {openTask => <>
                <QuestionInbox waiting={run?.state === 'waiting_input' || active.detail?.run?.state === 'waiting_input'} />
                <ToolApprovals waiting={run?.state === 'waiting_approval'} openTask={openTask} />
              </>}
            </TaskCenter>
          </div>
        </ProjectInteractions>}
      </ComparisonNavigation>
      </PendingNavigation>
      <section id="workspace-admin" tabIndex={-1} aria-label="部署与管理">
        <h3>部署与管理</h3>
        {projectAvailable && currentProjectId && directory.status === 'loaded' && <ProjectDeploymentManagement activeProjectId={currentProjectId}
          onPublished={() => setCatalogAttempt(attempt => attempt + 1)}
          onChange={id => {
            if (id === deployment?.id) admission.refresh();
            else setCatalogAttempt(attempt=>attempt+1);
          }}
          {...(!hasDraft && !refreshDisabled && !transfer && {onOpen:async (id:string)=>{
            if (!projects.get(project)?.some(item=>item.id===id)) {
              refreshCatalog();
              goTo('workbench-targets');
              return;
            }
            await changeDeployment(id);
            window.requestAnimationFrame(()=>goTo('harness-input'));
          }})}/>}
        {subject && <TeamPanel key={project} subject={subject} changed={()=>setCatalogAttempt(n=>n+1)}/>}
        <RuntimeCatalog message={errorMessage}/>
      </section>
    </section>
  );
}
