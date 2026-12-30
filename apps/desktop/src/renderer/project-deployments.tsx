import { AuditTrail } from './audit';
import {RetentionPanel} from './retention-settings';
import { useEffect, useRef, useState } from 'react';
import type { DeploymentLifecycle } from '@harniqo/client/runtime';
import {harnessLabel,isPluginHarness} from '@harniqo/client/harness-id';
import type { ManagedDeployment, McpSecretTarget, McpSecretInfo, WorkspaceResult } from '../shared/interface';
import { PageButtons, usePages, type Pages } from './directory-pages';
import { DeploymentConfigurationPanel } from './deployment-configuration';
import { AdmissionControls, useDeploymentAdmission } from './deployment-admission';

type OpenTarget = {onOpen?: (id:string)=>void};
type ChangeListener = OpenTarget & { onChange: (deploymentId: string) => void; onPublished: () => void };

const unavailable = () => ({ ok: false, error: 'business_unavailable' } as const);

function DirectoryError({ error }: { error: string }) {
  const text = error === 'management_unavailable' ? '当前平台未提供项目部署目录。'
    : error === 'access_denied' ? '当前账号没有此项目的部署管理权限。'
    : error === 'sign_in_required' ? '登录已过期，请重新登录。'
    : error === 'business_unavailable' ? '部署管理接口暂时无法连接。' : '目录无法读取，请刷新。';
  return <p role="status">{text}</p>;
}

type Created = {id: string; name: string};

function CreateDeployment({projectId,onCreated,onLost}: {
  projectId: string; onCreated: (deployment: Created)=>void; onLost: ()=>void;
}) {
  const [name,setName]=useState('');
  const [busy,setBusy]=useState(false);
  const [retry,setRetry]=useState<string>();
  const [error,setError]=useState('');
  const lock=useRef(false);
  const label=name.trim();
  const invalid=[...label].length>128 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(label);
  async function submit() {
    if (!label || invalid || lock.current) return;
    lock.current=true;
    setBusy(true);
    setError('');
    const key=retry ?? crypto.randomUUID();
    const result=await window.harniqo.createProjectDeployment(projectId,label,key).catch(unavailable);
    setBusy(false);
    lock.current=false;
    if (result.ok) {
      setRetry(undefined);
      setName('');
      onCreated(result.deployment);
      return;
    }
    if (result.error==='access_denied') return onLost();
    const uncertain=['business_unavailable','invalid_workbench_response'].includes(result.error);
    setRetry(uncertain ? key : undefined);
    setError(uncertain ? '未收到创建回执。重试时会沿用原操作编号。'
      : result.error==='deployment_name_taken' ? '项目中已有同名部署，请换一个名称或刷新目录。'
      : result.error==='sign_in_required' ? '登录已过期，请重新登录。'
      : result.error==='management_unavailable' ? '控制面尚未提供创建部署接口。'
      : '创建请求未完成，请刷新项目部署后重试。');
  }
  return <form className="create-deployment" onSubmit={event=>{ event.preventDefault(); void submit(); }}>
    <label>新建 Hermes 部署
      <input value={name} placeholder="部署名称，例如研发助手" required disabled={busy || !!retry}
        onChange={event=>{setName(event.currentTarget.value);setError('');}} />
    </label>
    <button type="submit" disabled={!label || invalid || busy}>{busy ? '正在创建…' : retry ? '重试创建' : '创建部署'}</button>
    {invalid && <p role="alert">名称最多 128 个字符，请去掉控制字符。</p>}
    {error && <p role="alert">{error}</p>}
  </form>;
}

