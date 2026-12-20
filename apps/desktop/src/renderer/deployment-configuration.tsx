import { useEffect, useRef, useState } from 'react';
import { PreparationPanel } from './deployment-preparations';
import type { DeploymentConfiguration, DeploymentConfigurationOption, WorkspaceResult } from '../shared/interface';

type Props = { newlyCreated?: boolean; projectId: string; deploymentId: string; onLost: () => void; onPublished: () => void };
type OptionsPage = { options: DeploymentConfigurationOption[]; nextCursor: string | null };
type Command = { option?: string; revision: number; key: string };
const unavailable = () => ({ ok: false, error: 'business_unavailable' } as const);
const messages: Record<string, string> = {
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

function OptionFacts({ option }: { option: DeploymentConfigurationOption }) {
  const { limits } = option;
  return <dl className="configuration-facts">
    <dt>模型</dt><dd>{option.model}</dd>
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

function ConfigurationEditor({ newlyCreated, projectId, deploymentId, onLost, onPublished }: Props) {
  const [head, setHead] = useState<WorkspaceResult<{ configuration: DeploymentConfiguration }>>();
  const [page, setPage] = useState<WorkspaceResult<OptionsPage>>();
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const [selection, setSelection] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState<Command>();
  const [busy, setBusy] = useState(false);
  const ticket = useRef(0);
  const working = useRef(false);
  const current = head?.ok ? head.configuration : undefined;
  const selected = page?.ok ? page.options.find(item => item.option_id === selection) : undefined;

  async function synchronize(pages: (string | undefined)[], command?: Command) {
    if (working.current) return;
    working.current = true;
    const turn = ++ticket.current;
    setBusy(true);
    setNotice('');
    let receipt: WorkspaceResult<{ configuration: DeploymentConfiguration }> | undefined;
    if (command) {
      receipt = await (command.option
        ? window.harniqo.saveDeploymentDraft(projectId, deploymentId, command.option, command.revision, command.key)
        : window.harniqo.publishDeploymentRevision(projectId, deploymentId, command.revision, command.key)).catch(unavailable);
      if (turn !== ticket.current) return;
      if (!receipt.ok && receipt.error === 'access_denied') { onPublished(); onLost(); return; }
    }
    // An idempotent write receipt describes the original mutation. Read the live revision and binding even on replay.
    const [configuration, options] = await Promise.all([
      window.harniqo.readDeploymentConfiguration(projectId, deploymentId).catch(unavailable),
      window.harniqo.listDeploymentConfigurationOptions(projectId, deploymentId, pages.at(-1)).catch(unavailable),
    ]);
    if (turn !== ticket.current) return;
    working.current = false;
    setBusy(false);
    if ((!configuration.ok && configuration.error === 'access_denied') || (!options.ok && options.error === 'access_denied')) {
      onPublished();
      onLost();
      return;
    }
    setHead(configuration);
    setPage(options);
    setCursors(pages);
    setSelection('');
    if (command && receipt) {
      const uncertain = !receipt.ok && (receipt.error === 'business_unavailable' || receipt.error === 'invalid_workbench_response');
      setPending(uncertain ? command : undefined);
      setNotice(uncertain ? '操作回执未确认。可使用原操作编号重试。' : !receipt.ok ? message(receipt.error)
        : command.option ? '草稿保存已确认。' : '发布已确认。');
    }
    if (configuration.ok && (current?.published?.deployment_revision_id !== configuration.configuration.published?.deployment_revision_id
      || (current !== undefined && current.binding_status !== configuration.configuration.binding_status))) {
      onPublished();
    } else if (command && !command.option && receipt?.ok && !configuration.ok) {
      onPublished();
    }
  }

  useEffect(() => {
    void synchronize([undefined]);
    return () => { ticket.current++; working.current = false; };
  }, [projectId, deploymentId]);

  const published = current?.published;
  const draft = current?.draft;
  return <section className="deployment-configuration" aria-label="部署运行配置" aria-busy={busy}>
    <button type="button" disabled={busy} onClick={() => void synchronize(cursors)}>刷新配置与绑定状态</button>
    {busy && <p role="status">正在与平台同步…</p>}
    {notice && <p role="status">{notice}</p>}
    {pending && <button type="button" disabled={busy} onClick={() => void synchronize(cursors, pending)}>重试上次操作</button>}
    {head && !head.ok && <p role="alert">{message(head.error)}</p>}
    {current && <>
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
      {(!newlyCreated || published) && <PreparationPanel firstGrant={newlyCreated===true} projectId={projectId} deploymentId={deploymentId}
        publishedRevision={published?.deployment_revision_id} onLost={onLost}
        onAvailability={() => { onPublished(); void synchronize(cursors); }} />}
      <h5>配置草稿</h5>
      <p>当前编辑版本 {current.revision}</p>
      {draft ? <details><summary>已保存草稿 · {draft.model}</summary><OptionFacts option={draft} /></details> : <p>尚未保存草稿。</p>}
      {page && !page.ok && <p role="alert">{message(page.error)}</p>}
      {page?.ok && <>
        {!page.options.length && cursors.length===1 && <p role="status">此项目暂无可用配置。请管理员为项目批准 Hermes 模型、执行目标和预算，再刷新配置。</p>}
        <label>已批准的配置组合
          <select value={selection} disabled={busy || !!pending || !page.options.length} onChange={event => setSelection(event.currentTarget.value)}>
            <option value="">{page.options.length ? '选择配置组合' : '此页没有可用组合'}</option>
            {page.options.map(item => <option key={item.option_id} value={item.option_id}>
              {item.model} · {item.limits.vcpus} vCPU · {item.limits.memory_mib} MiB · {item.option_id}
            </option>)}
          </select>
        </label>
        <div className="workbench-history-pages">
          {cursors.length > 1 && <button type="button" disabled={busy || !!pending} onClick={() => void synchronize([undefined])}>组合首页</button>}
          {cursors.length > 1 && <button type="button" disabled={busy || !!pending} onClick={() => void synchronize(cursors.slice(0, -1))}>上一页组合</button>}
          {page.nextCursor && <button type="button" disabled={busy || !!pending} onClick={() => void synchronize([...cursors.slice(-31), page.nextCursor!])}>下一页组合</button>}
        </div>
        {selected && <OptionFacts option={selected} />}
      </>}
      <div className="workbench-history-pages">
        <button type="button" disabled={busy || !!pending || !selected || selected.option_id === draft?.option_id}
          onClick={() => selected && void synchronize(cursors, { option: selected.option_id, revision: current.revision, key: crypto.randomUUID() })}>保存草稿</button>
        <button type="button" disabled={busy || !!pending || !draft || (!!selection && selection !== draft.option_id) || draft.option_id === published?.option.option_id}
          onClick={() => void synchronize(cursors, { revision: current.revision, key: crypto.randomUUID() })}>发布已保存草稿</button>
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
