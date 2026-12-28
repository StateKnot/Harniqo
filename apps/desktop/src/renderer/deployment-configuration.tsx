import { useEffect, useRef, useState } from 'react';
import type { RolloutCommand, RolloutStatus } from '@harniqo/client/runtime';
import { PageButtons, usePages } from './directory-pages';
import { ConfigurationFacts, memorySummary, skillSummary, toolSummary } from './configuration-facts';
import { PreparationPanel } from './deployment-preparations';
import type { ModelSecretInfo, ModelCheck, DeploymentConfiguration, DeploymentConfigurationOption, WorkspaceResult } from '../shared/interface';

type Props = { newlyCreated?: boolean; projectId: string; deploymentId: string; onLost: () => void; onPublished: () => void };
type OptionsPage = { options: DeploymentConfigurationOption[]; nextCursor: string | null };
type Command = { revoke?:ModelSecretInfo; rollout?: RolloutCommand; check?: string; retire?: string; option?: string; revision: number; key: string };
const unavailable = () => ({ ok: false, error: 'business_unavailable' } as const);
const messages: Record<string, string> = {
  deployment_draining: '尚有活动任务或未释放的执行。请在排空后继续。',
  model_check_required: '发布前请重新测试已保存草稿的模型连接。',
  quota_exceeded: '项目每分钟最多测试 10 次，请稍后再试。',
  organization_rate_limited: '组织请求过于频繁，请稍后重试。',
  capability_unsupported: '缺少可用的发行包或必需能力证据。请在运行时目录核对版本、镜像和运行方式，或联系管理员。',
  configuration_unavailable: '此部署未提供配置管理接口。',
  configuration_revision_changed: '配置已由其他操作更新。请核对当前版本后再操作。',
  configuration_option_unavailable: '此配置组合已撤回或不可用。请选择可用组合重新保存草稿。',
  access_denied: '当前账号没有此部署的配置管理权限。',
  sign_in_required: '请重新登录后管理配置。',
  business_unavailable: '暂时无法连接配置管理接口。',
  invalid_workbench_response: '平台返回的配置无法验证。',
  idempotency_conflict: '此操作编号与平台记录冲突，请刷新当前配置。',
  user_action_required: '请点击按钮提交配置操作。',
};
const message = (error: string) => messages[error] ?? '配置发生变化，请刷新后重试。';

const outcomes: Record<ModelCheck['status'],string> = {
  pending: '正在验证模型和凭据，请稍候…',
  timeout: '验证超时。请检查执行主机或模型网关，先前请求可能已计费。',
  expired: '验证已失效，请重新测试。',
  credential_rejected: '供应商拒绝凭据，请核对模型权限和凭据引用。',
  model_mismatch: '回复中的模型与草稿不一致，请核对路由。',
  invalid_response: '未收到有效的模型回复，请核对接口与模型设置。',
  route_unavailable: '执行端缺少可用的模型路由或凭据。',
  unreachable: '模型请求未完成，请核对执行端网络和供应商状态。',
  throttled: '供应商限制了请求频率，请稍后再试。',
  passed: '模型连接验证通过。',
};

function OptionFacts({ option }: { option: DeploymentConfigurationOption }) {
  const { limits } = option;
  return <dl className="configuration-facts">
    <dt>配置组合</dt><dd>{option.option_id}</dd>
    <ConfigurationFacts option={option} />
    <dt>执行目标</dt><dd>{option.execution_target_id}</dd>
    <dt>模型端点引用</dt><dd>{option.endpoint_ref}</dd>
    <dt>凭据引用</dt><dd>{option.secret_ref}</dd>
    <dt>预算策略</dt><dd>{option.budget_policy_id}</dd>
    <dt>执行资源上限</dt><dd>{limits.vcpus} vCPU · 内存 {limits.memory_mib} MiB · 磁盘 {limits.disk_mib} MiB</dd>
    <dt>运行上限</dt><dd>{limits.wall_time_seconds} 秒 · 输出 {limits.max_output_bytes} 字节</dd>
    <dt>Harness 版本</dt><dd>{option.harness_release_id}</dd>
    <dt>适配器版本</dt><dd>{option.adapter_release_id}</dd>
    <dt>镜像摘要</dt><dd>{option.image_digest}</dd>
  </dl>;
}