function ExternalConnection({snapshot,controls,onOpen}: OpenTarget & {
  snapshot:DeploymentLifecycle; controls:ReturnType<typeof useDeploymentAdmission>;
}) {
  const connection=snapshot.connection;
  const release=snapshot.external_release_id;
  if (!connection || !release) return null;
  const {assigned_to_me:assigned,pending,status,harness}=connection;
  const ready=status==='ready';
  const description={
    ready:'连接器在线，执行节点已核对服务身份。',
    offline:'未收到有效的执行节点心跳。请确认提供方和连接器已启动，再刷新运行状态。',
    disabled:'执行目标或使用者授权已停用。请联系平台管理员。',
    incompatible:'版本或能力不符合当前部署要求。请核对已登记的发行包。'
  }[status];
  return <section className="external-connection" aria-label="外部 Harness">
    <h4>{harnessLabel(harness)} · {pending?'待接入':'已接入'}</h4>
    <p role="status">{description}</p>
    <dl className="admission-facts">
      <div><dt>服务版本</dt><dd>{connection.harness_version} · {{preview:'预览',stable:'正式',incompatible:'不兼容'}[connection.stage]}</dd></div>
      <div><dt>适配器版本</dt><dd>{connection.adapter_version}</dd></div>
      <div><dt>许可</dt><dd>{connection.license}</dd></div>
      <div><dt>使用范围</dt><dd>{assigned?'当前账号':'其他已授权成员'}</dd></div>
    </dl>
    <details><summary>查看镜像摘要</summary><code>{connection.image_digest}</code></details>
    {isPluginHarness(harness) && <p>单轮文本指令。文件、工具审批和原生续聊不可用。</p>}
    {connection.missing.length>0 && <p role="alert">缺少必需能力 · {connection.missing.join('、')}</p>}
    {pending ? <>
      <p>确认后允许已绑定的成员向此版本下发指令。此操作不会提交任务。</p>
      <button type="button" disabled={!ready || !controls.selected?.admission?.connectionPending || controls.selected.busy}
        onClick={()=>controls.connect(release)}>{controls.selected?.pending?.connectReleaseId?'重新确认接入':'确认接入'}</button>
    </> : assigned && ready && snapshot.mode==='accepting' && <>
      <button type="button" disabled={!onOpen} onClick={()=>onOpen?.(snapshot.deployment_id)}>前往指令</button>
      {!onOpen && <p>请先处理指令页中的草稿与附件，或刷新部署列表。</p>}
    </>}
  </section>;
}

function DeploymentDetails({ projectId, deploymentId, newlyCreated, controls, onLost, onPublished, onOpen }: OpenTarget & {
  projectId: string; deploymentId: string; newlyCreated: boolean; controls: ReturnType<typeof useDeploymentAdmission>;
  onLost: () => void; onPublished: () => void;
}) {
  const [snapshot, setSnapshot] = useState<DeploymentLifecycle>();
  const [publication, setPublication] = useState(0);
  const [status, setStatus] = useState<'loading'|'failed'|'current'>('loading');
  const lost = useRef(onLost);
  lost.current = onLost;
  const policy = controls.selected;
  useEffect(() => {
    if (!policy || policy.busy) return;
    let current = true;
    setStatus('loading');
    void window.harniqo.readDeploymentLifecycle(projectId, deploymentId).catch(unavailable).then(result => {
      if (!current) return;
      if (!result.ok) {
        if (result.error === 'access_denied') return lost.current();
        setStatus('failed');
        return;
      }
      setSnapshot(result.lifecycle);
      setStatus('current');
    });
    return () => { current = false; };
  }, [projectId, deploymentId, policy, publication]);
  const external = snapshot?.kind === 'external';
  const stale = snapshot && policy?.admission && (snapshot.revision !== policy.admission.revision ||
    !!snapshot.connection?.pending!==!!policy.admission.connectionPending);
  return <>
    {snapshot && <p>{external ? '外部服务连接 · 仅控制 Harniqo 接单，不会启停或升级上游服务。' : '托管部署'}</p>}
    <AdmissionControls control={controls} disabled={false} stale={!!stale} />
    {status === 'failed' ? <p role="status">运行状态暂时无法读取，请刷新运行状态。</p>
      : !snapshot || status === 'loading' || policy?.busy ? <p role="status">正在核对运行状态…</p>
      : stale ? <p role="status">接单策略已变化，请刷新运行状态。</p>
      : <>
        <dl className="admission-facts">
          {snapshot.mode === 'draining' && !snapshot.connection?.pending && <div><dt>排空进度</dt><dd>
            {snapshot.active_runs || snapshot.unreleased_attempts ? '排空中' : '已排空'}
          </dd></div>}
          <div><dt>活动任务</dt><dd>{snapshot.active_runs}</dd></div>
          <div><dt>未释放的执行</dt><dd>{snapshot.unreleased_attempts}</dd></div>
          <div><dt>就绪目标 / 已启用</dt><dd>{snapshot.ready_targets} / {snapshot.enabled_targets}</dd></div>
        </dl>
        {snapshot.external_release_id && <p>固定的运行时版本 <code>{snapshot.external_release_id}</code></p>}
        {snapshot.deployment_revision_id && <p>部署版本 <code>{snapshot.deployment_revision_id}</code></p>}
        <small>核对时间 {new Date(snapshot.checked_at).toLocaleString()} · 目标就绪后仍需通过成员授权与能力检查。</small>
        {external && <ExternalConnection snapshot={snapshot} controls={controls} {...(onOpen && {onOpen})}/>}
      </>}
    {snapshot?.kind === 'managed' && <DeploymentConfigurationPanel newlyCreated={newlyCreated} projectId={projectId}
      deploymentId={deploymentId} onLost={onLost} onPublished={() => { setPublication(n => n + 1); controls.refresh(); onPublished(); }} />}
  </>;
}

