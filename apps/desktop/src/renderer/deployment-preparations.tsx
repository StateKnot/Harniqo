import { useEffect, useRef, useState } from 'react';
import type { DeploymentPreparation, WorkspaceResult } from '../shared/interface';
import { PageButtons, usePages } from './directory-pages';

type Props = {
  firstGrant?: boolean;
  projectId: string; deploymentId: string; publishedRevision: string | undefined;
  onLost: () => void; onAvailability: () => void;
};
type Command = { kind: 'start'; first: boolean; principal: string; revision: string; key: string }
  | { kind: 'retry' | 'cleanup'; id: string; revision: number; key: string };
type Page<T> = { items: T[]; nextCursor: string | null };
export const labels: Record<DeploymentPreparation['state'], string> = {
  queued: '等待准备', preparing: '正在准备资源', awaiting_binding: '等待运行端确认',
  ready: '实例准备完成', failed: '准备失败', cleanup_queued: '等待清理', cleaning: '正在清理',
  cleaned: '清理完成', cleanup_failed: '清理未完成',
};
export const diagnostics: Record<NonNullable<DeploymentPreparation['diagnostic_code']>, string> = {
  capacity_unavailable: '执行节点容量不足。', target_offline: '执行节点离线。',
  configuration_changed: '已发布的配置发生变化。', permission_revoked: '成员的执行权限已撤回。',
  preparation_failed: '执行节点未完成资源准备。', binding_timeout: '等待运行端确认超时。',
  active_runs: '此实例仍有任务，结束后可再次清理。', cleanup_failed: '执行节点未完成清理。',
};
const errors: Record<string, string> = {
  preparation_unavailable: '找不到托管准备记录或平台未提供此接口。',
  preparation_conflict: '准备记录已变更或操作正在执行。请核对最新状态。',
  configuration_option_unavailable: '当前配置或执行目标已不可用，请刷新配置。',
  business_unavailable: '暂时无法连接托管准备服务。', sign_in_required: '登录已过期，请重新登录。',
  invalid_workbench_response: '平台返回的准备记录无法验证。', access_denied: '此项目的部署管理权限已撤回。',
  user_action_required: '请点击按钮提交操作。', idempotency_conflict: '操作编号与平台记录冲突。',
};
const message = (code: string) => errors[code] ?? '无法完成操作，请刷新部署状态。';
const unavailable = () => ({ ok: false, error: 'business_unavailable' } as const);
const moving = (state: DeploymentPreparation['state']) =>
  ['queued', 'preparing', 'awaiting_binding', 'cleanup_queued', 'cleaning'].includes(state);

function useDirectory<T>(read: (cursor?: string) => Promise<WorkspaceResult<Page<T>>>, lost: () => void) {
  const pages = usePages();
  const [page, setPage] = useState<{ key: string; result: WorkspaceResult<Page<T>> }>();
  const latest = useRef({ read, lost });
  latest.current = { read, lost };
  useEffect(() => {
    let current = true;
    void latest.current.read(pages.cursor ?? undefined).catch(unavailable).then(result => {
      if (!current) return;
      setPage({ key: pages.key, result });
      if (!result.ok && result.error === 'access_denied') latest.current.lost();
    });
    return () => { current = false; };
  }, [pages.key, pages.cursor]);
  return { pages, result: page?.key === pages.key ? page.result : undefined };
}