function differences(previous: DeploymentConfigurationOption, current: DeploymentConfigurationOption) {
  const fields = {
    model: '模型', endpoint_ref: '模型端点', secret_ref: '凭据', execution_target_id: '执行目标',
    budget_policy_id: '预算策略', harness_release_id: 'Harness', adapter_release_id: '适配器', image_digest: '镜像',
  };
  const changed = (Object.keys(fields) as (keyof typeof fields)[]).filter(k => previous[k] !== current[k]).map(k => fields[k]);
  if ((Object.keys(previous.limits) as (keyof typeof previous.limits)[]).some(k => previous.limits[k] !== current.limits[k])) changed.push('资源或运行上限');
  if (previous.tool_policy?.read_inputs !== current.tool_policy?.read_inputs) changed.push('读取输入');
  if (previous.tool_policy?.clarify !== current.tool_policy?.clarify) changed.push('发起澄清');
  if (previous.tool_policy?.write_output !== current.tool_policy?.write_output) changed.push('产物审批');
  if (skillSummary(previous) !== skillSummary(current)
    || previous.skills?.some((s,i) => s.sha256 !== current.skills?.[i]?.sha256)) changed.push('技能版本或顺序');
  if ((previous.mcp ?? []).map(p=>p.installation_id).join() !== (current.mcp ?? []).map(p=>p.installation_id).join())
    changed.push('MCP 工具授权');
  if (previous.memory_policy !== current.memory_policy) changed.push('记忆策略');
  return changed.length ? '与当前版本不同的设置 · ' + changed.join('、') : '与当前版本的运行设置相同';
}

function ConfigurationHistory({ projectId, current, disabled, restore, retire, inspect, onLost }: {
  inspect:(ref:string)=>void;
  projectId: string; current: DeploymentConfiguration; disabled: boolean; restore: (id: string) => void; retire: (id: string) => void; onLost: () => void;
}) {
  const pages = usePages();
  const [confirm, setConfirm] = useState<string>();
  const [page, setPage] = useState<Awaited<ReturnType<typeof window.harniqo.listDeploymentConfigurationHistory>>>();
  const lost = useRef(onLost);
  lost.current = onLost;
  useEffect(() => {
    let active = true;
    setPage(undefined);
    setConfirm(undefined);
    void window.harniqo.listDeploymentConfigurationHistory(projectId, current.deployment_id, pages.cursor ?? undefined)
      .catch(unavailable).then(result => {
        if (!active) return;
        if (!result.ok && result.error === 'access_denied') lost.current();
        else setPage(result);
      });
    return () => { active = false; };
  }, [projectId, current.deployment_id, current.revision, pages.key]);
  const latest = current.published;
  return <section aria-label="配置发布历史">
    <button type="button" disabled={disabled} onClick={pages.reload}>刷新发布历史</button>
    {!page && <p role="status">正在读取发布历史…</p>}
    {page && !page.ok && <p role="alert">{message(page.error)}</p>}
    {page?.ok && <>
      {!page.revisions.length && <p>暂无发布记录。</p>}
      {page.revisions.map(item => {
        const id = item.deployment_revision_id;
        const option = item.option.option_id;
        const used = latest?.option.option_id === option || current.draft?.option_id === option;
        const retired = item.retirement;
        return <article key={id}>
          <h6>{item.option.model} · {id === latest?.deployment_revision_id ? '当前发布' : retired ? '已弃用' : '历史发布'}</h6>
          <p>{new Date(item.published_at).toLocaleString()} · 发布人 <bdi>{item.published_by}</bdi></p>
          {latest && id !== latest.deployment_revision_id && <p>{differences(item.option, latest.option)}</p>}
          <details><summary>配置快照 · {item.configuration_revision_id}</summary>
            <p>部署版本 <bdi>{id}</bdi></p><p>配置 SHA-256 <bdi>{item.configuration_sha256}</bdi></p>
            <OptionFacts option={item.option} />
          </details>
          {!used && <button type="button" disabled={disabled} onClick={()=>inspect(item.option.secret_ref)}>查看历史凭据</button>}
          {!retired && !used && <button type="button" disabled={disabled} onClick={() => restore(option)}>保存为回退草稿</button>}
          {retired ? <p>弃用时间 {new Date(retired.recorded_at).toLocaleString()} · 操作人 <bdi>{retired.principal_id}</bdi></p>
            : used ? <p>当前发布或草稿仍在使用这个组合。</p>
            : confirm === id ? <>
              <p role="alert">将永久移除此部署可选的配置组合 {option}。所有引用它的历史版本均标记为已弃用，已运行的任务和快照保留。其他部署不受影响。</p>
              <button type="button" disabled={disabled} onClick={() => { setConfirm(undefined); retire(option); }}>确认弃用组合</button>
              <button type="button" disabled={disabled} onClick={() => setConfirm(undefined)}>取消弃用</button>
            </> : <button type="button" disabled={disabled} onClick={() => setConfirm(id)}>弃用此组合</button>}
        </article>;
      })}
      <PageButtons pages={pages} next={page.nextCursor} />
    </>}
  </section>;
}