function DeploymentsPage({ projectId, pages, onLost, onChange, onPublished, onOpen }: { projectId: string; pages: Pages; onLost: () => void } & ChangeListener) {
  const [page, setPage] = useState<WorkspaceResult<{ deployments: ManagedDeployment[]; nextCursor: string | null }>>();
  const [created,setCreated]=useState<Created>();
  const [selected, setSelected] = useState<string>();
  const controls = useDeploymentAdmission(selected, undefined, {
    projectId, lost: onLost, changed: () => { if (selected) onChange(selected); },
    updated: admission => setPage(previous => previous?.ok ? { ...previous, deployments: previous.deployments.map(item =>
      item.id === admission.id ? { id:item.id,name:item.name,mode: admission.mode, revision: admission.revision,
        ...(admission.connectionPending && {connectionPending:true as const}) } : item) } : previous),
  });
  useEffect(() => {
    let current = true;
    void window.harniqo.listProjectDeployments(projectId, pages.cursor ?? undefined).catch(unavailable).then(result => {
      if (!current) return;
      if (!result.ok && result.error === 'access_denied') onLost();
      else setPage(result);
    });
    return () => { current = false; };
  }, [projectId, pages.cursor]);
  if (!page) return <p role="status">正在读取项目部署…</p>;
  if (!page.ok) return <DirectoryError error={page.error} />;
  return <>
    <CreateDeployment projectId={projectId} onLost={onLost} onCreated={deployment=>{
      setCreated(deployment);
      setSelected(deployment.id);
    }} />
    {created && <p role="status">已创建「<bdi>{created.name}</bdi>」。选择配置组合，保存并发布后即可为成员授权。</p>}
    {created && !page.deployments.some(item=>item.id===created.id) &&
      <button type="button" onClick={()=>setSelected(created.id)} aria-pressed={selected===created.id}>
        <bdi>{created.name}</bdi> · 刚刚创建
      </button>}
    <h4>已有部署与外部服务</h4>
    <p>接入外部 Harness 时，选择管理员在本项目登记的服务，核对版本和连接状态后确认。</p>
    {page.deployments.length ? <ul className="project-deployment-list">{page.deployments.map(item => <li key={item.id}>
      <button type="button" aria-pressed={selected === item.id} onClick={() => setSelected(item.id)}>
        <bdi>{item.name}</bdi> · {item.connectionPending ? '待接入' : item.mode === 'draining' ? '暂停接单' : '允许接单'}
        <small>{item.id}</small>
      </button>
    </li>)}</ul> : !created && <p>此页没有项目部署。填写名称即可创建。</p>}
    <PageButtons pages={pages} next={page.nextCursor} />
    {selected && <section aria-label="所选部署的管理设置">
      <h4><bdi>{selected===created?.id ? created.name : page.deployments.find(item => item.id === selected)?.name}</bdi></h4>
      <DeploymentDetails key={selected} controls={controls} newlyCreated={created?.id===selected} projectId={projectId}
        deploymentId={selected} onLost={onLost} onPublished={onPublished} {...(onOpen && {onOpen})} />
    </section>}
  </>;
}

type McpReview = {target:McpSecretTarget;info:McpSecretInfo;key:string};

