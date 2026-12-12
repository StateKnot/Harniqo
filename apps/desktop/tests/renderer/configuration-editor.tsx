import { createRoot } from 'react-dom/client';
import type { DeploymentConfiguration, DeploymentConfigurationOption, DesktopInterface } from '../../src/shared/interface';
import { DeploymentConfigurationPanel } from '../../src/renderer/deployment-configuration';

const projectId = crypto.randomUUID();
const deploymentId = crypto.randomUUID();
const option: DeploymentConfigurationOption = {
  option_id: crypto.randomUUID(), execution_target_id: crypto.randomUUID(), harness_release_id: crypto.randomUUID(),
  adapter_release_id: crypto.randomUUID(), model: 'fixture-model', endpoint_ref: crypto.randomUUID(), secret_ref: crypto.randomUUID(),
  image_digest: 'sha256:' + 'b'.repeat(64), budget_policy_id: crypto.randomUUID(),
  limits: { vcpus: 2, memory_mib: 2048, disk_mib: 8192, wall_time_seconds: 600, max_output_bytes: 10000 },
};
let head: DeploymentConfiguration = { deployment_id: deploymentId, revision: 0, draft: null, published: null, binding_status: 'unpublished' };
let approved = true;
let authorized = true;
let catalogRefreshes = 0;
let publishedKey = '';
let publishCalls = 0;
const denied = { ok: false, error: 'access_denied' } as const;
const writes: string[] = [];
const root = document.getElementById('root')!;
const api: Pick<DesktopInterface, 'readDeploymentConfiguration' | 'listDeploymentConfigurationOptions' | 'saveDeploymentDraft' | 'publishDeploymentRevision'> = {
  readDeploymentConfiguration: async () => authorized ? { ok: true, configuration: { ...head } } : denied,
  listDeploymentConfigurationOptions: async () => authorized ? { ok: true, options: approved ? [option] : [], nextCursor: null } : denied,
  saveDeploymentDraft: async (project, deployment, id, revision) => {
    if (project !== projectId || deployment !== deploymentId || id !== option.option_id || revision !== 0) throw new Error('unexpected draft');
    writes.push('draft');
    head = { ...head, draft: option, revision: 1 };
    return { ok: true, configuration: { ...head } };
  },
  publishDeploymentRevision: async (project, deployment, revision, key) => {
    if (project !== projectId || deployment !== deploymentId || revision !== 1) throw new Error('unexpected publication');
    publishCalls++;
    if (publishCalls === 1) {
      publishedKey = key;
      writes.push('publish');
      head = { ...head, revision: 2, binding_status: 'awaiting_binding', published: {
        option, deployment_revision_id: crypto.randomUUID(), configuration_revision_id: crypto.randomUUID(), configuration_sha256: 'a'.repeat(64),
      } };
      return { ok: false, error: 'business_unavailable' }; // The server committed before the reply was lost.
    }
    if (key !== publishedKey) throw new Error('idempotency key changed');
    head = { ...head, binding_status: 'ready' };
    return { ok: true, configuration: { ...head, binding_status: 'awaiting_binding' } };
  },
};
Object.defineProperty(window, 'harniqo', { value: api });
createRoot(root).render(<DeploymentConfigurationPanel projectId={projectId} deploymentId={deploymentId}
  onPublished={() => { catalogRefreshes++; }} onLost={() => { root.dataset.lost = 'true'; }} />);

async function until(description: string, check: () => boolean) {
  const deadline = performance.now() + 4000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
const textIncludes = (text: string) => root.textContent.includes(text);
function click(label: string) {
  const button = Array.from(root.querySelectorAll('button')).find(node => node.textContent === label);
  if (!button || button.disabled) throw new Error('Missing enabled button: ' + label);
  button.click();
}
async function run() {
  await until('configuration control mounted', () => !!root.querySelector('details > summary'));
  root.querySelector<HTMLElement>('details > summary')!.click();
  await until('initial state', () => textIncludes('尚未发布'));
  const select = root.querySelector('select')!;
  select.value = option.option_id;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await until('approved option selected', () => textIncludes(option.execution_target_id));
  click('保存草稿');
  await until('saved draft', () => textIncludes('草稿保存已确认。'));
  click('发布已保存草稿');
  await until('uncertain publication and live state', () => textIncludes('重试上次操作') && textIncludes('当前版本正在等待执行绑定'));
  click('重试上次操作');
  await until('current GET supersedes replay receipt', () => textIncludes('当前版本已绑定执行目标') && !textIncludes('重试上次操作'));
  if (writes.join(',') !== 'draft,publish' || publishCalls !== 2 || !textIncludes('a'.repeat(64))) throw new Error('unexpected published revision');

  const beforeWithdrawal = catalogRefreshes;
  head = { ...head, binding_status: 'awaiting_binding' };
  approved = false;
  click('刷新配置与绑定状态');
  await until('withdrawal refreshes both pickers and personal catalog', () => textIncludes('当前版本正在等待执行绑定')
    && textIncludes('此页没有可用组合') && catalogRefreshes > beforeWithdrawal);
  const beforeRevocation = catalogRefreshes;
  authorized = false;
  click('刷新配置与绑定状态');
  await until('revocation refreshes personal catalog and closes management', () => root.dataset.lost === 'true' && catalogRefreshes > beforeRevocation);
  return { writes, publishCalls, catalogRefreshes };
}
Object.defineProperty(window, 'configurationEditorRegression', { value: run });