function ConfigurationEditor({ newlyCreated, projectId, deploymentId, onLost, onPublished }: Props) {
  const [head, setHead] = useState<WorkspaceResult<{ configuration: DeploymentConfiguration }>>();
  const [page, setPage] = useState<WorkspaceResult<OptionsPage>>();
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const [selection, setSelection] = useState('');
  const [history, setHistory] = useState(false);
  const [secret,setSecret]=useState<ModelSecretInfo>();
  const review=useRef<HTMLElement>(null);
  useEffect(()=>{ if (secret) review.current?.focus(); },[secret]);
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState<Command>();
  const [confirmRecovery, setConfirmRecovery] = useState<string>();
  const [rollout, setRollout] = useState<RolloutStatus>();
  const [rolloutStale, setRolloutStale] = useState(false);
  const job = rollout?.job;
  const preparationBlocked = job?.state === 'preparing' && (job.dependency_blocked || job.ready_members < job.members);
  const openJob = job && job.state !== 'completed' && job.state !== 'cancelled';
  const [busy, setBusy] = useState(false);
  const ticket = useRef(0);
  const working = useRef(false);
  const current = head?.ok ? head.configuration : undefined;
  const selected = page?.ok ? page.options.find(item => item.option_id === selection) : undefined;

  async function inspect(ref:string) {
    if (working.current || pending) return;
    working.current=true;
    const turn=++ticket.current;
    setBusy(true);
    setNotice('');
    setSecret(undefined);
    const result=await window.harniqo.modelSecret(projectId,deploymentId,ref).catch(unavailable);
    if (turn!==ticket.current) return;
    working.current=false;
    setBusy(false);
    if (result.ok) setSecret(result.secret);
    else if (result.error==='access_denied') { onPublished(); onLost(); }
    else setNotice(message(result.error));
  }

  async function synchronize(pages: (string | undefined)[], command?: Command) {
    if (working.current) return;
    working.current = true;
    const turn = ++ticket.current;
    setBusy(true);
    setNotice('');
    setSecret(undefined);
    let receipt: WorkspaceResult<{secret:ModelSecretInfo} | { configuration: DeploymentConfiguration } | { check: ModelCheck } | { rollout: RolloutStatus }> | undefined;
    if (command) {
      receipt = await (command.revoke
        ? window.harniqo.modelSecret(projectId,deploymentId,command.revoke.secret_ref,{key:command.key,revision:command.revoke.revision})
        : command.rollout
        ? window.harniqo.deploymentRollout(projectId, deploymentId, command.rollout, command.key)
        : command.check
        ? window.harniqo.requestModelCheck(projectId, deploymentId, command.check, command.revision, command.key)
        : command.retire
        ? window.harniqo.retireConfigurationOption(projectId, deploymentId, command.retire, command.revision, command.key)
        : command.option
        ? window.harniqo.saveDeploymentDraft(projectId, deploymentId, command.option, command.revision, command.key)
        : window.harniqo.publishDeploymentRevision(projectId, deploymentId, command.revision, command.key)).catch(unavailable);
      if (turn !== ticket.current) return;
      if (!receipt.ok && receipt.error === 'access_denied') { onPublished(); onLost(); return; }
    }
    // An idempotent write receipt describes the original mutation. Read the live revision and binding even on replay.
    const [configuration, options, jobs] = await Promise.all([
      window.harniqo.readDeploymentConfiguration(projectId, deploymentId).catch(unavailable),
      window.harniqo.listDeploymentConfigurationOptions(projectId, deploymentId, pages.at(-1)).catch(unavailable),
      window.harniqo.deploymentRollout(projectId, deploymentId).catch(unavailable),
    ]);
    if (turn !== ticket.current) return;
    working.current = false;
    setBusy(false);
    if ((!jobs.ok && jobs.error === 'access_denied') || (!configuration.ok && configuration.error === 'access_denied') || (!options.ok && options.error === 'access_denied')) {
      onPublished();
      onLost();
      return;
    }
    setConfirmRecovery(undefined);
    setRolloutStale(!jobs.ok && !!openJob);
    if (jobs.ok || !openJob) setRollout(jobs.ok ? jobs.rollout : undefined);
    setHead(configuration);
    setPage(options);
    setCursors(pages);
    setSelection('');
    if (command && receipt) {
      const uncertain = !receipt.ok && (receipt.error === 'business_unavailable' || receipt.error === 'invalid_workbench_response');
      setPending(uncertain ? command : undefined);
      setNotice(uncertain ? '操作回执未确认。可使用原操作编号重试。' : !receipt.ok ? message(receipt.error)
        : command.revoke ? '已撤销项目模型凭据 '+command.revoke.secret_ref+'。引用它的配置已停用。'
        : command.rollout ? '版本切换请求已确认。'
        : command.check ? '测试请求已受理。' : command.retire ? '配置组合已弃用。' : command.option ? '草稿保存已确认。' : '发布已确认。');
    }
    if (command?.rollout || (command?.revoke && receipt?.ok)) onPublished();
    else if (configuration.ok && (current?.published?.deployment_revision_id !== configuration.configuration.published?.deployment_revision_id
      || (current !== undefined && current.binding_status !== configuration.configuration.binding_status))) {
      onPublished();
    } else if (command && !command.check && !command.option && !command.retire && receipt?.ok && !configuration.ok) {
      onPublished();
    }
  }

  useEffect(() => {
    void synchronize([undefined]);
    return () => { ticket.current++; working.current = false; };
  }, [projectId, deploymentId]);

  // Observe only the open job. Polling must never submit an advance,
  // discard a selection, or overwrite a newer user-initiated operation.
  useEffect(() => {
    if (busy || pending || !current || !job || (job.state !== 'preparing' && job.state !== 'awaiting_data')) return;
    const turn = ticket.current;
    let active = true;
    let timer = setTimeout(refresh, 2000);
    async function refresh() {
      const next = await window.harniqo.deploymentRollout(projectId, deploymentId).catch(unavailable);
      if (!active || turn !== ticket.current) return;
      if (!next.ok) {
        setConfirmRecovery(undefined);
        if (next.error === 'access_denied') { onPublished(); onLost(); return; }
        setRolloutStale(true);
      } else {
        const fresh = next.rollout.job;
        if (!fresh || fresh.id !== job?.id || fresh.state !== job.state) {
          void synchronize(cursors);
          return;
        }
        if (!fresh.dependency_blocked && fresh.ready_members === fresh.members) setConfirmRecovery(undefined);
        setRolloutStale(false);
        setRollout(next.rollout);
      }
      timer = setTimeout(refresh, 2000);
    }
    return () => { active = false; clearTimeout(timer); };
  }, [projectId, deploymentId, busy, pending, current?.revision, job?.id, job?.state]);

  const check = current?.model_check;
  const [now, setNow] = useState(Date.now);
  const expires = check?.valid_until ? Date.parse(check.valid_until) : 0;
  const status = check?.status === 'passed' && expires <= now ? 'expired' : check?.status;
  useEffect(() => {
    if (check?.status !== 'passed') return;
    setNow(Date.now());
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, expires - Date.now() + 1));
    return () => clearTimeout(timer);
  }, [check, expires]);
  useEffect(() => {
    if (busy || check?.status !== 'pending') return;
    let active = true;
    const turn = ticket.current;
    const timer = setTimeout(async () => {
      const next = await window.harniqo.readDeploymentConfiguration(projectId, deploymentId).catch(unavailable);
      if (!active || turn !== ticket.current) return;
      if (!next.ok && next.error === 'access_denied') { onPublished(); onLost(); return; }
      if (next.ok && next.configuration.revision !== current?.revision) {
        void synchronize(cursors);
        return;
      }
      setHead(next);
    }, 1500);
    return () => { active = false; clearTimeout(timer); };
  }, [check, busy, projectId, deploymentId, current?.revision]);

  function changeVersion(action: 'start'|'advance'|'cancel') {
    if (!current) return;
    const revision = current.revision;
    const key = crypto.randomUUID();
    if (action === 'start' && current.draft) {
      void synchronize(cursors, { revision, key, rollout: {action, expected_revision:revision, option_id:current.draft.option_id} });
    } else if (action !== 'start' && job && job.state !== 'completed' && job.state !== 'cancelled') {
      void synchronize(cursors, { revision, key, rollout: {action, job_id:job.id, expected_state:job.state} });
    }
  }
  const published = current?.published;
  const draft = current?.draft;
  return <section className="deployment-configuration" aria-label="部署运行配置" aria-busy={busy}>
    <button type="button" disabled={busy} onClick={() => void synchronize(cursors)}>刷新配置与绑定状态</button>
    {busy && <p role="status">正在与平台同步…</p>}
    {notice && <p role="status">{notice}</p>}
    {pending && <button type="button" disabled={busy} onClick={() => void synchronize(cursors, pending)}>重试上次操作</button>}
    {head && !head.ok && <p role="alert">{message(head.error)}</p>}
    {current && <>
      <h5>模型凭据</h5>
      <p>更换凭据时，选择使用新引用的已批准组合，保存草稿并测试连接。发布且绑定成功后，可从发布历史撤销旧引用。</p>
      {published && <button type="button" disabled={busy || !!pending} onClick={()=>void inspect(published.option.secret_ref)}>查看当前凭据</button>}
      {draft && draft.secret_ref!==published?.option.secret_ref &&
        <button type="button" disabled={busy || !!pending} onClick={()=>void inspect(draft.secret_ref)}>查看草稿凭据</button>}
      {secret && <section ref={review} tabIndex={-1} aria-label="项目凭据影响范围">
        <p>项目模型凭据 <code>{secret.secret_ref}</code></p>
        {secret.revoked ? <p role="status">此引用已永久撤销，请更换配置组合。</p> : <>
          <p>关联 {secret.deployments} 个部署、{secret.options} 个可用组合和 {secret.templates} 个模板。</p>
          <p role="alert">撤销会永久停用整个项目内使用此引用的配置，可能中断正在运行的任务。供应商侧的密钥仍需单独停用。</p>
          <button type="button" disabled={busy || !!pending} onClick={()=>void synchronize([undefined],
            {revoke:secret,revision:current.revision,key:crypto.randomUUID()})}>确认永久撤销此引用</button>
        </>}
        <button type="button" disabled={busy} onClick={()=>setSecret(undefined)}>关闭凭据详情</button>
      </section>}
      <h5>当前发布</h5>
      <p>{current.binding_status === 'unpublished' ? '尚未发布' : current.binding_status === 'ready'
        ? '当前版本已绑定执行目标' : '当前版本正在等待执行绑定'}</p>
      {published && <>
        <dl className="configuration-facts">
          <dt>配置版本</dt><dd>{published.configuration_revision_id}</dd>
          <dt>部署版本</dt><dd>{published.deployment_revision_id}</dd>
          <dt>配置 SHA-256</dt><dd>{published.configuration_sha256}</dd>
        </dl>
        <details><summary>已发布配置 · {published.option.model}</summary><OptionFacts option={published.option} /></details>
      </>}
      {published && <button type="button" aria-expanded={history} onClick={() => setHistory(value => !value)}>
        {history ? '收起发布历史' : '查看发布历史'}
      </button>}
      {history && published && <ConfigurationHistory inspect={inspect} projectId={projectId} current={current} disabled={busy || !!pending || !!openJob || !rollout}
        restore={option => void synchronize([undefined], { option, revision: current.revision, key: crypto.randomUUID() })}
        onLost={() => { onPublished(); onLost(); }}
        retire={retire => void synchronize([undefined], { retire, revision: current.revision, key: crypto.randomUUID() })} />}
      {published && !rollout && <p role="alert">版本作业状态未知，请刷新配置与绑定状态。</p>}
      {job && <section aria-label="版本切换">
        <h5>{job.rollback_revision_id ? '回退' : '升级'}作业</h5>
        <p>作业编号 <code>{job.id}</code></p>
        <p>来源版本 <code>{job.source_revision_id}</code></p>
        {job.recovery_of && <p>正在恢复的作业 <code>{job.recovery_of}</code></p>}
        {job.resumed_from && <p>已取消回退，继续准备原作业 <code>{job.resumed_from}</code> 的版本。</p>}
        {job.rollback_revision_id && <p>回退依据 <code>{job.rollback_revision_id}</code></p>}
        {job.target_revision_id && <p>新版本 <code>{job.target_revision_id}</code></p>}
        <p role="status">{rolloutStale ? '暂时无法核对进度。以下为上次读取的状态，重新连接前暂停操作。'
          : job.state === 'draining' ? '已暂停接单。等待活动任务与执行资源排空。'
          : job.state === 'awaiting_data' ? job.data_checked ? '运维已核对数据兼容性。' : '等待运维核对数据兼容性和匹配的迁移或恢复记录。'
          : job.dependency_blocked ? '切换已暂停。请核对配置选项、固定的运行版本和 MCP 安装，恢复依赖后刷新，或回退到切换前版本。'
          : job.state === 'preparing' ? preparationBlocked ? '请在托管实例中处理未就绪的成员。' : '已发布新修订，可以核对并完成切换。'
          : job.state === 'completed' ? '切换已完成。请核对运行状态，按需恢复接单。' : '作业已取消。请按需恢复接单。'}</p>
        {job.state === 'preparing' && <p>成员就绪 {job.ready_members} / {job.members}</p>}
        {openJob && !rolloutStale && <>
          <button type="button" disabled={busy || !!pending ||
            (job.state === 'preparing' ? preparationBlocked
              : job.state === 'awaiting_data' ? !job.data_checked || status !== 'passed'
              : !job.requires_data_check && status !== 'passed')}
            onClick={() => changeVersion('advance')}>{job.state === 'preparing' ? '核对并完成切换'
              : job.state === 'draining' && job.requires_data_check ? '排空后检查数据' : '排空后发布并准备实例'}</button>
          {preparationBlocked && job.target_revision_id &&
            job.target_revision_id === published?.deployment_revision_id && (confirmRecovery === job.id ? <>
              <p role="alert">将停止准备此版本，按切换前版本 {job.source_revision_id} 建立回退草稿。旧会话保留，重新验证并发布前将保持暂停接单。</p>
              <button type="button" disabled={busy || !!pending} onClick={() => {
                if (!job.target_revision_id) return;
                void synchronize(cursors, { revision: current.revision, key: crypto.randomUUID(), rollout: {
                  action: 'recover', expected_state: 'preparing', job_id: job.id,
                  source_revision_id: job.source_revision_id, target_revision_id: job.target_revision_id,
                }});
              }}>确认创建回退作业</button>
              <button type="button" disabled={busy || !!pending} onClick={() => setConfirmRecovery(undefined)}>继续等待实例</button>
            </> : <button type="button" disabled={busy || !!pending} onClick={() => setConfirmRecovery(job.id)}>回退到切换前版本</button>)}
          {!job.target_revision_id && <button type="button" disabled={busy || !!pending} onClick={() => changeVersion('cancel')}>
            {job.recovery_of ? '取消回退并继续准备原版本' : '取消切换'}</button>}
        </>}
      </section>}
      {(!newlyCreated || published) && <PreparationPanel firstGrant={newlyCreated===true} projectId={projectId} deploymentId={deploymentId}
        publishedRevision={published?.deployment_revision_id} onLost={onLost}
        onAvailability={() => { onPublished(); void synchronize(cursors); }} />}
      <h5>配置草稿</h5>
      <p>当前编辑版本 {current.revision}</p>
      {draft ? <details><summary>已保存草稿 · {draft.model}</summary><OptionFacts option={draft} /></details> : <p>尚未保存草稿。</p>}
      {draft && <section aria-label="草稿模型验证">
        <p>测试 {draft.model} 会向供应商发送一次固定短指令，最多请求 16 个输出 token，可能产生费用。不会发送工作区内容。</p>
        <button type="button" disabled={busy || !!pending || status === 'pending' || (!!selection && selection !== draft.option_id)}
          onClick={() => void synchronize(cursors, { check: draft.option_id, revision: current.revision, key: crypto.randomUUID() })}>
          测试草稿模型连接
        </button>
        <p role="status">{status ? outcomes[status] : '发布前须验证此草稿的模型连接。'}
          {status === 'passed' && <> 有效至 {new Date(expires).toLocaleString()}。发布时还会核对运行时能力。</>}</p>
      </section>}
      {page && !page.ok && <p role="alert">{message(page.error)}</p>}
      {page?.ok && <>
        {!page.options.length && cursors.length===1 && <p role="status">此项目暂无可用配置。请管理员为项目批准 Hermes 模型、执行目标和预算，再刷新配置。</p>}
        <label>已批准的配置组合
          <select value={selection} disabled={busy || !!pending || !page.options.length} onChange={event => setSelection(event.currentTarget.value)}>
            <option value="">{page.options.length ? '选择配置组合' : '此页没有可用组合'}</option>
            {page.options.map(item => <option key={item.option_id} value={item.option_id}>
              {item.model} · 凭据 {item.secret_ref} · {memorySummary(item)} · {skillSummary(item)} · {toolSummary(item)} · {item.limits.vcpus} vCPU · {item.limits.memory_mib} MiB · {item.option_id}
            </option>)}
          </select>
        </label>
        <div className="workbench-history-pages">
          {cursors.length > 1 && <button type="button" disabled={busy || !!pending} onClick={() => void synchronize([undefined])}>组合首页</button>}
          {cursors.length > 1 && <button type="button" disabled={busy || !!pending} onClick={() => void synchronize(cursors.slice(0, -1))}>上一页组合</button>}
          {page.nextCursor && <button type="button" disabled={busy || !!pending} onClick={() => void synchronize([...cursors.slice(-31), page.nextCursor!])}>下一页组合</button>}
        </div>
        {selected && <>
          <OptionFacts option={selected} />
          {published && published.option.secret_ref!==selected.secret_ref &&
            <p role="status">保存后将使用新的模型凭据。请核对模型端点和其他配置变更。</p>}
          <button type="button" disabled={busy || !!pending} onClick={()=>void inspect(selected.secret_ref)}>查看所选凭据</button>
        </>}
      </>}
      <div className="workbench-history-pages">
        <button type="button" disabled={busy || !!pending || !!openJob || !selected || selected.option_id === draft?.option_id}
          onClick={() => selected && void synchronize(cursors, { option: selected.option_id, revision: current.revision, key: crypto.randomUUID() })}>保存草稿</button>
        {published && !openJob && draft && <p>切换会暂停接单。历史组合将按回退处理，保留旧会话并为成员准备新实例。</p>}
        {published ? !openJob && <button type="button"
          disabled={busy || !!pending || !rollout || !draft || (!!selection && selection !== draft.option_id) || draft.option_id === published.option.option_id}
          onClick={() => changeVersion('start')}>暂停接单并开始切换</button>
          : <button type="button" disabled={busy || !!pending || status !== 'passed' || !draft || (!!selection && selection !== draft.option_id)}
          onClick={() => void synchronize(cursors, { revision: current.revision, key: crypto.randomUUID() })}>发布已保存草稿</button>}
      </div>
    </>}
  </section>;
}

export function DeploymentConfigurationPanel(props: Props) {
  const [open, setOpen] = useState(props.newlyCreated===true);
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>部署运行配置</summary>
    {open && <ConfigurationEditor {...props} />}
  </details>;
}