function McpDirectory({ projectId, onLost, onRevoked }: { projectId:string; onLost:()=>void; onRevoked:()=>void }) {
  const [review,setReview]=useState<McpReview>();
  const [pending,setPending]=useState<McpReview>();
  const [notice,setNotice]=useState('');
  const [busy,setBusy]=useState(false);
  const working=useRef(false);
  const activeProject=useRef(true);
  useEffect(()=>{
    activeProject.current=true;
    return ()=>{activeProject.current=false;};
  },[]);

  async function inspect(target:McpSecretTarget,confirmed?:McpReview) {
    if (working.current) return;
    working.current=true;
    setBusy(true);
    setNotice('');
    setReview(undefined);
    const change=confirmed ? {key:confirmed.key,revision:confirmed.info.revision} : undefined;
    const result=await window.harniqo.mcpSecret(projectId,target,change).catch(unavailable);
    if (!activeProject.current) return;
    working.current=false;
    setBusy(false);
    setPending(undefined);
    if (!result.ok) {
      if (result.error==='access_denied') { onLost(); return; }
      if (confirmed && (result.error==='business_unavailable' || result.error==='invalid_workbench_response')) {
        setPending(confirmed);
        setNotice('撤销结果未确认。请使用原操作编号重试，或刷新目录核对凭据状态。');
      } else if (result.error==='configuration_revision_changed') {
        setNotice('安装、配置或成员授权发生变化。请重新查看影响范围后确认。');
        pages.reload();
      } else setNotice('无法核对 MCP 凭据，请刷新目录后重试。');
    } else if (confirmed) {
      setNotice('已撤销 MCP 凭据 '+target.secret_ref+' 的版本 '+target.secret_version+'。');
      pages.reload();
      onRevoked();
    } else setReview({target,info:result.secret,key:crypto.randomUUID()});
  }

  const pages = usePages();
  const [page, setPage] = useState<Awaited<ReturnType<typeof window.harniqo.listMcpInstallations>>>();
  const [open, setOpen] = useState(false);
  const lost = useRef(onLost);
  lost.current = onLost;
  useEffect(() => {
    setPage(undefined);
    if (!open) return;
    let active = true;
    setReview(undefined);
    void window.harniqo.listMcpInstallations(projectId, pages.cursor ?? undefined).catch(unavailable).then(result => {
      if (!active) return;
      if (!result.ok && result.error === 'access_denied') lost.current();
      else setPage(result);
    });
    return () => { active = false; };
  }, [open, projectId, pages.key]);
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>MCP 服务与工具</summary>
    {open && <>
      <p>轮换时先安装新凭据版本，在部署运行配置中核对新安装 ID 并切换版本。确认成员重新授权后，再撤销旧版本。</p>
      <button type="button" disabled={busy} onClick={()=>{setPending(undefined);setNotice('');pages.reload();}}>刷新 MCP 目录</button>
      {busy && <p role="status">正在核对 MCP 凭据…</p>}
      {notice && <p role="status">{notice}</p>}
      {pending && <button type="button" disabled={busy} onClick={()=>void inspect(pending.target,pending)}>
        重试撤销版本 {pending.target.secret_version} · {pending.target.secret_ref}
      </button>}
      {!page && <p role="status">正在读取安装记录…</p>}
      {page && !page.ok && <p role="alert">无法读取安装记录，请检查平台版本和项目权限后刷新。</p>}
      {page?.ok && <>
        {!page.installations.length && <p>此页没有安装记录。管理员可在服务端使用 bootstrap.mjs mcp 预览并安装。</p>}
        {page.installations.map(row => <article key={row.installation_id}>
          <h5><bdi>{row.name}</bdi> · {row.version} · {row.revoked_at ? '已撤销' : '已验证安装'}</h5>
          <p>工具清单 {row.tools.map(t => t.name).join('、')}</p>
          <p>{row.oauth_scopes ? <>每位成员需单独授权 OAuth · {row.oauth_scopes.join('、')}</> : '使用项目服务凭据'}</p>
          <p>验证于 {new Date(row.verified_at).toLocaleString()}
            {row.revoked_at && <> · 撤销于 {new Date(row.revoked_at).toLocaleString()}</>}</p>
          <details><summary>版本、依赖和凭据引用</summary>
            <dl className="configuration-facts">
              <dt>安装 ID</dt><dd>{row.installation_id}</dd>
              <dt>MCP 协议</dt><dd>{row.protocol}</dd>
              <dt>服务端点引用</dt><dd>{row.endpoint_ref}</dd>
              <dt>凭据引用</dt><dd>{row.secret_ref} · 版本 {row.secret_version}</dd>
              <dt>依赖技能</dt><dd>{!row.skills.length && '无'}{row.skills.map(s =>
                <div key={s.name}>{s.name}@{s.version} · <code>{s.sha256}</code></div>)}</dd>
              <dt>工具 SHA-256</dt><dd>{row.tools.map(t =>
                <div key={t.name}>{t.name} · <code>{t.sha256}</code></div>)}</dd>
              <dt>路由 SHA-256</dt><dd><code>{row.route_sha256}</code></dd>
              <dt>清单 SHA-256</dt><dd><code>{row.manifest_sha256}</code></dd>
            </dl>
          </details>
          <button type="button" disabled={busy || !!pending} onClick={()=>void inspect({
            installation_id:row.installation_id,secret_ref:row.secret_ref,secret_version:row.secret_version
          })}>查看凭据版本 {row.secret_version} 的影响范围</button>
          {review?.target.installation_id===row.installation_id && <section aria-label="MCP 凭据影响范围">
            <p>凭据 <code>{row.secret_ref}</code> · 版本 {row.secret_version}</p>
            {review.info.revoked ? <p role="status">此凭据版本已永久撤销。</p> : <>
              <p>涉及 {review.info.installations} 个安装和 {review.info.grants} 项成员授权，关联 {review.info.deployments} 个部署、
                {review.info.options} 个可用组合和 {review.info.templates} 个模板。</p>
              <p role="alert">撤销将永久停用本项目使用该版本的安装和配置，可能中断运行中的任务。其他凭据版本保留。已发往服务的操作无法撤回。</p>
              <button type="button" disabled={busy} onClick={()=>void inspect(review.target,review)}>确认永久撤销 MCP 凭据版本 {row.secret_version}</button>
            </>}
            <button type="button" disabled={busy} onClick={()=>setReview(undefined)}>关闭影响范围</button>
          </section>}
        </article>)}
        {!busy && !pending && <PageButtons pages={pages} next={page.nextCursor} />}
      </>}
    </>}
  </details>;
}