function PreparationEditor({ firstGrant, projectId, deploymentId, publishedRevision, onLost, onAvailability }: Props) {
  const lostReported = useRef(false);
  const lost = () => {
    if (lostReported.current) return;
    lostReported.current = true;
    onAvailability();
    onLost();
  };
  const [first,setFirst]=useState(firstGrant===true);
  const members = useDirectory<string>(async cursor => {
    const result = await window.harniqo.listPreparationMembers(projectId, deploymentId, cursor, first);
    return result.ok ? { ok: true, items: result.members, nextCursor: result.nextCursor } : result;
  }, lost);
  const records = useDirectory<DeploymentPreparation>(async cursor => {
    const result = await window.harniqo.listDeploymentPreparations(projectId, deploymentId, cursor);
    return result.ok ? { ok: true, items: result.preparations, nextCursor: result.nextCursor } : result;
  }, lost);
  const [principal, setPrincipal] = useState('');
  const [id, setId] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [read, setRead] = useState<WorkspaceResult<{ preparation: DeploymentPreparation }>>();
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState<Command>();
  const [busy, setBusy] = useState(false);
  const [cleanupRevision, setCleanupRevision] = useState<number>();
  const writing = useRef(false);
  const mounted = useRef(false);
  const callbacks = useRef({ lost, onAvailability, reloadList: records.pages.reload });
  callbacks.current = { lost, onAvailability, reloadList: records.pages.reload };
  const previous = useRef<DeploymentPreparation | undefined>(undefined);
  const row = read?.ok && read.preparation.preparation_id === id ? read.preparation : undefined;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (!id) return;
    let current = true;
    let timer: number | undefined;
    async function load() {
      const result = await window.harniqo.readDeploymentPreparation(projectId, deploymentId, id).catch(unavailable);
      if (!current) return;
      setRead(result);
      if (!result.ok) {
        if (result.error === 'access_denied') callbacks.current.lost();
        return;
      }
      const next = result.preparation;
      const last = previous.current;
      previous.current = next;
      if (last?.preparation_id === id && next.revision !== last.revision) callbacks.current.reloadList();
      if ((!last || last.preparation_id !== id || last.state !== next.state)
          && (next.state === 'ready' || next.state === 'cleaned' || last?.state === 'ready')) callbacks.current.onAvailability();
      if (moving(next.state)) timer = window.setTimeout(() => void load(), 3000);
    }
    void load();
    return () => { current = false; window.clearTimeout(timer); };
  }, [id, refresh, projectId, deploymentId]);

  async function send(command: Command) {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setNotice('');
    setCleanupRevision(undefined);
    const result = await (command.kind === 'start'
      ? window.harniqo.startDeploymentPreparation(projectId, deploymentId, command.principal, command.revision, command.key, command.first)
      : window.harniqo.changeDeploymentPreparation(projectId, deploymentId, command.id, command.kind, command.revision, command.key)
    ).catch(unavailable);
    writing.current = false;
    if (!mounted.current) return;
    setBusy(false);
    if (!result.ok && result.error === 'access_denied') { lost(); return; }
    const unknown = !result.ok && (result.error === 'business_unavailable' || result.error === 'invalid_workbench_response');
    setPending(unknown ? command : undefined);
    setNotice(unknown ? '回执尚未确认，可用原操作编号重试。' : result.ok ? '操作请求已受理。' : message(result.error));
    if (result.ok) {
      if (command.kind==='start' && command.first) {
        setFirst(false);
        setPrincipal('');
        members.pages.first();
        members.pages.reload();
        setNotice('已为成员授权，正在准备实例。运行端确认就绪后，成员即可从工作台下发指令。');
      }
      setId(result.preparation.preparation_id);
      if (command.kind === 'cleanup') onAvailability();
    }
    setRefresh(n => n + 1);
    records.pages.reload();
  }

  const blocked = busy || !!pending;
  const member = members.result?.ok && members.result.items.includes(principal) ? principal : '';
  function reload() {
    members.pages.reload(); records.pages.reload(); setRefresh(n => n + 1); setCleanupRevision(undefined);
  }
  return <section className="deployment-configuration" aria-label="托管实例准备">
    <button type="button" disabled={busy} onClick={reload}>刷新托管状态</button>
    {notice && <p role="status">{notice}</p>}
    {pending && <button type="button" disabled={busy} onClick={() => void send(pending)}>重试未确认的请求</button>}
    <h5>为成员准备实例</h5>
    {!publishedRevision && <p>发布配置后可准备实例。</p>}
    <label><input type="checkbox" checked={first} disabled={blocked || !publishedRevision} onChange={event=>{
      setFirst(event.currentTarget.checked);
      setPrincipal('');
      members.pages.first();
      members.pages.reload();
    }} /> 首次授权或恢复成员实例</label>
    {first && <p>可选择有下发权限的新成员，以及站点恢复后等待重建的成员。授权会创建新会话和独立工作区。原会话仅供查阅，旧任务不会重新执行。</p>}
    {!members.result ? <p role="status">正在读取获准成员…</p> : !members.result.ok
      ? <p role="alert">{message(members.result.error)}</p> : <>
        <label>{first ? '等待授权的成员' : '已授权的成员'}
          <select value={member} disabled={blocked || !publishedRevision || !members.result.items.length}
            onChange={e => setPrincipal(e.currentTarget.value)}>
            <option value="">{members.result.items.length ? '选择成员' : '此页没有获准成员'}</option>
            {members.result.items.map(item => <option key={item} value={item}>{item}</option>)}
          </select>
        </label>
        <PageButtons pages={members.pages} next={members.result.nextCursor} />
        <button type="button" disabled={blocked || !member || !publishedRevision}
          onClick={() => member && publishedRevision && void send({ kind: 'start', first, principal: member, revision: publishedRevision, key: crypto.randomUUID() })}>
          {first ? '授权并准备实例' : '准备当前版本的实例'}
        </button>
      </>}
    <h5>实例准备记录</h5>
    {!records.result ? <p role="status">正在读取记录…</p> : !records.result.ok
      ? <p role="alert">{message(records.result.error)}</p> : <>
        {records.result.items.length ? <ul className="project-deployment-list">{records.result.items.map(item =>
          <li key={item.preparation_id}><button type="button" disabled={blocked} aria-pressed={id === item.preparation_id}
            onClick={() => { setCleanupRevision(undefined); setId(item.preparation_id); setRefresh(n => n + 1); }}>
            {labels[item.state]} · 成员 <bdi>{item.principal_id}</bdi><small>{item.preparation_id}</small>
          </button></li>)}</ul> : <p>此页没有实例准备记录。</p>}
        <PageButtons pages={records.pages} next={records.result.nextCursor} />
      </>}
    {id && !row && <p role="status">{read && !read.ok ? message(read.error) : '正在读取所选记录…'}</p>}
    {row && <>
      <h5>所选准备记录</h5>
      <p role="status">{labels[row.state]}{row.diagnostic_code && ' · ' + diagnostics[row.diagnostic_code]}</p>
      <dl className="configuration-facts"><dt>准备记录编号</dt><dd>{id}</dd><dt>成员</dt><dd>{row.principal_id}</dd>
        <dt>部署修订</dt><dd>{row.deployment_revision_id}</dd><dt>运行实例</dt><dd>{row.runtime_instance_id}</dd>
        {row.diagnostic_code && <><dt>诊断代码</dt><dd>{row.diagnostic_code}</dd></>}
      </dl>
      {row.state === 'ready' && <p>该成员可在 Harness 工作台查看此部署当前是否接单，并向它下发指令。</p>}
      {row.state === 'failed' && <button type="button" disabled={blocked || publishedRevision !== row.deployment_revision_id}
        onClick={() => void send({ kind: 'retry', id, revision: row.revision, key: crypto.randomUUID() })}>重试准备</button>}
      {['queued','preparing','awaiting_binding','ready','failed','cleanup_failed'].includes(row.state) && (cleanupRevision === row.revision
        ? <div><p>清理将回收此成员的托管实例；历史运行仍可查看。</p>
            <button type="button" disabled={blocked} onClick={() => void send({ kind: 'cleanup', id, revision: row.revision, key: crypto.randomUUID() })}>确认清理实例</button>
            <button type="button" onClick={() => setCleanupRevision(undefined)}>保留实例</button></div>
        : <button type="button" disabled={blocked} onClick={() => setCleanupRevision(row.revision)}>清理实例</button>)}
    </>}
  </section>;
}

export function PreparationPanel(props: Props) {
  const [open, setOpen] = useState(props.firstGrant===true);
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>托管实例</summary>
    {open && <PreparationEditor {...props} />}
  </details>;
}