function ProjectDeployments({ id, onLost, ...listener }: { id: string; onLost: () => void } & ChangeListener) {
  const pages = usePages();
  return <section aria-label="项目部署">
    <div className="workbench-heading"><h4>项目部署</h4><button type="button" onClick={pages.reload}>刷新项目部署</button></div>
    <AuditTrail projectId={id}/>
    <RetentionPanel key={id} projectId={id} />
    <McpDirectory projectId={id} onLost={onLost} onRevoked={()=>{pages.reload();listener.onPublished();}} />
    <DeploymentsPage key={pages.key} projectId={id} pages={pages} onLost={onLost} {...listener} />
  </section>;
}

function ProjectsPage({ pages, onLost, activeProjectId, ...listener }: { activeProjectId?:string; pages: Pages; onLost: () => void } & ChangeListener) {
  const [page, setPage] = useState<WorkspaceResult<{ projects: string[]; nextCursor: string | null }>>();
  const [project, setProject] = useState('');
  useEffect(() => {
    let current = true;
    void window.harniqo.listManagementProjects(pages.cursor ?? undefined).catch(unavailable).then(result => { if (current) setPage(result); });
    return () => { current = false; };
  }, [pages.cursor]);
  if (!page) return <p role="status">正在读取可管理项目…</p>;
  if (!page.ok) return <DirectoryError error={page.error} />;
  if (activeProjectId) return page.projects.includes(activeProjectId)
    ? <ProjectDeployments key={activeProjectId} id={activeProjectId} onLost={onLost} {...listener} />
    : <p>当前项目没有部署管理权限。</p>;
  return <>
    {page.projects.length ? <>
      <label htmlFor="managed-project">可管理的项目</label>
      <select id="managed-project" value={project} onChange={event => setProject(event.currentTarget.value)}>
        <option disabled value="">选择项目</option>
        {page.projects.map(id => <option key={id} value={id}>{id}</option>)}
      </select>
    </> : <p>当前页没有可管理的项目。</p>}
    <PageButtons pages={pages} next={page.nextCursor} />
    {project && <ProjectDeployments key={project} id={project} onLost={onLost} {...listener} />}
  </>;
}

export function ProjectDeploymentManagement({ activeProjectId, ...listener }: ChangeListener & {activeProjectId?:string}) {
  const [open, setOpen] = useState(false);
  const [lost, setLost] = useState(false);
  const pages = usePages();
  return <details className="project-deployments" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>项目部署管理</summary>
    {open && <>
      <button type="button" onClick={() => { setLost(false); pages.reload(); }}>刷新项目目录</button>
      {lost && <p role="status">部署或访问权限已变更，已重新读取项目目录。</p>}
      <ProjectsPage {...(activeProjectId && {activeProjectId})} key={pages.key} pages={pages} {...listener} onLost={() => { setLost(true); pages.reload(); }} />
    </>}
  </details>;
}
