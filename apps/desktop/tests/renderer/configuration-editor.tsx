import '../../src/renderer/style.css';
import { App } from '../../src/renderer/app';
import { ArtifactList, type Baseline } from '../../src/renderer/artifact-list';
import { createRoot } from 'react-dom/client';
import type { RuntimeRelease, DeploymentPreparation, DeploymentConfiguration, DeploymentConfigurationOption, DesktopInterface } from '../../src/shared/interface';
import { ExecutionIdentity } from '../../src/renderer/run-identity';
import { RunRecoveryPanel } from '../../src/renderer/run-recovery';
import { RunActivity, RunProgress, RunTimeline } from '../../src/renderer/run-activity';
import {forgetReports} from '../../src/renderer/report-removal';
import {RetentionPanel} from '../../src/renderer/retention-settings';
import { ProjectBudget } from '../../src/renderer/project-budget';
import { RunUsage } from '../../src/renderer/run-usage';
import { Datasets } from '../../src/renderer/datasets';
import { ExperimentEditor } from '../../src/renderer/experiments';
import { LocalReportReader } from '../../src/renderer/local-report';
import { CandidateConditions } from '../../src/renderer/result-tables';
import { ReportReplies } from '../../src/renderer/experiment-replies';
import type { LocalReport } from '@harniqo/client/experiment-reader';
import { PendingNavigation, PendingInbox } from '../../src/renderer/pending-navigation';
import { ToolApprovals } from '../../src/renderer/tool-approvals';
import { ProjectInteractions } from '../../src/renderer/project-interactions';
import { QuestionInbox } from '../../src/renderer/question-inbox';
import { ComparisonHistory, ComparisonPanel, ComparisonNavigation } from '../../src/renderer/comparisons';
import { reportFixture,archiveFixture, comparisonAnalysis, comparisonPlan, comparisonPreset, comparisonRun, experimentFixture, executionFixture, usageFixture } from '../comparison-fixture';
import {TeamPanel} from '../../src/renderer/team';
import { Workbench } from '../../src/renderer/workbench';
import { ProjectDeploymentManagement } from '../../src/renderer/project-deployments';
import { DeploymentConfigurationPanel } from '../../src/renderer/deployment-configuration';

const organizationId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const sessionId = crypto.randomUUID();
const priorSessionId = crypto.randomUUID();
const deploymentId = crypto.randomUUID();
const option: DeploymentConfigurationOption = {
  mcp:[{name:'reports',version:'1.0.0',installation_id:crypto.randomUUID(),manifest_sha256:'f'.repeat(64),tools:['lookup']}],
  memory_policy:'workspace',
  skills:[{name:'outline',version:'1.2.0',sha256:'c'.repeat(64)}],
  tool_policy:{ read_inputs:true, write_output:'approval', clarify:false },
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
const member = crypto.randomUUID();
const runtimeId = crypto.randomUUID();
const preparationId = crypto.randomUUID();
let preparation: DeploymentPreparation | undefined;
let startKey = '';
let starts = 0;
let readyOnRead = false;
let cleanupCalls = 0;
const proofId=crypto.randomUUID();
const yes:RuntimeRelease['features']['files']={status:'supported',evidence_ids:[proofId],limitations:[]};
const unknown:RuntimeRelease['features']['files']={status:'unknown',evidence_ids:[],limitations:[]};
const fixtureRelease:RuntimeRelease={
  id:crypto.randomUUID(),harness:'hermes',harness_version:'fixture-h1',harness_release_id:option.harness_release_id,
  adapter_release_id:option.adapter_release_id,adapter_version:'fixture-a1',image_digest:option.image_digest,
  harness_source:'https://example.invalid/h',adapter_source:'https://example.invalid/a',image_source:'https://example.invalid/i',
  license:'MIT',stage:'preview',configuration_schema:'ConfigurationOption',profile:'workspace_vm',integration_mode:'managed_native',
  stop_guarantee:'logical_turn',features:{mcp_tools:yes,workspace_memory:yes,new_session:yes,files:yes,reliable_stop:yes,tool_approval:yes,usage:unknown,
    event_history:unknown,artifacts:unknown,identity_attribution:unknown,native_resume:unknown,checkpoint_resume:unknown,
    clarification:unknown,branching:unknown,model_configuration:unknown},
  evidence:[{id:proofId,suite:'fixture-suite',report_sha256:'f'.repeat(64),tested_at:'2026-10-01T00:00:00Z',
    passed:['new_session','files','reliable_stop','workspace_memory','mcp_tools','tool_approval']}],
};
let approvalDisabled=false;
let pendingConsent=false;
let mcpDisabled=false;
let canRequestConsent=true;
let personalGrant:string|null=null;
const api: Pick<DesktopInterface, 'deploymentRollout' | 'listRuntimeReleases' | 'changeMcpAuthorization' | 'readSessionCapabilities' | 'listTasks' | 'listQuestions' | 'listApprovals' | 'listPreparationMembers' | 'listDeploymentPreparations' | 'readDeploymentPreparation'
  | 'modelSecret' | 'requestModelCheck' | 'listDeploymentConfigurationHistory' | 'retireConfigurationOption'
  | 'startDeploymentPreparation' | 'changeDeploymentPreparation' | 'readDeploymentConfiguration' | 'listDeploymentConfigurationOptions' | 'saveDeploymentDraft' | 'publishDeploymentRevision'> = {
  listRuntimeReleases:async()=>({ok:true,schema:'{}',releases:[fixtureRelease,{
    ...fixtureRelease,id:crypto.randomUUID(),stage:'stable',harness_version:'catalog-v2',
    features:{...fixtureRelease.features,event_history:yes,artifacts:yes,identity_attribution:yes,model_configuration:yes},
    evidence:[{...fixtureRelease.evidence[0]!,passed:[...fixtureRelease.evidence[0]!.passed,
      'event_history','artifacts','identity_attribution','model_configuration']}],
  }],nextCursor:null}),
  changeMcpAuthorization:async(_deployment,_session,id,grant)=>{
    if(id!==option.mcp![0]!.installation_id || grant!==personalGrant) throw Error('wrong grant');
    personalGrant=grant ? null : crypto.randomUUID();
    pendingConsent=!personalGrant;
    return {ok:true,status:personalGrant ? 'authorized' : 'revoked'};
  },
  readSessionCapabilities:async()=>({ok:true,capabilities:{release:fixtureRelease,deployment_revision_id:deploymentId,
    mcp:option.mcp!,memory_policy:'workspace',required_capabilities:['new_session','workspace_memory','mcp_tools'],
    ...(pendingConsent && canRequestConsent || personalGrant ? {mcp_authorizations:[{installation_id:option.mcp![0]!.installation_id,scopes:['reports.read'],grant_id:personalGrant}]} : {}),
    missing:pendingConsent || mcpDisabled ? ['mcp_tools'] : [],disabled_by_policy:mcpDisabled?['clarification','mcp_tools']:approvalDisabled?['clarification','tool_approval']:['clarification']}}),
  listTasks: async () => ({ok:true,items:[],nextCursor:null,unreadCount:0,notificationsAvailable:true}),
  listQuestions: async () => ({ ok: true, items: [], nextCursor: null }),
  listApprovals: async () => ({ ok: true, items: [], nextCursor: null }),
  listPreparationMembers: async () => ({ ok: true, members: [member], nextCursor: null }),
  listDeploymentPreparations: async () => ({ ok: true, preparations: [], nextCursor: null }), // Newly allocated UUID is outside this page.
  readDeploymentPreparation: async (_project, _deployment, id) => {
    if (!preparation || preparation.preparation_id !== id) throw new Error('unknown preparation');
    if (readyOnRead && preparation.state === 'preparing') preparation = { ...preparation, state: 'ready', revision: 4 };
    return { ok: true, preparation: { ...preparation } };
  },
  startDeploymentPreparation: async (project, deployment, principal, revision, key) => {
    if (project !== projectId || deployment !== deploymentId || member !== principal || revision !== head.published?.deployment_revision_id) throw new Error('wrong target');
    starts++;
    if (!startKey) {
      startKey = key;
      preparation = { preparation_id: preparationId, principal_id: principal, deployment_revision_id: revision,
        runtime_instance_id: runtimeId, revision: 2, state: 'failed', diagnostic_code: 'capacity_unavailable' };
      return { ok: false, error: 'business_unavailable' };
    }
    if (startKey !== key || !preparation) throw new Error('duplicate preparation');
    return { ok: true, preparation: { ...preparation, revision: 1, state: 'queued', diagnostic_code: null } };
  },
  changeDeploymentPreparation: async (_project, _deployment, id, action, revision) => {
    if (!preparation || preparation.preparation_id !== id || preparation.revision !== revision) throw new Error('wrong revision');
    if (action === 'retry') preparation = { ...preparation, revision: 3, state: 'preparing', diagnostic_code: null };
    else {
      cleanupCalls++;
      preparation = { ...preparation, revision: revision + 1, state: cleanupCalls === 1 ? 'cleanup_failed' : 'cleaned',
        diagnostic_code: cleanupCalls === 1 ? 'active_runs' : null };
    }
    return { ok: true, preparation: { ...preparation } };
  },
  listDeploymentConfigurationHistory: async () => {
    const metadata = { published_at:'2026-12-20T08:10:00Z', published_by:projectId };
    if (!head.published) return denied;
    return {ok:true,nextCursor:null,revisions:[
      {...head.published,...metadata,retirement:null},
      {...head.published,...metadata,option:{...option,secret_ref:oldRef,model:'older/model',memory_policy:'disabled',skills:[{name:'outline',version:'1.0.0',sha256:'d'.repeat(64)}],tool_policy:{read_inputs:true,write_output:'disabled',clarify:false},option_id:oldOption},deployment_revision_id:oldRelease,
        configuration_revision_id:oldConfig,retirement:retired ? {principal_id:projectId,recorded_at:'2026-12-21T08:10:00Z'} : null},
    ]};
  },
  modelSecret: async (project,deployment,ref,change)=>{
    if (project!==projectId || deployment!==deploymentId || ref!==oldRef) throw Error('wrong secret');
    if (change) {
      if (!change.key || change.revision!=='c'.repeat(64)) throw Error('wrong revision');
      revoked=true;
    }
    return {ok:true,secret:{secret_ref:ref,revoked,deployments:revoked?0:2,options:revoked?0:3,templates:0,revision:'c'.repeat(64)}};
  },
  retireConfigurationOption: async (project,deployment,id,revision) => {
    if (project!==projectId || deployment!==deploymentId || id!==oldOption || revision!==2) throw Error('wrong retirement');
    retired=true;
    head={...head,revision:3};
    return {ok:true,configuration:head};
  },
  deploymentRollout: async () => ({ok:true,rollout:{deployment_id:deploymentId,job:null}}),
  readDeploymentConfiguration: async () => authorized ? { ok: true, configuration: { ...head } } : denied,
  listDeploymentConfigurationOptions: async () => authorized ? { ok: true, options: approved ? [option] : [], nextCursor: null } : denied,
  requestModelCheck: async (project,deployment,id,revision) => {
    if (project!==projectId || deployment!==deploymentId || revision!==head.revision || id!==head.draft?.option_id)
      throw Error('invalid verification scope');
    const check = {id:crypto.randomUUID(),option_id:id,revision,started_at:new Date().toISOString(),
      status:'pending' as const,valid_until:null};
    head={...head,model_check:check};
    setTimeout(()=>{
      if (head.model_check?.id===check.id) head={...head,model_check:{...check,status:'passed',
        valid_until:new Date(Date.now()+600000).toISOString()}};
    },100);
    return {ok:true,check};
  },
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
let retired=false;
let revoked=false;
const oldRef=crypto.randomUUID(), oldOption=crypto.randomUUID(), oldRelease=crypto.randomUUID(), oldConfig=crypto.randomUUID();
Object.assign(api, {
  onTaskNotice:()=>()=>{},
  listWorkbenchProjects:async()=>{
    const result = await window.harniqo.listHarnessDeployments();
    if (!result.ok) return result;
    const projects = [...new Set(result.deployments.map(item => item.organizationId+'/'+item.projectId))];
    return {ok:true, projects:projects.length ? projects : [organizationId+'/'+projectId], nextCursor:null};
  },
  selectWorkbenchProject:async(scope:string)=>{
    const result = await window.harniqo.listHarnessDeployments();
    return result.ok ? {ok:true, deployments:result.deployments.filter(item=>item.organizationId+'/'+item.projectId===scope)} : result;
  },
} satisfies Pick<DesktopInterface,'listWorkbenchProjects'|'selectWorkbenchProject'|'onTaskNotice'>);
Object.defineProperty(window, 'harniqo', { value: api });
const tree=createRoot(root);
tree.render(<DeploymentConfigurationPanel projectId={projectId} deploymentId={deploymentId}
  onPublished={() => { catalogRefreshes++; }} onLost={() => { root.dataset.lost = 'true'; }} />);

async function until(description: string, check: () => boolean) {
  const deadline = performance.now() + 4000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error(description);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
const textIncludes = (text: string) => root.textContent.includes(text);
const enabled=(label:string)=>Array.from(root.querySelectorAll('button')).some(b=>b.textContent===label && !b.disabled);
function click(label: string) {
  const button = Array.from(root.querySelectorAll('button')).find(node => node.textContent === label);
  if (!button || button.disabled) throw new Error('Missing enabled button: ' + label);
  button.click();
}
async function verifyModel() {
  const publish=()=>Array.from(root.querySelectorAll('button')).find(b=>b.textContent==='发布已保存草稿');
  if (!publish()?.disabled) throw Error('unverified publication enabled');
  click('测试草稿模型连接');
  await until('model check pending',()=>textIncludes('正在验证模型') && !!publish()?.disabled);
  await until('checked draft enables publish',()=>textIncludes('模型连接验证通过') && publish()?.disabled===false);
}
async function run() {
  await until('configuration control mounted', () => !!root.querySelector('details > summary'));
  root.querySelector<HTMLElement>('details > summary')!.click();
  await until('initial state', () => textIncludes('尚未发布'));
  const select = root.querySelector('select')!;
  select.value = option.option_id;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await until('approved option selected', () => textIncludes(option.execution_target_id)
    && textIncludes('lookup') && textIncludes('发布后，获准执行的成员') && textIncludes('仅当前工作区保留笔记') && textIncludes('outline@1.2.0') && textIncludes('c'.repeat(64))
    && textIncludes('可读取输入 · 禁止发起澄清 · 写入产物需逐次审批'));
  click('保存草稿');
  await until('saved draft', () => textIncludes('草稿保存已确认。'));
  await verifyModel();
  click('发布已保存草稿');
  await until('uncertain publication and live state', () => textIncludes('重试上次操作') && textIncludes('当前版本正在等待执行绑定'));
  click('重试上次操作');
  await until('current GET supersedes replay receipt', () => textIncludes('当前版本已绑定执行目标') && !textIncludes('重试上次操作'));
  if (writes.join(',') !== 'draft,publish' || publishCalls !== 2 || !textIncludes('a'.repeat(64))) throw new Error('unexpected published revision');

  click('查看发布历史');
  await until('publication differences',()=>textIncludes('与当前版本不同的设置 · 模型、凭据、产物审批、技能版本或顺序、记忆策略') && textIncludes('已关闭工作区笔记') && textIncludes('outline@1.0.0') && textIncludes(oldRelease));
  if (Array.from(root.querySelectorAll('button')).filter(b=>b.textContent==='弃用此组合').length!==1) throw Error('current option exposed');
  click('弃用此组合');
  await until('inspect retirement scope',()=>textIncludes('确认弃用组合'));
  click('取消弃用');
  await until('cancellation keeps option',()=>!retired && textIncludes('弃用此组合'));
  click('弃用此组合');
  await until('confirm retired option',()=>textIncludes('确认弃用组合'));
  click('确认弃用组合');
  await until('retained snapshot',()=>retired && textIncludes('配置组合已弃用') && textIncludes('older/model · 已弃用') && textIncludes(oldConfig));
  click('查看历史凭据');
  await until('review all affected deployments',()=>textIncludes('关联 2 个部署、3 个可用组合') && textIncludes(oldRef));
  click('关闭凭据详情');
  await until('cancel without revoking',()=>!revoked && !textIncludes('确认永久撤销此引用'));
  click('查看历史凭据');
  await until('inspect again',()=>textIncludes('确认永久撤销此引用'));
  click('确认永久撤销此引用');
  await until('revoke previous model reference',()=>revoked && textIncludes('已撤销项目模型凭据 '+oldRef));
  click('查看历史凭据');
  await until('no repeat action',()=>textIncludes('此引用已永久撤销') && !textIncludes('确认永久撤销此引用'));
  click('关闭凭据详情');
  click('收起发布历史');
  Array.from(root.querySelectorAll('summary')).find(node => node.textContent === '托管实例')!.click();
  await until('member options', () => !!root.querySelector('option[value="' + member + '"]'));
  const memberSelect = root.querySelector('option[value="' + member + '"]')!.parentElement as HTMLSelectElement;
  memberSelect.value = member;
  memberSelect.dispatchEvent(new Event('change', { bubbles: true }));
  await until('member eligible', () => Array.from(root.querySelectorAll('button')).some(node => node.textContent === '准备当前版本的实例' && !node.disabled));
  click('准备当前版本的实例');
  await until('ambiguous operation recoverable', () => textIncludes('重试未确认的请求'));
  click('重试未确认的请求');
  await until('directly reads record outside current page', () => textIncludes(preparationId) && textIncludes('执行节点容量不足。'));
  click('重试准备');
  await until('fresh retry status', () => textIncludes('正在准备资源'));
  readyOnRead = true;
  await until('pending record reaches ready through polling', () => textIncludes('实例准备完成'));
  click('清理实例');
  await until('cleanup confirmation', () => textIncludes('确认清理实例'));
  click('确认清理实例');
  await until('active runs protected', () => textIncludes('此实例仍有任务'));
  click('清理实例');
  await until('cleanup confirmation after runs finish', () => textIncludes('确认清理实例'));
  click('确认清理实例');
  await until('managed cleanup finished', () => textIncludes('清理完成'));
  if (cleanupCalls !== 2 || starts !== 2) throw new Error('unexpected preparation side effects');
  const initial=head;
  const originalRollout=api.deploymentRollout;
  const next={...option,option_id:crypto.randomUUID(),model:'fixture-upgrade'};
  head={...head,draft:next,revision:4};
  delete head.model_check;
  let job:import('@harniqo/client/runtime').RolloutStatus['job']=null;
  let offline=false,rolloutWrites=0;
  const rolloutFixture:DesktopInterface['deploymentRollout']=async(_p,_d,cmd)=>{
    if (cmd) rolloutWrites++;
    else if (offline) return {ok:false,error:'business_unavailable'};
    if (cmd?.action==='start') {
      if (cmd.option_id!==next.option_id || cmd.expected_revision!==4) throw Error('wrong rollout draft');
      job={id:crypto.randomUUID(),state:'draining',source_revision_id:head.published!.deployment_revision_id,
        option_id:cmd.option_id,configuration_sha256:'a'.repeat(64),rollback_revision_id:null,target_revision_id:null,
        members:1,ready_members:0,requires_data_check:true,data_checked:false};
    } else if (cmd && job) {
      if (cmd.job_id!==job.id || cmd.expected_state!==job.state) throw Error('wrong rollout identity');
      if (cmd.action==='recover') {
        if (cmd.source_revision_id!==job.source_revision_id || cmd.target_revision_id!==job.target_revision_id)
          throw Error('incorrect rollback revisions');
        head={...head,draft:option,revision:6};
        delete job.dependency_blocked;
        job={...job,id:crypto.randomUUID(),recovery_of:cmd.job_id,state:'draining',option_id:option.option_id,
          source_revision_id:cmd.target_revision_id,rollback_revision_id:cmd.source_revision_id,target_revision_id:null};
      } else job={...job,state:cmd.action==='advance'?'awaiting_data':'cancelled'};
    }
    return {ok:true,rollout:{deployment_id:deploymentId,job}};
  };
  Object.assign(api,{deploymentRollout:rolloutFixture});
  click('刷新配置与绑定状态');
  await until('saved update',()=>textIncludes(next.model));
  click('暂停接单并开始切换');
  await until('draining for upgrade',()=>textIncludes('升级作业') && textIncludes('排空后检查数据'));
  click('排空后检查数据');
  await until('safety gate',()=>textIncludes('等待运维核对数据兼容性'));
  if (Array.from(root.querySelectorAll('button')).some(b=>b.textContent==='排空后发布并准备实例' && !b.disabled))
    throw Error('missing data check allowed publication');
  click('取消切换');
  await until('cancelled rollout',()=>textIncludes('作业已取消'));
  const stalled=crypto.randomUUID(), failedVersion=crypto.randomUUID();
  job={id:stalled,state:'preparing',source_revision_id:initial.published!.deployment_revision_id,
    option_id:next.option_id,configuration_sha256:'a'.repeat(64),rollback_revision_id:null,target_revision_id:failedVersion,
    members:2,ready_members:1,requires_data_check:false,data_checked:false};
  head={...head,draft:null,revision:5,published:{...initial.published!,option:next,deployment_revision_id:failedVersion}};
  click('刷新配置与绑定状态');
  await until('partial upgrade',()=>textIncludes('成员就绪 1 / 2') && textIncludes('回退到切换前版本'));
  if (enabled('核对并完成切换')) throw Error('partial switch allowed');
  const writesBeforeUpdate=rolloutWrites;
  click('回退到切换前版本');
  await until('pending recovery confirmation',()=>enabled('确认创建回退作业'));
  job={...job,ready_members:2};
  await until('both members ready without manual refresh',()=>textIncludes('成员就绪 2 / 2')
    && enabled('核对并完成切换') && !textIncludes('确认创建回退作业'));
  offline=true;
  await until('retain counts but block stale completion',()=>textIncludes('成员就绪 2 / 2')
    && textIncludes('上次读取的状态') && !enabled('核对并完成切换'));
  job={...job,members:0,ready_members:0,dependency_blocked:true};
  offline=false;
  await until('withdrawn dependency',()=>textIncludes('成员就绪 0 / 0')
    && textIncludes('请核对配置选项、固定的运行版本和 MCP 安装') && enabled('回退到切换前版本'));
  if (enabled('核对并完成切换') || textIncludes('上次读取的状态') || rolloutWrites!==writesBeforeUpdate)
    throw Error('unsafe completion or unexpected mutation during observation');
  click('回退到切换前版本');
  await until('confirm recovery',()=>textIncludes('确认创建回退作业'));
  click('继续等待实例');
  await until('still preparing',()=>!textIncludes('确认创建回退作业') && textIncludes(stalled));
  click('回退到切换前版本');
  await until('reopen recovery',()=>textIncludes('确认创建回退作业'));
  click('确认创建回退作业');
  await until('recovery draft',()=>textIncludes('正在恢复的作业') && textIncludes(stalled)
    && textIncludes('取消回退并继续准备原版本') && textIncludes('测试草稿模型连接'));
  Object.assign(api,{deploymentRollout:originalRollout});
  head=initial;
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
  const previousWrites=[...writes];
  const firstGrant=await emptyProject();
  await teamPanel();
  await limitsPanel();
  await retentionPanel();
  const uploadRecovery=await interruptedUpload();
  const allocation=await environmentUsage();
  const activity = await retainedActivity();
  const history = await longHistory();
  const identity = await executionIdentity();
  const timeline = await inspectTimeline();
  await jumpTimeline();
  const sessionRefresh = await replaceSession(false) && await replaceSession(true) && await replaceSession(false,true);
  await switchAdmissionTarget();
  await resumeAcrossDeployments();
  await quotePluginReply();
  const branch = await branchSession() && await branchSession(true) && await branchSession(true,true);
  const approvals = await approveOutputs();
  const questions = await answerInputs();
  await reconnectInteractions();
  const artifacts = await compareArtifacts();
  await recoverLostRerun();
  await taskReconnect();
  const tasks = await taskCenter();
  const comparisons=await configureComparison();
  const datasets=await configureDatasets();
  await projectSwitch();
  await pagedProjectSwitch();
  await versionGate();
  await switchEnvironment();
  await compareConditions();
  await compareExperimentReplies();
  await localLedger();
  return { loginComposer:true, sameSessionFollowUp:true, taskReconnect:true, interactionReconnect:true, switchEnvironment:true, projectSwitch:true, pagedProjectSwitch:true, versionGate:true, accessAudit:true, team:true, retired, datasets, comparisons, tasks, artifacts, questions, approvals, branch, sessionRefresh, timeline, identity, history, activity, allocation, uploadRecovery, writes:previousWrites, publishCalls, catalogRefreshes, preparationCalls: starts, cleanupCalls,firstGrant };
}
Object.defineProperty(window, 'configurationEditorRegression', { value: run });

async function compareConditions() {
  const ids=()=>[crypto.randomUUID(),crypto.randomUUID(),crypto.randomUUID()];
  const first=experimentFixture(organizationId,projectId,crypto.randomUUID(),crypto.randomUUID(),ids(),ids()).manifest.candidates[0]!.pin!;
  const endpoint=first.endpoint_ref.slice(0,-1)+(first.endpoint_ref.endsWith('0')?'1':'0');
  const network=first.network_sha256.slice(0,-1)+(first.network_sha256.endsWith('0')?'1':'0');
  const view=createRoot(root);
  view.render(<CandidateConditions pins={[first,{...first,name:'同模型备用部署',endpoint_ref:endpoint},first]}/>);
  await until('same model with two endpoint references',()=>textIncludes('同名模型使用了不同的端点引用')&&
    textIncludes('端点引用 2 组')&&textIncludes('网络策略 1 组'));
  if(!textIncludes('同模型备用部署')) throw Error('missing deployment name');
  if(textIncludes(first.endpoint_ref)||textIncludes(endpoint)||textIncludes(first.network_sha256)) throw Error('condition values leaked');
  const rows=root.querySelectorAll('table[aria-label="候选计划条件"] tbody tr');
  if(Array.from(rows,r=>r.children[2]?.textContent).join()!=='第 1 组,第 2 组,第 1 组') throw Error('endpoint groups lost');
  view.render(<CandidateConditions pins={[first,{...first,network_sha256:network}]}/>);
  await until('only network differs',()=>textIncludes('端点引用 1 组')&&textIncludes('网络策略 2 组')&&
    textIncludes('候选的运行条件不同')&&!textIncludes('同名模型使用了不同的端点引用'));
  view.render(<CandidateConditions pins={[first,first]}/>);
  await until('same plan after network change',()=>textIncludes('网络策略 1 组')&&!textIncludes('候选的运行条件不同'));
  view.unmount();
}

async function compareExperimentReplies() {
  const ids=()=>[crypto.randomUUID(),crypto.randomUUID(),crypto.randomUUID()];
  const {manifest:plan}=experimentFixture(organizationId,projectId,crypto.randomUUID(),crypto.randomUUID(),ids(),ids());
  const report=reportFixture(plan);
  plan.tasks[0]!.id=null;
  const files=[{filename:'题目.txt',size_bytes:3,sha256:'a'.repeat(64)},{filename:'notes.csv',size_bytes:4,sha256:'b'.repeat(64)}];
  plan.tasks[1]!.files=files.length;
  plan.candidates[1]!.pin!.harness='plugin-pi';
  const calls:number[]=[];
  const wrong=crypto.randomUUID();
  for(const ordinal of [2,4,11]) {
    const a=crypto.randomUUID();
    Object.assign(report.progress.items[ordinal-1]!,{run_id:crypto.randomUUID(),attempt_id:a,state:'succeeded',
      verification:{id:crypto.randomUUID(),state:ordinal===4?'failed':'pending'}});
    Object.assign(report.items[ordinal-1]!,{first_attempt_id:a,first:'task_failed',final:ordinal===4?'task_failed':'grading',
      archived:ordinal===4});
  }
  report.progress.items[3]!.judge={id:crypto.randomUUID(),state:'passed'};
  let release:(()=>void)|undefined;
  let failure:'stale'|'wrong'|'offline'|'denied'|'removed'|'unmatched'|'input'|'unavailable'|'restricted'|undefined;
  let revoked=false,opened=0;
  const reader:DesktopInterface['experiment']=async req=>{
    if(req.action!=='trialRun'||req.projectId!==projectId||req.id!==report.progress.experiment_id||
       req.reportAsOf!==report.usage.as_of||req.runId!==report.progress.items[req.ordinal-1]?.run_id)
      throw Error('wrong report read');
    calls.push(req.ordinal);
    if(req.ordinal===2) await new Promise<void>(done=>{release=done;});
    if(req.ordinal===4) {
      if(failure==='denied') return {ok:false,error:'access_denied'};
      if(failure==='stale') return {ok:false,error:'cursor_expired'};
      if(failure==='unmatched') return {ok:false,error:'judge_reply_mismatch'};
      if(failure==='input') return {ok:false,error:'trial_input_mismatch'};
      if(failure==='unavailable') return {ok:false,error:'trial_input_unavailable'};
      if(failure==='offline') throw Error('offline');
    }
    const candidate=report.items[req.ordinal-1]!.candidate;
    return {ok:true,inputCheck:req.ordinal===11?{files}:req.ordinal===4&&failure==='restricted'?'restricted':'matched',
      checkedGrades:req.ordinal===4?['verification','judge']:req.ordinal===1?['verification']:[],
      run:{id:req.runId,deploymentId:failure==='wrong'&&candidate===2?wrong:plan.candidates[candidate-1]!.deployment_id,
      state:'succeeded',reply:'回复正文-'+req.ordinal+'!',prompt:'原始指令-'+req.ordinal+'!',
      ...(failure==='removed'&&candidate===2?{historyRemoved:true as const}:{})}};
  };
  const saved=window.harniqo.experiment;
  Object.assign(api,{experiment:reader});
  const view=createRoot(root);
  const render=(version:number)=>view.render(<ReportReplies initial={report.items[0]!} plan={plan} report={report}
    projectId={projectId} version={version} denied={()=>{revoked=true;}} errorMessage={code=>code}
    openTrial={n=>{opened=n;}}/>);
  const change=(i:number,value:string)=>{
    const input=root.querySelectorAll('select')[i]!;
    input.value=value;input.dispatchEvent(new Event('change',{bubbles:true}));
  };
  try {
    render(1);
    await until('opt-in reply comparison',()=>enabled('对照同题回复'));
    if(calls.length) throw Error('read reply without a request');
    click('对照同题回复');
    await until('pair by task and repetition',()=>textIncludes('回复正文-1!')&&textIncludes('回复正文-4!'));
    const cards=Array.from(root.querySelectorAll('.reply-columns article'),card=>card.textContent!);
    if(calls.join()!=='1,4'||cards.length!==3||!cards[0]?.includes('已重试')||!cards[0].includes('主评分 · 通过 · 1 分')||
       !cards[1]?.includes('插件 · pi')||!cards[1].includes('主评分 · 未通过 · 0 分')||!cards[1].includes('附加评审 · 通过')||
       !cards[2]?.includes('不兼容')||!textIncludes('保密任务 1')) throw Error('lost pinned identity, grade, retry or non-running candidate');
    if(!cards[0].includes('指令与冻结任务一致')||!cards[1].includes('指令与冻结任务一致')||
       cards[2]?.includes('指令与冻结任务一致')) throw Error('misattributed input check');
    if(!cards[0].includes('回复与主评分原件一致')||cards[0].includes('附加评审原件')||
       !cards[1].includes('回复与主评分原件一致')||!cards[1].includes('回复与附加评审原件一致')||
       cards[2]?.includes('原件一致')) throw Error('grade attribution differs from the displayed reply');
    change(1,'2');
    await until('repetition changes without retaining replies',()=>!!release&&!textIncludes('回复正文-'));
    change(0,'2');
    await until('other task same repetition',()=>textIncludes('回复正文-11!')&&textIncludes('等待评分'));
    const check=root.querySelector<HTMLDetailsElement>('[data-ordinal="11"] .trial-input-check');
    if(textIncludes('指令与冻结任务一致')||!check||check.open||!check.querySelector('summary')?.textContent?.includes('一致 · 2 个文件'))
      throw Error('file input was not checked');
    check.querySelector('summary')!.click();
    const entries=check.querySelectorAll('li');
    if(!check.open||entries.length!==files.length||files.some((file,i)=>
        entries[i]?.querySelector('bdi')?.textContent!==file.filename||!entries[i]?.textContent?.includes(file.size_bytes+' 字节')||
        entries[i]?.querySelector('code')?.textContent!==file.sha256)) throw Error('wrong attachment order or metadata');
    release!();
    await new Promise(resolve=>setTimeout(resolve,30));
    if(textIncludes('回复正文-2!')||textIncludes('原始指令-2!')||textIncludes('原件一致')||calls.join()!=='1,4,2,11')
      throw Error('late reply replaced task');
    click('查看试验 11 的明细');
    await until('jump to exact trial and forget content',()=>opened===11&&!textIncludes('回复正文-'));
    failure='stale';click('对照同题回复');
    await until('ignore stale answer',()=>textIncludes('执行记录已变化')&&textIncludes('回复正文-1!')&&!textIncludes('回复正文-4!'));
    failure='wrong';render(2);
    await until('binding mismatch',()=>textIncludes('invalid_workbench_response')&&!textIncludes('回复正文-4!'));
    failure='removed';render(3);
    await until('removed history',()=>textIncludes('回复已清理')&&!textIncludes('回复正文-4!')&&!textIncludes('原始指令-4!'));
    failure='offline';render(4);
    await until('offline retry',()=>enabled('重新读取本组回复')&&textIncludes('回复正文-1!'));
    failure=undefined;click('重新读取本组回复');
    await until('retry reads correct answers',()=>textIncludes('回复正文-4!')&&textIncludes('回复正文-1!'));
    failure='unmatched';render(5);
    await until('mismatched judge archive hides only its own reply',()=>textIncludes('回复与附加评审原件不一致')&&
      !textIncludes('回复正文-4!')&&!textIncludes('原始指令-4!')&&textIncludes('回复正文-1!'));
    failure='input';render(6);
    await until('input mismatch hides only its own instruction and reply',()=>textIncludes('已隐藏指令和回复')&&
      !textIncludes('回复正文-4!')&&!textIncludes('原始指令-4!')&&textIncludes('回复正文-1!'));
    failure='unavailable';render(7);
    await until('unavailable file list hides only its own answer',()=>textIncludes('无法读取本次运行的附件清单')&&
      !textIncludes('回复正文-4!')&&!textIncludes('原始指令-4!')&&textIncludes('回复正文-1!')&&!textIncludes('notes.csv'));
    failure='restricted';render(8);
    await until('confidential input leaves the report visible',()=>textIncludes('本题含保密附件')&&
      !textIncludes('回复正文-4!')&&!textIncludes('原始指令-4!')&&textIncludes('回复正文-1!'));
    failure='denied';render(9);
    await until('no answer after losing access',()=>revoked&&!textIncludes('回复正文-')&&!textIncludes('原始指令-'));
  } finally {view.unmount();Object.assign(api,{experiment:saved});}
}

async function localLedger() {
  const ids=()=>[crypto.randomUUID(),crypto.randomUUID(),crypto.randomUUID()];
  const {manifest:m}=experimentFixture(organizationId,projectId,crypto.randomUUID(),crypto.randomUUID(),ids(),ids());
  Object.assign(m.tasks[0]!,{version_id:crypto.randomUUID(),version_sha256:'6'.repeat(64)});
  const {items,summary,usage,progress}=reportFixture(m);
  const bills=[0,30,60,90,120,150].flatMap(start=>{
    const page=usageFixture(m,start);
    return page.items.map(item=>({item,grades:page.grading.items.filter(g=>g.ordinal===item.ordinal)}));
  });
  const snapshot:LocalReport={purpose:'exploratory',asOf:usage.as_of,manifest:m.sha256,summary,
    tasks:20,repetitions:3,usage:usage.usage,candidates:[null,null,null],
    hasLedger:true,accounting:{totals:usage,bills,maxSpend:null},
    rows:items.map((item,i)=>({...item,verifier:'exact_text',judge:null,
      grade:progress.items[i]!.verification?.state??null,verification:progress.items[i]!.verification?.id??null}))};
  const examples=structuredClone(snapshot.rows);
  const proof=archiveFixture(m,progress.items[0]!);
  const file={sha256:'8'.repeat(64),verification:proof.verification,score:proof.score,stop:proof.stop.method,
    program_sha256:proof.program_sha256,rule_sha256:proof.rule_sha256,output_sha256:proof.output_sha256};
  snapshot.rows[0]!.evidence=file;
  examples[0]!.judgeEvidence={...file,model_sha256:'4'.repeat(64),score:1,
    verification:{id:crypto.randomUUID(),state:'passed',reason:'matched',checks:[true,true]}};
  snapshot.rows[0]!.trace={pruned:2,events:Array.from({length:21},(_,i)=>({
    seq:i+3,at:'2026-12-29T10:00:00.000Z',type:i===20?'tool.completed':'text.delta',
    origin:'retry',outcome:i===20?'succeeded':null,link:i===20?1:null,elapsed_ms:i===20?0:null,
    characters:i===20?null:6,state:null,
  }))};
  Object.assign(examples[0]!,{grade:'failed',archived:true,judge:'passed',final:'task_failed',delivery:'not_passed'});
  Object.assign(examples[1]!,{grade:'verifier_error',archived:true,final:'verifier_error'});
  Object.assign(examples[2]!,{grade:'passed',archived:false,final:'unknown'});
  Object.assign(api,{readLocalReport:async()=>({ok:true,snapshot:null})});
  const view=createRoot(root);
  view.render(<LocalReportReader/>);
  await until('local export reader',()=>enabled('打开本地实验报告'));
  click('打开本地实验报告');
  await until('confirmed file picker cancellation',()=>textIncludes('已取消选择')&&enabled('打开本地实验报告')
    &&!root.querySelector('dialog,[role=alert]'));
  Object.assign(api,{readLocalReport:async()=>({ok:false,error:'invalid_local_report'})});
  click('打开本地实验报告');
  await until('file mismatch replaces cancellation',()=>textIncludes('无法核对所选文件')&&!textIncludes('已取消选择')
    &&!root.querySelector('dialog'));
  click('打开对账文件夹');
  await until('partial audit folder is never displayed',()=>textIncludes('无法核对完整文件夹')&&!root.querySelector('dialog'));
  for(const [reason,label] of [['run_release','已有执行尝试'],['grade_release','评分结果或用量'],
    ['grade_stop','评分停机记录'],['judge_usage','模型评审的输入或输出用量']] as const) {
    Object.assign(api,{readLocalReport:async()=>({ok:false,error:'invalid_trial_billing',ordinal:180,reason})});
    click('打开本地实验报告');
    await until('last-page charge conflict: '+reason,()=>textIncludes('试验 180 · '+label)&&
      !!root.querySelector('[role=alert]')&&!root.querySelector('dialog'));
  }
  Object.assign(api,{readLocalReport:async(mode?:string)=>mode==='folder'?{ok:true,snapshot}:{ok:false,error:'invalid_local_report'}});
  click('打开对账文件夹');
  await until('report replaces error',()=>!!root.querySelector('dialog.local-report[open]')&&!root.querySelector('[role=alert]'));
  await until('audited usage',()=>textIncludes('执行及评分已结算合计 0.17 USD')&&textIncludes('等待 13 ms'));
  await until('redacted endpoints stay unknown',()=>textIncludes('端点未导出')&&textIncludes('无法核对端点')
    &&!textIncludes('端点引用 0 组'));
  await until('archived binary result',()=>textIncludes('文本精确匹配 · 通过 · 1 分'));
  click('查看评分证据');
  await until('bound independent score',()=>textIncludes('已配对主评分证据 1 份，附加评审证据 0 份')&&
    textIncludes('主评分证据 · 通过 · 1 分')&&textIncludes(file.sha256)&&textIncludes(proof.program_sha256));
  const selectedProof=root.querySelectorAll<HTMLInputElement>('dialog .actions input[type="checkbox"]')[1]!;
  selectedProof.click();
  await until('grade filter closes previously opened file',()=>textIncludes('共 1 项')&&!textIncludes(file.sha256));
  selectedProof.click();
  await until('all trials after filter',()=>textIncludes('共 180 项'));
  click('明细');
  click('21 条事件');
  await until('pruning and trace origin',()=>textIncludes('前 2 条事件已裁剪')&&textIncludes('6 字符')
    &&!!root.querySelector('[aria-label="试验 1 的脱敏轨迹"] tbody'));
  click('下一组事件');
  await until('tool time and outcome',()=>textIncludes('工具结束 #1')&&textIncludes('成功 · 0 ms')&&!textIncludes('6 字符'));
  await until('both attempts and grade',()=>textIncludes('2 次尝试')&&textIncludes('更正前 0.75 USD')&&textIncludes('客观评分 · 已结算 0.03 USD'));
  const filter=root.querySelector<HTMLSelectElement>('dialog select')!;
  filter.value='2';
  filter.dispatchEvent(new Event('change',{bubbles:true}));
  await until('billing and trace selection cleared',()=>!textIncludes('更正前 0.75 USD')&&textIncludes('共 60 项')&&!textIncludes('工具结束 #1'));
  const traceFilter=root.querySelector<HTMLInputElement>('dialog .actions input[type="checkbox"]')!;
  traceFilter.click();
  await until('missing traces are not inferred',()=>textIncludes('未选择此候选的轨迹文件')&&!textIncludes('第 1–0 项'));
  traceFilter.click();
  await until('restore all trials',()=>textIncludes('共 60 项'));
  click('明细');
  await until('filtered trial uses absolute ordinal',()=>!!root.querySelector('[aria-label="试验 4 的执行与评分账单"]')&&textIncludes('未生成运行'));
  click('下一页');
  await until('no stale charge on page change',()=>textIncludes('第 21–40 项')&&!textIncludes('未生成运行'));
  click('关闭报告');
  await until('closed audited file',()=>!root.querySelector('dialog'));
  Object.assign(api,{readLocalReport:async()=>({ok:true,snapshot:{...snapshot,rows:examples,hasLedger:false,accounting:null}})});
  click('打开本地实验报告');
  await until('primary failure stays separate from errors and provisional results',()=>
    textIncludes('文本精确匹配 · 未通过 · 0 分')&&textIncludes('附加模型评审 · 通过')&&textIncludes('评分冲突，保留主评分')&&
    textIncludes('评分异常 · 不计分')&&textIncludes('通过 · 未归档，不计分'));
  click('查看评分证据');
  await until('supplement never substitutes for a missing primary file',()=>textIncludes('未选择主评分证据。')
    &&textIncludes('附加评审证据 · 通过 · 1 分')&&textIncludes('评审模型 SHA-256')&&textIncludes('评分冲突，保留主评分')
    &&!!root.querySelector('[aria-label="模型评审结果"]'));
  await until('plain file has no stale or inferred charges',()=>textIncludes('未附逐项账单')&&
    !textIncludes('执行及评分已结算合计')&&!root.querySelector('[aria-label="试验 1 的费用明细"]'));
  click('关闭报告');
  await until('closed plain file',()=>!root.querySelector('dialog'));
  const rerun=structuredClone(snapshot);
  rerun.sourceManifest=snapshot.manifest;
  rerun.manifest='9'.repeat(64);
  delete rerun.rows[0]!.trace;
  delete rerun.rows[0]!.evidence;
  rerun.rows[0]!.execution_ms=123;
  rerun.rows[179]!.judge='failed';
  Object.assign(api,{readLocalReport:async()=>({ok:true,snapshot:rerun})});
  click('打开本地实验报告');
  await until('single rerun identifies its source without inferring a comparison',()=>
    textIncludes('直接来源清单')&&textIncludes(snapshot.manifest)&&!enabled('查看来源报告'));
  click('关闭报告');
  await until('closed unpaired file',()=>!root.querySelector('dialog'));
  rerun.source=snapshot;
  click('打开本地实验报告');
  await until('only outcomes affect the difference count',()=>textIncludes('1 / 180 项试验的判定有变化')&&
    textIncludes('当前查看重跑报告')&&!textIncludes('21 条事件'));
  const dialog=root.querySelector<HTMLDialogElement>('dialog.local-report')!;
  const heading=dialog.querySelector('table[aria-label="本地试验明细"] thead th')!;
  const range=document.createRange();
  range.selectNodeContents(heading);
  if(range.getClientRects().length!==1||dialog.scrollWidth>dialog.clientWidth+1)
    throw Error('paired trial headings wrap or push report controls outside the dialog');
  root.querySelector<HTMLInputElement>('dialog .actions input[type=checkbox]')!.click();
  await until('last changed trial keeps its ordinal',()=>textIncludes('共 1 项')&&
    textIncludes('附加评审 · 无 → 未通过')&&!!root.querySelector('[aria-label="试验 180 的费用明细"]'));
  click('明细');
  await until('last changed bill',()=>!!root.querySelector('[aria-label="试验 180 的执行与评分账单"]'));
  click('查看来源报告');
  await until('fixed comparison direction, no stale bill',()=>textIncludes('当前查看来源报告')&&
    textIncludes('附加评审 · 无 → 未通过')&&!root.querySelector('[aria-label="试验 180 的执行与评分账单"]'));
  root.querySelector<HTMLInputElement>('dialog .actions input[type=checkbox]')!.click();
  await until('source traces and grades',()=>enabled('21 条事件')&&enabled('查看评分证据'));
  click('21 条事件');
  click('查看评分证据');
  await until('source details visible',()=>textIncludes('前 2 条事件已裁剪')&&textIncludes(file.sha256));
  click('查看重跑报告');
  await until('source details cleared',()=>textIncludes('当前查看重跑报告')&&
    !textIncludes('前 2 条事件已裁剪')&&!textIncludes(file.sha256)&&textIncludes('共 180 项'));
  click('下一页');
  await until('second rerun page',()=>textIncludes('第 21–40 项'));
  click('查看来源报告');
  await until('same source page',()=>textIncludes('当前查看来源报告')&&textIncludes('第 21–40 项'));
  view.unmount();
}

async function emptyProject() {
  authorized=true;
  approved=true;
  readyOnRead=false;
  head={deployment_id:deploymentId,revision:0,draft:null,published:null,binding_status:'unpublished'};
  let createKey='',firstGrants=0;
  const externalId=crypto.randomUUID(),releaseId=crypto.randomUUID(),pin=crypto.randomUUID();
  let external=true,unreleased=1;
  const stagedId=crypto.randomUUID();
  let ready=false,confirmed=false,opened='',connectionKey='';
  const installation=crypto.randomUUID();
  let versionRevoked=false,revokeKey='';
  const extra:Partial<DesktopInterface>={
    listManagementProjects:async()=>({ok:true,projects:[projectId],nextCursor:null}),
    readAudit:async query=>{
      if (query.project_id!==projectId) throw Error('audit project mismatch');
      return {ok:true,page:{project_id:projectId,organization_id:organizationId,principal_id:member,next:null,
        items:[{id:installation,source:'member',actor_id:member,kind:'admission',target_id:externalId,
          recorded_at:'2026-12-19T11:00:00Z',before:{mode:'accepting'},after:{mode:'draining'}}]}};
    },
    mcpSecret:async (project,target,change)=>{
      if (project!==projectId || target.installation_id!==installation || target.secret_ref!==option.secret_ref ||
        target.secret_version!==7) throw Error('MCP target');
      if (change) {
        if (change.revision!=='f'.repeat(64) || !change.key) throw Error('MCP review');
        if (!revokeKey) { revokeKey=change.key; return {ok:false,error:'business_unavailable'}; }
        if (revokeKey!==change.key) throw Error('replaced uncertain key');
        versionRevoked=true;
      }
      return {ok:true,secret:{secret_ref:option.secret_ref,secret_version:7,revoked:versionRevoked,
        installations:versionRevoked?0:2,grants:versionRevoked?0:3,options:0,templates:0,deployments:0,revision:'f'.repeat(64)}};
    },
    listMcpInstallations:async()=>({ok:true,nextCursor:null,installations:[{
      installation_id:installation,name:'fixture-mcp',oauth_scopes:['reports.read'],version:'1.0.0',protocol:'2025-11-25',
      endpoint_ref:option.endpoint_ref,secret_ref:option.secret_ref,secret_version:7,route_sha256:'b'.repeat(64),
      manifest_sha256:'a'.repeat(64),tools:[{name:'lookup',sha256:'a'.repeat(64)}],skills:option.skills!,
      verified_at:'2026-12-18T00:00:00Z',revoked_at:'2026-12-19T00:00:00Z',
    }]}),
    listProjectDeployments:async()=>({ok:true,deployments:external
      ? [{id:externalId,name:'外部 OpenCode',mode:'draining',revision:1},
        {id:stagedId,name:'研究助手',mode:'draining',revision:2,connectionPending:true}] : [],nextCursor:null}),
    readDeploymentAdmission:async id=>({ok:true,admission:id===stagedId
      ? {id,mode:confirmed?'accepting':'draining',revision:confirmed?3:2,canManage:true,...(!confirmed && {connectionPending:true})}
      : {id,mode:id===externalId?'draining':'accepting',revision:1,canManage:true}}),
    setDeploymentAdmission:async(id,mode,revision,key,project,release)=>{
      if (project!==projectId || id!==stagedId || mode!=='accepting' || revision!==2 || release!==releaseId || !ready)
        throw Error('unreviewed connection');
      if (!connectionKey) {connectionKey=key;return {ok:false,error:'business_unavailable'};}
      if(key!==connectionKey) throw Error('replaced connection key');
      confirmed=true;
      return {ok:true,admission:{id,mode,revision:3,canManage:true}};
    },
    readDeploymentLifecycle:async(_project,id)=>({ok:true,lifecycle:id===stagedId?{
      deployment_id:id,kind:'external',mode:confirmed?'accepting':'draining',revision:confirmed?3:2,
      deployment_revision_id:pin,external_release_id:releaseId,active_runs:0,unreleased_attempts:0,
      enabled_targets:1,ready_targets:ready?1:0,checked_at:'2026-12-21T08:10:00Z',
      connection:{harness:'plugin-langgraph',harness_version:'1.3.6',adapter_version:'1',license:'MIT',
        stage:'preview',image_digest:'sha256:'+'b'.repeat(64),missing:[],pending:!confirmed,
        status:ready?'ready':'offline',assigned_to_me:true},
    }:{
      deployment_id:id,kind:id===externalId?'external':'managed',mode:id===externalId?'draining':'accepting',revision:1,
      deployment_revision_id:id===externalId?pin:head.published?.deployment_revision_id??null,
      external_release_id:id===externalId?releaseId:null,active_runs:0,unreleased_attempts:unreleased,
      enabled_targets:1,ready_targets:1,checked_at:'2026-12-21T08:10:00Z',
    }}),
    createProjectDeployment:async(project,name,key)=>{
      if (project!==projectId || name!=='研发助手') throw Error('wrong creation scope');
      if (!createKey) {createKey=key;return {ok:false,error:'business_unavailable'};}
      if (createKey!==key) throw Error('creation key changed');
      return {ok:true,deployment:{id:deploymentId,name}};
    },
    publishDeploymentRevision:async()=>{
      head={...head,revision:2,binding_status:'awaiting_binding',published:{option,
        deployment_revision_id:crypto.randomUUID(),configuration_revision_id:crypto.randomUUID(),configuration_sha256:'b'.repeat(64)}};
      return {ok:true,configuration:head};
    },
    listPreparationMembers:async(_p,_d,_c,first)=>({ok:true,members:first?[member]:[],nextCursor:null}),
    startDeploymentPreparation:async(p,d,m,r,_key,first)=>{
      if (!first || p!==projectId || d!==deploymentId || m!==member || r!==head.published?.deployment_revision_id)
        throw Error('wrong first grant');
      firstGrants++;
      preparation={principal_id:m,preparation_id:preparationId,deployment_revision_id:r,runtime_instance_id:runtimeId,
        revision:1,state:'queued',diagnostic_code:null};
      return {ok:true,preparation};
    },
  };
  Object.assign(api,extra);
  tree.render(<ProjectDeploymentManagement onPublished={()=>{}} onChange={()=>{}} onOpen={id=>{opened=id;}} />);
  await until('management entry',()=>textIncludes('项目部署管理'));
  root.querySelector<HTMLElement>('summary')!.click();
  async function choose(value:string) {
    const query='option[value="'+value+'"]';
    await until('choice '+value,()=>!!root.querySelector(query));
    const select=root.querySelector(query)!.parentElement as HTMLSelectElement;
    select.value=value;
    select.dispatchEvent(new Event('change',{bubbles:true}));
  }
  await choose(projectId);
  await until('external deployment',()=>textIncludes('外部 OpenCode'));
  root.querySelector<HTMLElement>('.audit-trail summary')!.click();
  await until('project deployment changes',()=>textIncludes('接单 → 排空中')&&textIncludes(installation)&&textIncludes(member));
  root.querySelector<HTMLElement>('.audit-trail summary')!.click();
  root.querySelector<HTMLButtonElement>('.project-deployment-list button')!.click();
  await until('external draining',()=>textIncludes('排空中') && textIncludes(releaseId) && textIncludes('恢复接单'));
  if (textIncludes('部署运行配置') || textIncludes('已排空')) throw Error('external deployment offered managed controls or premature drain');
  unreleased=0;
  click('刷新运行状态');
  await until('execution released',()=>textIncludes('已排空') && textIncludes('外部服务连接'));
  root.querySelectorAll<HTMLButtonElement>('.project-deployment-list button')[1]!.click();
  await until('offline external connection',()=>textIncludes('待接入') && textIncludes('插件 · langgraph') && textIncludes('1.3.6'));
  if(enabled('恢复接单') || enabled('确认接入') || connectionKey || opened) throw Error('offline connection can be activated');
  ready=true;
  click('刷新运行状态');
  await until('ready target',()=>enabled('确认接入'));
  click('确认接入');
  await until('confirm again after uncertain receipt',()=>enabled('重新确认接入'));
  if(confirmed || opened || enabled('恢复接单')) throw Error('unknown activation result');
  click('重新确认接入');
  await until('confirmed live target',()=>confirmed && enabled('前往指令'));
  if (opened || textIncludes('待接入')) throw Error('premature navigation or stale offer');
  click('前往指令');
  await until('exact external target',()=>opened===stagedId);
  external=false;
  tree.render(<ProjectDeploymentManagement key="empty" onPublished={()=>{}} onChange={()=>{}} />);
  await until('empty management entry',()=>!textIncludes('外部 OpenCode') && textIncludes('项目部署管理'));
  root.querySelector<HTMLElement>('summary')!.click();
  await choose(projectId);
  await until('MCP directory',()=>textIncludes('MCP 服务与工具'));
  const directory = [...root.querySelectorAll('summary')].find(s=>s.textContent==='MCP 服务与工具')!;
  directory.click();
  await until('revoked MCP',()=>textIncludes('已撤销') && textIncludes('lookup') && textIncludes('单独授权 OAuth · reports.read'));
  const details=directory.parentElement!.querySelector<HTMLDetailsElement>('article details')!;
  details.querySelector('summary')!.click();
  await until('MCP dependencies',()=>details.open && details.innerText.includes('outline@1.2.0') && details.innerText.includes('版本 7'));
  click('查看凭据版本 7 的影响范围');
  await until('shared credential preview',()=>directory.parentElement!.innerText.includes('涉及 2 个安装和 3 项成员授权'));
  click('关闭影响范围');
  await until('no MCP side effect',()=>!revokeKey && !textIncludes('确认永久撤销 MCP'));
  click('查看凭据版本 7 的影响范围');
  await until('review MCP version',()=>textIncludes('确认永久撤销 MCP 凭据版本 7'));
  click('确认永久撤销 MCP 凭据版本 7');
  await until('uncertain MCP write',()=>textIncludes('重试撤销版本 7'));
  click('重试撤销版本 7 · '+option.secret_ref);
  await until('retry without replacing key',()=>versionRevoked && textIncludes('已撤销 MCP 凭据') && textIncludes('查看凭据版本 7 的影响范围'));
  click('查看凭据版本 7 的影响范围');
  await until('withdrawn MCP version',()=>textIncludes('此凭据版本已永久撤销') && !textIncludes('确认永久撤销 MCP'));
  directory.click();
  await until('create form',()=>!!root.querySelector('.create-deployment input'));
  const input=root.querySelector<HTMLInputElement>('.create-deployment input')!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,'研发助手');
  input.dispatchEvent(new Event('input',{bubbles:true}));
  await until('name accepted',()=>!root.querySelector<HTMLButtonElement>('.create-deployment button')!.disabled);
  click('创建部署');
  await until('creation replay',()=>textIncludes('重试创建'));
  click('重试创建');
  await choose(option.option_id);
  await until('option selected',()=>textIncludes(option.execution_target_id));
  click('保存草稿');
  await until('new draft saved',()=>textIncludes('草稿保存已确认。'));
  await verifyModel();
  click('发布已保存草稿');
  await choose(member);
  await until('first grant enabled',()=>Array.from(root.querySelectorAll('button')).some(b=>b.textContent==='授权并准备实例' && !b.disabled));
  click('授权并准备实例');
  await until('new preparation visible',()=>textIncludes('等待准备') && textIncludes(preparationId));
  if (firstGrants!==1) throw Error('expected exactly one grant');
  tree.unmount();
  return true;
}

async function retentionPanel() {
  const org=crypto.randomUUID();
  const days={inputs:null,history:90,traces:null,artifacts:null,reports:null,audit:null};
  const policy={hold:false,days,revision:1};
  const count={total:3,protected:2,due:1};
  let pendingKey='',attempts=0,admin=true;
  const retentionSettings:DesktopInterface['retentionSettings']=async(id,command)=>{
    if(id!==projectId) throw Error('wrong project');
    const data={ok:true as const,organization_id:org,project_id:id,organization:policy,project:policy,
      effective:{hold:false,days},can_manage_project:admin,can_manage_organization:false,committed_revision:null,preview:null};
    if(!command) return data;
    const {key,body}=command;
    if(body.days.history!==7||body.reason!=='减少重复数据'||body.scope!=='project') throw Error('wrong proposal');
    if(!body.confirmation) {
      pendingKey=key;
      return {...data,preview:{scope:body.scope,effective:data.effective,confirmation:'b'.repeat(64),impact:{
        projects:1,active_runs:1,uncertain_runs:1,unsettled_runs:2,
        categories:{inputs:count,history:count,traces:count,artifacts:count,reports:count,audit:count}}}};
    }
    if(key!==pendingKey||body.confirmation!=='b'.repeat(64)) throw Error('unmatched preview');
    if(++attempts===1) throw Error('lost response');
    return {...data,project:{...policy,days:body.days,revision:2},committed_revision:2};
  };
  Object.assign(api,{retentionSettings});
  const view=createRoot(root);
  view.render(<RetentionPanel projectId={projectId}/>);
  await until('retention entry',()=>textIncludes('数据保留设置'));
  click('数据保留设置');
  await until('project retention editor',()=>textIncludes('调整项目策略')&&!textIncludes('调整组织策略'));
  click('调整项目策略');
  await until('retention fields',()=>textIncludes('预览影响'));
  root.querySelector<HTMLInputElement>('[name=history]')!.value='7';
  root.querySelector<HTMLInputElement>('[name=reason]')!.value='减少重复数据';
  click('预览影响');
  await until('protected counts',()=>textIncludes('状态待确认 1')&&textIncludes('预计到期')&&textIncludes('90 天'));
  if(attempts||!root.querySelector('fieldset:disabled')) throw Error('unconfirmed retention edit');
  click('确认保存项目策略');
  await until('ambiguous write',()=>textIncludes('重试同一次保存'));
  click('重试同一次保存');
  await until('committed',()=>textIncludes('已保存项目策略')&&textIncludes('7 天')&&textIncludes('90 天')&&!textIncludes('预计到期'));
  admin=false;
  click('刷新保留策略');
  await until('viewer cannot edit',()=>textIncludes('运行历史')&&!textIncludes('调整项目策略'));
  view.unmount();
}

async function limitsPanel() {
  const actor=crypto.randomUUID(), org=crypto.randomUUID(), at='2026-12-22T00:00:00.000Z';
  let admin=true, saved=false;
  let ledger:'settled'|'waiting'|'zero'='settled';
  const usageLimits:DesktopInterface['usageLimits']=async(id,change)=>{
    if(id!==deploymentId) throw Error('wrong deployment');
    if(change) {
      if(change.body.scope!=='project'||change.body.reason!=='测试调整'||change.body.storage_limit!=='2000'||
         change.body.revision!==0||change.body.money!==null||saved) throw Error('wrong edit');
      saved=true;
    }
    const row={run_limit:50,concurrent_limit:2,admitted_runs:5,active_reservations:1,storage_used:'1000',
      storage_limit:saved?'2000':'1000',money:null,revision:saved?1:0};
    const money={currency:'CNY',amount_limit:'20',held:'3',settled:'2.75',available:'14.25',revision_id:actor,
      per_run_hold:'2',per_verification_hold:'1',awaiting_bills:1,unpriced_runs:'0',unpriced_grades:'0',
      reserved:'2',pending_hold:'1',billed:'2.75',settled_count:'3',corrected_count:'1',model:'1',environment:'0.5',
      storage:'0.25',grading:'1',retry_included:'0.05',held_delta:'0',settled_delta:'0',count_delta:'0',alerts:['pending_bills']};
    if(ledger!=='settled') Object.assign(money,{held:'1',reserved:'0',settled:'0',available:'19',model:'0',
      environment:'0',grading:'0',storage:null,retry_included:'0',billed:'0',corrected_count:'0',
      settled_count:ledger==='waiting'?'0':'1',awaiting_bills:2,count_delta:'1',alerts:['pending_bills','account_mismatch']});
    return {ok:true,organization_id:org,project_id:projectId,observed_at:at,organization_funds_exhausted:false,
      organization_storage_exhausted:false,project:{...row,money},organization:admin?{...row,storage_limit:null,currencies:[]}:null,
      history:admin&&saved?[{scope:'project',revision:1,changed_at:at,reason:'测试调整',actor_id:actor}]:[]};
  };
  Object.assign(api,{usageLimits,readProjectRunBudget:async()=>({ok:true,observedAt:at,runLimit:50,admittedRuns:5,
    concurrentLimit:2,activeReservations:1,organizationConcurrencyExhausted:false,organizationRunExhausted:false})});
  const view=createRoot(root);
  view.render(<ProjectBudget deploymentId={deploymentId} activeRun={false} rejected={false}/>);
  await until('budget visible',()=>textIncludes('项目剩余次数'));
  click('用量与配额');
  await until('storage alert',()=>textIncludes('项目文件存储已满')&&textIncludes('调整项目配额'));
  if(!textIncludes('其中重试 0.05')||!textIncludes('存储0.25')||!textIncludes('合计2.75')) throw Error('missing statement breakdown');
  click('调整项目配额');
  await until('quota editor',()=>textIncludes('保存项目配额'));
  root.querySelector<HTMLInputElement>('.limits-form [name=storage]')!.value='2000';
  root.querySelector<HTMLInputElement>('.limits-form [name=reason]')!.value='测试调整';
  click('保存项目配额');
  await until('saved and audited',()=>saved&&textIncludes(actor)&&textIncludes('已保存项目配额')&&!textIncludes('项目文件存储已满'));
  admin=false;
  click('刷新用量');
  await until('admin history hidden',()=>textIncludes('文件存储')&&!textIncludes('调整项目配额')&&!textIncludes(actor));
  ledger='waiting';
  click('刷新用量');
  await until('pending ledger count differs from account',()=>textIncludes('待结算 1（1 笔）')&&
    textIncludes('账户待结 2 笔')&&textIncludes('尚未收到账单')&&!textIncludes('合计0'));
  ledger='zero';
  click('刷新用量');
  await until('settled zero is not missing',()=>textIncludes('已导入账单 · 1 笔')&&textIncludes('合计0')&&
    !textIncludes('尚未收到账单')&&textIncludes('待结费用未计入合计'));
  view.unmount();
}

async function interruptedUpload() {
  const handle = crypto.randomUUID();
  const files = [{handle,name:'sample.txt',sizeBytes:12}];
  const other={handle:crypto.randomUUID(),name:'second.txt',sizeBytes:24};
  let picks=0,removals=0;
  let finishSelection!:()=>void;
  const keys:string[]=[];
  let budgetReads=0;
  const extra:Partial<DesktopInterface>={
    readProjectRunBudget: async id => {
      if (id!==deploymentId) throw Error('wrong budget scope');
      budgetReads++;
      if (budgetReads===3) return denied;
      return {ok:true,observedAt:'2026-12-12T01:01:01.000Z',admittedRuns:2,runLimit:10,concurrentLimit:1,
        spend:{currency:'CNY',amountLimit:'20',perRunHold:'5',held:'5',settled:'12',remaining:'3',awaitingBills:1,exhausted:true},
        activeReservations:budgetReads===1?1:0,organizationRunExhausted:false,organizationConcurrencyExhausted:budgetReads===1};
    },
    listManagementProjects:async()=>({ok:true,projects:[],nextCursor:null}),
    listHarnessDeployments:async()=>({ok:true,deployments:[{organizationId,id:deploymentId,name:'Hermes',harness:'hermes',sessionId,projectId,canUpload:true}]}),
    listHarnessRuns:async()=>({ok:true,runs:[],nextCursor:null}),
    readDeploymentAdmission:async()=>denied,
    clearHarnessFiles:async()=>({ok:true,files:[]}),
    selectHarnessFiles:async()=>{
      await new Promise<void>(resolve=>{finishSelection=resolve;});
      if (++picks===2) return {ok:false,error:'duplicate_file_name',duplicateName:'SAMPLE.txt'};
      return {ok:true,files:picks===1?[other,...files]:files};
    },
    removeHarnessFile:async key=>{
      await new Promise(resolve=>requestAnimationFrame(resolve));
      if (++removals===1) return denied;
      return {ok:true,files:key===other.handle?files:[]};
    },
    startHarnessRun:async(id,text,key,handles,expected,_transfer,required)=>{
      if (!required?.includes('files') || !required.includes('new_session')) throw Error('file requirements lost');
      if (expected!==sessionId) throw Error('session not bound');
      if (id!==deploymentId || text!=='分析附件' || handles?.[0]!==handle) throw Error('draft changed');
      keys.push(key);
      return {ok:false,error:keys.length===1 ? 'upload_quota_exceeded' :
        keys.length===2 ? 'organization_rate_limited' : 'business_unavailable'};
    },
    readHarnessUpload:async key=>{
      if (key!==keys.at(-1)) throw Error('wrong upload');
      const posted=keys.length>=3;
      return {ok:true,progress:{stage:posted?'submit':'transfer',verified:posted?1:0,total:1,canEdit:!posted}};
    },
    editHarnessUpload:async key=>key===keys[0]?{ok:true,files}:denied,
  };
  Object.assign(api,extra);
  const workbench = createRoot(root);
  workbench.render(<Workbench />);
  await until('target supports attachments',()=>enabled('添加文件'));
  await until('project budget before submission',()=>textIncludes('项目剩余次数8 / 10') && textIncludes('组织并发已满')
    && textIncludes('项目并发已满') && textIncludes('可用金额3 CNY') && textIncludes('待结算 1 次') && enabled('刷新额度'));
  click('刷新额度');
  await until('released capacity',()=>textIncludes('可用并发位1 / 1') && !textIncludes('组织并发已满'));
  click('刷新额度');
  await until('budget revoked',()=>textIncludes('当前账号无权查看项目额度') && !textIncludes('项目剩余次数'));
  if (keys.at(0)!==undefined) throw Error('reading a budget submitted a command');
  const add=Array.from(root.querySelectorAll('button')).find(b=>b.textContent==='添加文件')!;
  const remove=()=>Array.from(root.querySelectorAll<HTMLButtonElement>('.workbench-files li button'));
  const input = root.querySelector<HTMLTextAreaElement>('#harness-input')!;
  add.focus();
  add.click();
  await until('file selection pending',()=>add.disabled);
  finishSelection();
  await until('selected files',()=>remove().length===2);
  if(document.activeElement!==add) throw Error('picker did not return focus');
  if(!remove()[0]?.ariaLabel?.includes('second.txt') || !remove()[1]?.ariaLabel?.includes('sample.txt'))
    throw Error('remove action did not identify its attachment');
  add.click();
  await until('duplicate picker pending',()=>add.disabled);
  finishSelection();
  await until('duplicate identified before upload',()=>textIncludes('附件重名「SAMPLE.txt」') && !add.disabled);
  if (document.activeElement!==add || remove().length!==2 || !textIncludes('sample.txt') || !textIncludes('second.txt') || keys.length)
    throw Error('duplicate selection changed the existing attachments or dispatched a command');
  remove()[0]!.focus();
  remove()[0]!.click();
  // The earlier duplicate-name alert can still be visible while removal is pending.
  await until('failed removal',()=>removals===1 && remove()[0]?.disabled===false &&
    !!root.querySelector('.workbench-files [role=alert]')?.textContent?.includes('当前账号无权执行此操作'));
  if(document.activeElement!==remove()[0] || remove().length!==2) throw Error('failed removal lost retry focus');
  remove()[0]!.click();
  await until('removed first file',()=>remove().length===1 && textIncludes('sample.txt'));
  if(textIncludes('附件重名') || document.activeElement!==remove()[0]) throw Error('removal did not clear the conflict or focus next attachment');
  remove()[0]!.click();
  await until('removed last file',()=>remove().length===0);
  if(document.activeElement!==add) throw Error('last removal lost add action');
  add.click();
  await until('file dialog pending',()=>add.disabled);
  input.focus();
  finishSelection();
  await until('selected file',()=>textIncludes('sample.txt'));
  if(document.activeElement!==input) throw Error('picker stole focus from command');
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,'分析附件');
  input.dispatchEvent(new Event('input',{bubbles:true}));
  await until('input ready',()=>enabled('下发指令'));
  click('查看运行时目录');
  await until('version and proof',()=>textIncludes('查看配置 Schema') && textIncludes('fixture-suite') && textIncludes('fixture-a1'));
  const row=(name:string)=>Array.from(root.querySelectorAll('.runtime-checks tbody tr'))
    .find(item=>item.querySelector('th')?.textContent===name)?.textContent??'';
  if (!textIncludes('catalog-v2 · 目录稳定版') || !textIncludes('fixture-h1 · 目录预览版')
    || !textIncludes('模型与配置的正式支持范围') || !row('工具审批').includes('本次可选')
    || !row('文件输入').includes('本次必需') || row('用量归属').includes('本次可选')
    || root.querySelector('.runtime-release')?.textContent?.includes('已验证')) throw Error('catalog is not model qualification');
  const mcp=Array.from(root.querySelectorAll('.runtime-checks label')).find(node=>node.textContent==='MCP 工具')?.querySelector('input');
  if (!mcp?.checked || !mcp.disabled || !textIncludes('按部署授权，可由助手调用')) throw Error('MCP authorization missing');
  pendingConsent=true;
  click('刷新能力');
  await until('personal MCP blocked',()=>textIncludes('需个人授权 OAuth · reports.read') && !enabled('下发指令'));
  if(!row('MCP 工具').includes('待个人授权')) throw Error('grant missing in release details');
  click('授权此工具');
  await until('personal grant',()=>enabled('下发指令') && textIncludes('已个人授权') && input.value==='分析附件' && textIncludes('sample.txt'));
  if(keys.length) throw Error('grant sent a command');
  mcpDisabled=true;
  click('刷新能力');
  await until('disabled tools still allow withdrawal',()=>textIncludes('MCP 工具（部署已禁用）') && enabled('撤销个人授权') && !enabled('下发指令'));
  if (textIncludes('授权已保存，请核对指令后下发')) throw Error('obsolete consent confirmation');
  click('撤销个人授权');
  await until('withdrawn installation',()=>textIncludes('个人授权已撤销') && textIncludes('MCP 工具（部署已禁用）'));
  if (enabled('授权此工具') || textIncludes('请先完成上方工具授权') || textIncludes('需个人授权') ||
    !textIncludes('请切换到已启用这些能力的部署') || enabled('下发指令') || keys.length) throw Error('disabled MCP solicits consent');
  mcpDisabled=false;
  canRequestConsent=false;
  click('刷新能力');
  await until('read only MCP',()=>!textIncludes('MCP 工具（部署已禁用）') && textIncludes('核对 MCP 安装和提交权限')
    && textIncludes('（当前不可用）') && !enabled('授权此工具') && !enabled('下发指令'));
  canRequestConsent=true;
  click('刷新能力');
  await until('personal grant revoked',()=>!enabled('下发指令') && enabled('授权此工具'));
  click('授权此工具');
  await until('MCP refreshed',()=>enabled('下发指令') && input.value==='分析附件' && textIncludes('sample.txt'));
  const note=Array.from(root.querySelectorAll('.runtime-checks label')).find(node=>node.textContent==='工作区记忆')?.querySelector('input');
  if (!note?.checked || !note.disabled || !textIncludes('当前工作区保留笔记')) throw Error('memory policy missing');
  const blocked=Array.from(root.querySelectorAll('.runtime-checks label')).find(node=>node.textContent==='澄清提问（部署已禁用）');
  if (!blocked?.querySelector('input')?.disabled) throw Error('disabled tool advertised for submission');
  const requirement=(name:string)=>Array.from(root.querySelectorAll('.runtime-checks label'))
    .find(node=>node.textContent?.startsWith(name))!.querySelector('input')!;
  requirement('工具审批').click();
  await until('require supported approval',()=>requirement('工具审批').checked && enabled('下发指令'));
  approvalDisabled=true;
  click('刷新能力');
  await until('deployment overrides version',()=>textIncludes('工具审批（部署已禁用）') && requirement('工具审批').checked
    && textIncludes('未满足「工具审批」') && textIncludes('请切换到已启用这些能力的部署') && !enabled('下发指令'));
  if(!row('工具审批').includes('部署已禁用') || row('工具审批').includes('本次可选')) throw Error('disabled capability shown as usable');
  requirement('工具审批').click();
  await until('explicitly remove requirement',()=>requirement('工具审批').disabled && !requirement('工具审批').checked
    && enabled('下发指令') && input.value==='分析附件' && textIncludes('sample.txt'));
  requirement('用量归属').click();
  await until('unknown capability blocked',()=>textIncludes('未满足「用量归属」') && !enabled('下发指令'));
  requirement('用量归属').click();
  await until('explicitly remove unknown requirement',()=>enabled('下发指令'));
  const strong=Array.from(root.querySelectorAll('.runtime-checks label')).find(node=>node.textContent==='强停止')!.querySelector('input')!;
  strong.click();
  await until('logical stop insufficient',()=>!enabled('下发指令') && textIncludes('未满足「强停止」'));
  if (keys.length) throw Error('submitted before capability check');
  strong.click();
  await until('draft preserved',()=>enabled('下发指令') && input.value==='分析附件' && textIncludes('sample.txt'));
  click('下发指令');
  await until('quota keeps attachment and draft',()=>textIncludes('指令尚未下发') && textIncludes('上传空间或待处理文件数已达上限')
    && input.value==='分析附件' && textIncludes('sample.txt') && enabled('返回编辑') && enabled('继续上传并下发'));
  click('返回编辑');
  await until('edit keeps draft and attachment',()=>enabled('下发指令') && input.value==='分析附件' && textIncludes('sample.txt'));
  click('下发指令');
  await until('request limit preserves the upload and distinguishes it from storage',()=>
    enabled('继续上传并下发') && textIncludes('组织请求过于频繁') && !textIncludes('上传空间或待处理文件数已达上限')
      && input.value==='分析附件' && textIncludes('sample.txt'));
  click('继续上传并下发');
  await until('uncertain submission is locked',()=>enabled('按原编号重试下发') && enabled('仅查询回执') && !enabled('返回编辑') && input.disabled);
  if (keys.length!==3 || keys[0]===keys[1] || keys[1]!==keys[2]) throw Error('incorrect submission key reuse');
  workbench.unmount();
  return true;
}

async function environmentUsage() {
  const runId = crypto.randomUUID();
  const price = { precision: 'estimated' as const, source: 'operator_rate_card' as const, priceVersion: crypto.randomUUID(),
    currency: 'CNY', amount: '0.000000000973', environmentPerSecond: '0.000000001' };
  const claim = { id: crypto.randomUUID(), attemptId: crypto.randomUUID(), source: 'platform_allocation' as const,
    allocatedAt: '2026-12-12T01:01:01.000Z', cost: 'unknown' as const, limits: option.limits };
  let reads = 0;
  const extra: Partial<DesktopInterface> = {
    readHarnessRunUsage: async id => {
      if (id !== runId) throw Error('wrong usage scope');
      reads++;
      return { ok: true, records: reads===1 ? [] : [{ id:crypto.randomUUID(),attemptId:claim.attemptId,
        recordedAt:claim.allocatedAt,nativeRunId:'run_'+'a'.repeat(32),cost:'unknown',model:'fixture',
        measurement:{source:'openclaw_history_usage',tokens:{total:11}} }], nextCursor: null,
        spend: reads === 1 ? { state:'awaiting_bill',currency:'CNY',originalHold:'5' }
          : { state:'settled',currency:'CNY',originalHold:'5',totalAmount:'3.5',modelAmount:'3',environmentAmount:'0.5',settledAt:'2026-12-12T01:01:02.000Z' },
        gateway: {
        maxRequests: 2, maxRequestTokens: 4, maxOutputTokens: 6, authorizedRequests: 2, reservedOutputTokens: 5,
        confirmedResponses: reads === 1 ? 1 : 2, lastDenial: reads === 1 ? 'request_limit' : reads === 2 ? 'step_limit' : 'input_limit',
        execution: { maxInputTokens: 500, reservedInputTokens: 300, maxToolSteps: 3, authorizedToolSteps: 3 },
      }, environments: [reads === 1 ? claim :
        { ...claim, releasedAt: '2026-12-12T01:01:01.973Z', durationMs: 973, cost: price }] };
    },
  };
  Object.assign(api, extra);
  const tree = createRoot(root);
  tree.render(<RunUsage runId={runId} terminal={false} />);
  await until('usage entry', () => textIncludes('本次用量'));
  root.querySelector<HTMLElement>('.run-usage > summary')!.click();
  await until('allocation before model receipt', () => textIncludes('等待释放') && textIncludes('尚无模型用量记录')
    && textIncludes('响应未确认1') && textIncludes('已预留输出 tokens5 / 6') && textIncludes('已达调用次数上限')
    && textIncludes('2 vCPU') && textIncludes('环境费用未知') && textIncludes('待结算，仍预留 5 CNY') && !textIncludes('0 毫秒'));
  click('刷新用量');
  await until('released allocation', () => textIncludes('OpenClaw 本轮历史') && textIncludes('973 毫秒') && !textIncludes('等待释放')
    && textIncludes('响应未确认0') && !textIncludes('未确认的请求可能仍在处理')
    && textIncludes('已达工具步数上限') && textIncludes('已授权工具步数3 / 3')
    && textIncludes('已预留输入 tokens（估算）300 / 500') && textIncludes('UTF-8 字节数')
    && textIncludes('本次已结算 3.5 CNY') && !textIncludes('待结算，仍预留')
    && textIncludes('估算 0.000000000973 CNY') && textIncludes(price.priceVersion) && textIncludes('每秒占用 0.000000001 CNY'));
  root.querySelector<HTMLElement>('.run-usage > summary')!.click();
  await until('usage collapsed', () => !textIncludes('已达工具步数上限'));
  tree.render(<RunUsage runId={runId} terminal failed />);
  await until('failed run explains input denial automatically', () => textIncludes('超过剩余输入额度'));
  tree.unmount();
  return true;
}

async function retainedActivity() {
  const tree = createRoot(root);
  const run = { id: crypto.randomUUID(), deploymentId, state: 'succeeded' as const, reply: '独立回复' };
  const live = { id:run.id, deploymentId, state:'running' as const };
  const executing = { ...live, activeTools:[{callId:'call-1',name:'read_file'}], activeChildren:['sa-0'] };
  tree.render(<RunProgress run={live} disconnected={false} label="执行中" />);
  await until('waiting for progress', () => textIncludes('等待下一条进度'));
  tree.render(<RunProgress run={{...live, generating:true}} disconnected={false} label="执行中" />);
  await until('generating', () => textIncludes('正在生成回复'));
  tree.render(<RunProgress run={executing} disconnected={false} label="执行中" />);
  await until('parallel tool and child', () => textIncludes('正在执行工具') && textIncludes('read_file') && textIncludes('sa-0'));
  tree.render(<RunProgress run={{...executing,state:'waiting_approval'}} disconnected={false} label="等待审批" />);
  await until('approval overrides last observation', () => textIncludes('等待审批') && !textIncludes('read_file'));
  tree.render(<RunProgress run={executing} disconnected label="执行中" />);
  await until('disconnect suppresses stale activity', () => textIncludes('状态未知') && !textIncludes('read_file') && !textIncludes('sa-0'));
  const cancelled = { ...live, state: 'cancelled' as const,
    identity: { sessionId, workspaceId:crypto.randomUUID(), inputSnapshotId:crypto.randomUUID(), nativeRunId:'native-turn' } };
  tree.render(<RunProgress run={cancelled} harness="hermes" disconnected={false} label="已取消"/>);
  await until('Hermes interrupted session', () => textIncludes('最多 5 分钟') && textIncludes('无需重发'));
  tree.render(<RunProgress run={cancelled} harness="opencode" disconnected={false} label="已取消"/>);
  await until('other runtimes have no Hermes delay', () => !textIncludes('会话锁'));
  tree.render(<RunProgress run={{...live,state:'cancelled'}} harness="hermes" disconnected={false} label="启动前已取消"/>);
  await until('no native admission', () => textIncludes('启动前已取消') && !textIncludes('会话锁'));
  tree.render(<RunActivity run={{ ...run, activityState: 'truncated', eventsPruned: true,
    tools: [{ callId: 'read_attachment', outcome: 'succeeded', elapsedMs: 15 }] }} />);
  await until('history gap and retained tools', () => textIncludes('记录有缺口') && textIncludes('已过保留期')
    && textIncludes('read_attachment') && textIncludes('成功') && textIncludes('单独保存的最终回复'));
  tree.render(<RunActivity run={{ ...run, activityState: 'limited' }} />);
  await until('capture limit replaces previous tools', () => !textIncludes('read_attachment') && textIncludes('已达到采集上限'));
  tree.render(<RunActivity run={{ ...run, activityState: 'unavailable' }} />);
  await until('unknown capture', () => textIncludes('无法确认全部工具调用'));
  tree.render(<RunActivity run={{ ...run, activityState: 'closed' }} />);
  await until('no warning for a complete empty record', () => root.textContent === '');
  tree.unmount();
  return true;
}

async function longHistory() {
  const runs:import('../../src/shared/interface').HarnessRunHistoryItem[] = Array.from({length: 161}, (_, index) => ({
    sessionId: index ? priorSessionId : sessionId, id: crypto.randomUUID(), acceptedAt: new Date(1700000000000 - index * 1000).toISOString(),
    state: index ? 'succeeded' as const : 'running' as const, promptPreview: '历史指令-' + index,
  }));
  const reads: number[] = [];
  let live = 0, revoked = false, lost = false, failPage = -1;
  let recoveredReads = 0, submissions = 0, drift = false, expired = false;
  const removed = new Set<string>();
  function removeHistory(index:number) {
    removed.add(runs[index]!.id);
    runs[index] = {...runs[index]!,promptPreview:'〔运行历史已清理〕'};
  }
  const attachment = {id:crypto.randomUUID(),runId:runs[1]!.id,snapshotId:crypto.randomUUID(),
    sha256:'e'.repeat(64),name:'历史附件.txt',sizeBytes:32,mediaType:'text/plain'};
  let inputsRead=0, delayHistory=false;
  let downloadError:'history_not_found'|'access_denied'|undefined;
  let releasePage:(()=>void)|undefined;
  let liveReader: string | undefined;
  const waitingReaders=new Set<string>();
  const closedReaders = new Set<string>();
  let finishRead: (() => void) | undefined;
  const stalled = new Promise<void>(resolve => { finishRead = resolve; });
  const extra: Partial<DesktopInterface> = {
    readProjectRunBudget: async () => denied,
    listHarnessRuns: async (id, cursor) => {
      if (id !== deploymentId) throw Error('wrong history scope');
      const start = Number(cursor ?? 0);
      reads.push(start);
      if (revoked) return denied;
      if (delayHistory) await new Promise<void>(resolve=>{releasePage=resolve;});
      if (expired && cursor) {
        expired = false;
        return {ok:false,error:'cursor_expired'};
      }
      if (drift && !cursor) {
        drift = false;
        return {ok:true,runs:runs.slice(1,21),nextCursor:'21'};
      }
      if (start === failPage) {
        failPage = -1;
        return {ok:false,error:'business_unavailable'};
      }
      if (start === 40 && !lost) {
        lost = true;
        return { ok: false, error: 'business_unavailable' };
      }
      return { ok: true, runs: runs.slice(start, start + 20), nextCursor: start + 20 < runs.length ? String(start + 20) : null };
    },
    startHarnessRun: async () => { submissions++; return denied; },
    followHarnessRun: async (id, reader) => {
      const item = runs.find(run => run.id === id)!;
      if (removed.has(item.id)) return {ok:true,run:{...item,deploymentId,historyRemoved:true,
        prompt:item.promptPreview,message:'原指令和回复已清理，执行状态与用量记录保留。'}};
      if (item.state === 'running' && live++) {
        liveReader = reader;
        return new Promise(() => {});
      }
      if (item.state==='waiting_input'||item.state==='waiting_approval') {
        if (waitingReaders.has(reader)) return new Promise(() => {});
        waitingReaders.add(reader);
        liveReader=reader;
      }
      if (item === runs[0] && item.state === 'succeeded') {
        recoveredReads++;
        await stalled;
      }
      const configuration={revisionId:item.id,deploymentRevisionId:deploymentId,sha256:'c'.repeat(64),
        ...(item===runs[1] ? {summary:{...option,model:'archived-model'}} : {})};
      return {ok:true,run:{...item, deploymentId, configuration, prompt:item.promptPreview, ...(item.state==='succeeded' && {reply:'历史回复'})}};
    },
    unfollowHarnessRun: async reader => { closedReaders.add(reader); },
    listHarnessArtifacts: async () => ({ok:true, artifacts:[]}),
    listHarnessInputs:async id=>{
      inputsRead++;
      return {ok:true,files:id===attachment.runId?[attachment]:[]};
    },
    previewHarnessArtifact:async(id,file,sha,page,ref)=>{
      if(id!==attachment.runId || file!==attachment.id || sha!==attachment.sha256 || ref?.snapshotId!==attachment.snapshotId || page!==1) throw Error('wrong attachment');
      return {ok:true,preview:{kind:'text',label:'UTF-8',text:'历史输入内容',pages:1}};
    },
    saveHarnessArtifact:async(id,file,ref)=>{
      if(id!==attachment.runId || file!==attachment.id || ref.sha256!==attachment.sha256 ||
        !('snapshotId' in ref) || ref.snapshotId!==attachment.snapshotId) throw Error('wrong historical save');
      return downloadError ? {ok:false,error:downloadError} : {ok:true,saved:true};
    },
  };
  Object.assign(api, extra);
  const tree = createRoot(root);
  tree.render(<Workbench />);
  const row = (i:number) => root.querySelector<HTMLButtonElement>('[data-history-run-id="' + runs[i]!.id + '"]');
  const list = () => root.querySelector<HTMLElement>('.workbench-history-list')!;
  const last = () => { list().scrollTop = list().scrollHeight; };
  await until('live selection on entry', () => !!row(0) && live === 2);
  row(1)!.click();
  await until('historical session cannot receive instructions',()=>textIncludes('历史会话只读')
    && root.querySelector<HTMLTextAreaElement>('#harness-input')!.disabled);
  const facts=()=>[...root.querySelectorAll<HTMLDetailsElement>('.workbench-run details')]
    .find(d=>d.querySelector('summary')?.textContent==='本次运行的配置');
  await until('original configuration available',()=>!!facts()?.textContent?.includes('archived-model'));
  facts()!.querySelector('summary')!.click();
  const saved=facts()!.textContent!;
  if (!facts()!.open || !saved.includes('配置模型') || !saved.includes('outline@1.2.0')
    || !saved.includes('写入产物需逐次审批') || !saved.includes('仅当前工作区保留笔记') || !saved.includes(option.mcp![0]!.tools[0]!) ||
    !saved.includes('工具与审批') || saved.includes(option.secret_ref) || saved.includes(option.endpoint_ref)
    || saved.includes('发布后，')) throw Error('wrong historical settings');
  const inputs=()=>[...root.querySelectorAll<HTMLElement>('.workbench-run[data-run-id] summary')]
    .find(s=>s.textContent==='查看输入附件');
  if(inputsRead || !inputs()) throw Error('history must offer lazy attachment access');
  inputs()!.click();
  await until('original snapshot on historical instruction',()=>textIncludes(attachment.name)&&textIncludes(attachment.snapshotId));
  click('预览');
  await until('historical preview',()=>textIncludes('历史输入内容'));
  click('保存文件');
  await until('historical save',()=>textIncludes('文件已通过校验并保存'));
  click('返回当前会话');
  await until('current conversation selected',()=>row(0)?.getAttribute('aria-pressed')==='true' && !textIncludes('历史会话只读'));
  await until('legacy configuration does not inherit previous settings',()=>!!facts()?.textContent?.includes('未提供当时的设置明细')
    && !facts()!.open && !textIncludes('archived-model'));
  if(textIncludes(attachment.name)||textIncludes('历史输入内容')||textIncludes('文件已通过校验并保存')) throw Error('old inputs survived navigation');
  row(1)!.click();
  await until('historical selection retains current run', () => textIncludes('历史回复') && textIncludes('查看当前运行'));
  last();
  await until('scroll loads older records', () => !!row(20));
  last();
  await until('failed continuation keeps current selection', () => textIncludes('重试加载') && textIncludes('历史回复'));
  click('重试加载');
  await until('retry resumes at exact cursor', () => !!row(40));
  for (let i=60; i<=160; i+=20) {
    last();
    await until('earlier page ' + i, () => !!row(i));
    if (root.querySelectorAll('[data-history-run-id]').length > 14 || !textIncludes('历史回复')) throw Error('unbounded history or lost selection');
  }
  if (reads.join() !== '0,20,40,40,60,80,100,120,140,160' || live !== 2) throw Error('redundant requests ' + reads.join());
  row(160)!.focus();
  row(160)!.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowUp',bubbles:true}));
  await until('keyboard crosses page boundary', () => document.activeElement === row(159));
  list().scrollTop = 0;
  await until('reverse scroll restores evicted page', () => !!row(119));
  row(119)!.focus();
  row(119)!.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowDown',bubbles:true}));
  await until('keyboard moves back to retained page', () => document.activeElement === row(120));
  failPage = 80;
  click('较新记录');
  await until('manual reverse failed away from the edge', () => textIncludes('重试加载') && list().scrollTop > 0);
  click('重试加载');
  await until('reverse retry jumps to the requested page', () => !!row(80) && list().scrollTop === 0);
  failPage = 60;
  row(80)!.focus();
  row(80)!.dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowUp',bubbles:true}));
  await until('keyboard continuation failed', () => textIncludes('重试加载'));
  click('重试加载');
  await until('keyboard retry restores focus on the preceding row', () => !!row(79) && document.activeElement === row(79));
  if (reads.slice(-4).join() !== '80,80,60,60') throw Error('retry changed cursors ' + reads.join());
  click('回到最新');
  await until('latest restored with selection preserved', () => !!row(0) && textIncludes('历史回复'));
  failPage = 20;
  click('较早记录');
  await until('failed page waits for connection',()=>textIncludes('重试加载'));
  window.dispatchEvent(new Event('online'));
  await until('reconnect retries the same page',()=>!!row(20) && reads.slice(-2).join()==='20,20');
  for (const start of [40,60]) {
    click('较早记录');
    await until('evict first page '+start,()=>!!row(start));
  }
  row(60)!.click();
  const detailIncludes = (value:string) => !!root.querySelector('.workbench-run')?.textContent?.includes(value);
  await until('deep detail',()=>detailIncludes('历史指令-60') && detailIncludes('历史回复'));
  // Refreshing an older page must also invalidate a previously selected reply.
  for (const start of [80,100,120]) {
    click('较早记录');
    await until('evict selected row '+start,()=>!!row(start));
  }
  removeHistory(60);
  click('较新记录');
  await until('returning page refreshes selected detail',()=>!!row(60) && detailIncludes('原指令和回复已清理')
    && !detailIncludes('历史回复'));
  row(61)!.click();
  await until('next deep detail',()=>detailIncludes('历史指令-61') && detailIncludes('历史回复'));
  for (const start of [40,20]) {
    click('较新记录');
    await until('return to page '+start,()=>!!row(start));
  }
  removeHistory(61);
  drift = true;
  click('较新记录');
  await until('overlapping pages resync and check evicted detail',()=>!!row(0)
    && textIncludes('已重新加载最新记录') && detailIncludes('原指令和回复已清理')
    && !textIncludes('历史指令-61') && !detailIncludes('历史回复'));
  if (reads.slice(-2).join()!=='0,0' || live!==2) throw Error('drift restarted the live reader or lost the first page');
  const beforeExpiry = list();
  expired = true;
  click('较早记录');
  await until('expired cursor resets to newest page',()=>list()!==beforeExpiry && !!row(0)
    && reads.slice(-2).join()==='20,0' && detailIncludes('原指令和回复已清理'));
  click('查看当前运行');
  await until('live detail restored', () => row(0)?.getAttribute('aria-pressed') === 'true' && !textIncludes('历史回复'));
  failPage = 20;
  click('较早记录');
  await until('manual continuation failed away from the edge',()=>textIncludes('重试加载') && list().scrollTop===0);
  click('重试加载');
  await until('retry jumps to the manually requested page',()=>!!row(20) && !row(0) && !textIncludes('重试加载'));
  if (reads.slice(-2).join()!=='20,20' || live!==2) throw Error('manual retry restarted the active reader');
  click('回到最新');
  await until('first page after manual retry',()=>!!row(0) && !textIncludes('回到最新'));
  const input = root.querySelector<HTMLTextAreaElement>('#harness-input')!;
  const draft = '断线时准备的下一条指令';
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,draft);
  input.dispatchEvent(new Event('input',{bubbles:true}));
  await until('draft waits for current run', () => input.value === draft && !enabled('下发指令'));
  for (const state of ['waiting_input','waiting_approval'] as const) {
    const oldReader=liveReader!;
    runs[0]={...runs[0]!,state};
    click('刷新历史');
    await until('stalled reader recovers '+state+' and exposes the pending action',()=>
      closedReaders.has(oldReader)&&root.querySelector('.workbench-run')?.getAttribute('data-run-state')===state
      && textIncludes('查看本次待办'));
    if (input.value!==draft||enabled('下发指令')) throw Error('waiting lost the draft or enabled a second command');
    const oldList=list();
    click('刷新历史');
    await until('unchanged pending state reuses its reader',()=>!!row(0)&&list()!==oldList);
  }
  if(waitingReaders.size!==2) throw Error('duplicate pending readers');
  runs[0] = {...runs[0]!, state:'succeeded'};
  click('刷新历史');
  await until('terminal history replaces stalled reader', () => recoveredReads === 1 && !!liveReader && closedReaders.has(liveReader));
  if (enabled('下发指令')) throw Error('history preview unlocked submission before detail arrived');
  finishRead!();
  await until('terminal detail restores draft and submission', () =>
    root.querySelector('.workbench-run')?.getAttribute('data-run-state') === 'succeeded' && textIncludes('历史回复')
    && row(0)?.getAttribute('aria-pressed') === 'true' && input.value === draft && enabled('下发指令'));
  const previousList = list();
  click('刷新历史');
  await until('refresh after successful recovery', () => list() !== previousList && !!row(0) && enabled('下发指令'));
  if (recoveredReads !== 1 || live !== 2 || submissions) throw Error('unexpected reader restart or submission');
  failPage = 0;
  click('刷新历史');
  await until('offline refresh retains the last known reply',()=>textIncludes('暂时无法访问业务接口')
    && detailIncludes('历史回复') && !enabled('下发指令'));
  removeHistory(0);
  window.dispatchEvent(new Event('online'));
  await until('remote cleanup replaces tracked detail',()=>!!row(0) && detailIncludes('原指令和回复已清理')
    && !textIncludes('历史指令-0') && !detailIncludes('历史回复') && enabled('下发指令'));
  if (input.value!==draft || submissions) throw Error('history recovery changed or submitted the draft');
  revoked = true;
  last();
  await until('revocation clears history and detail', () => textIncludes('当前账号无权') && !row(0) && !root.querySelector('.workbench-run'));
  revoked=false;
  click('刷新历史');
  await until('history granted again',()=>!!row(1));
  row(1)!.click();
  await until('reopened run',()=>textIncludes('archived-model') && !!inputs());
  let timelineReads=0;
  const {listTasks,readHarnessRun,readHarnessRunEvents}=window.harniqo;
  const duplicate:Partial<DesktopInterface>={
    listTasks:async()=>timelineReads>=2 ? {ok:false,error:'business_unavailable'} :
      {ok:true,items:[{...runs[1]!,deploymentId,deploymentName:'同步任务',harness:'hermes',projectId,
        state:'succeeded',revision:3,unread:false}],unreadCount:0,nextCursor:null,notificationsAvailable:false},
    readHarnessRun:async id=>({ok:true,run:{id,deploymentId,state:'succeeded',reply:'同一任务结果'}}),
  };
  Object.assign(api,duplicate);
  click('查看全部会话任务');
  const taskButton=()=>root.querySelector<HTMLButtonElement>('[aria-label="跨会话任务"] button');
  await until('same run listed in task center',()=>!!taskButton()?.textContent?.includes('同步任务'));
  taskButton()!.click();
  await until('same run open in both views',()=>textIncludes('同一任务结果') && detailIncludes('历史回复'));
  Object.assign(api,{readHarnessRunEvents:async()=>++timelineReads===1?
    {ok:false,error:'business_unavailable'}:{ok:false,error:'history_not_found'}});
  root.querySelector<HTMLElement>('.workbench-run .run-timeline summary')!.click();
  await until('temporary timeline outage retains selected reply',()=>enabled('重新读取事件') && detailIncludes('历史回复'));
  click('重新读取事件');
  await until('denied timeline invalidates historical run and pages',()=>textIncludes('此记录已不可用')
    && !row(1) && !textIncludes('archived-model') && !root.querySelector('.workbench-run') && !enabled('下发指令'));
  if(textIncludes('同一任务结果') || textIncludes('同步任务')) throw Error('denied run remained in task center');
  Object.assign(api,{listTasks,readHarnessRun,readHarnessRunEvents});
  if(input.value!==draft || submissions) throw Error('timeline denial changed or sent the local draft');
  click('刷新历史');
  await until('history granted after timeline denial',()=>!!row(1));
  row(1)!.click();
  await until('reopened after timeline denial',()=>textIncludes('archived-model') && !!inputs());
  inputs()!.click();
  await until('bound download reloaded',()=>textIncludes(attachment.name) && enabled('保存文件'));
  click('预览');
  await until('preview before interrupted save',()=>textIncludes('历史输入内容'));
  downloadError='history_not_found';
  click('保存文件');
  await until('missing resumed input retires its preview and history',()=>textIncludes('此记录已不可用')
    && !textIncludes('历史输入内容') && !textIncludes(attachment.name) && !row(1) && !enabled('下发指令'));
  if(input.value!==draft || submissions) throw Error('missing attachment changed or sent the local draft');
  click('刷新历史');
  await until('history available again',()=>!!row(1));
  row(1)!.click();
  await until('reopened after missing input',()=>!!inputs());
  inputs()!.click();
  await until('bound attachment available again',()=>textIncludes(attachment.name) && enabled('保存文件'));
  delayHistory=true;
  click('刷新历史');
  await until('pending page',()=>!!releasePage);
  downloadError='access_denied';
  click('保存文件');
  await until('download denial clears selection',()=>textIncludes('当前账号无权') && !root.querySelector('.workbench-run'));
  releasePage!();
  await new Promise(resolve=>setTimeout(resolve,50));
  if(row(0) || textIncludes('历史回复') || textIncludes(attachment.name) || enabled('下发指令') || submissions)
    throw Error('stale history restored after download denial');
  tree.unmount();
  return true;
}

async function executionIdentity() {
  const tree = createRoot(root);
  const identity = {sessionId:crypto.randomUUID(), workspaceId:crypto.randomUUID(), inputSnapshotId:crypto.randomUUID(),
    attemptId:crypto.randomUUID(), native:{sessionId:'native-session', runtimeInstanceId:crypto.randomUUID(),
      harnessReleaseId:crypto.randomUUID(),generation:2,recovery:'native_resume' as const}};
  const run = {id:crypto.randomUUID(),deploymentId,state:'provisioning' as const,revision:1};
  let calls=0;
  const extra: Partial<DesktopInterface> = {
    readHarnessRun:async(id,projection)=>{
      if (id!==run.id || projection!=='identity') throw Error('unexpected identity scope');
      calls++;
      if (calls===3) return denied;
      return {ok:true,run:{...run,identity:calls===1 ? identity : {...identity,nativeRunId:'native-run'}}};
    },
  };
  Object.assign(api,extra);
  tree.render(<ExecutionIdentity run={run} />);
  await until('identity summary',()=>!!root.querySelector('.execution-identity summary'));
  root.querySelector<HTMLElement>('.execution-identity summary')!.click();
  await until('assigned session is unconfirmed',()=>textIncludes('已分配的原生会话') && !textIncludes('沿用原生会话'));
  tree.render(<ExecutionIdentity run={{...run,state:'running',revision:2}} />);
  await until('ack updates open identity',()=>textIncludes('沿用原生会话') && textIncludes('native-run')
    && textIncludes(identity.attemptId) && textIncludes(identity.inputSnapshotId));
  click('刷新运行身份');
  await until('revoked identity cleared',()=>textIncludes('无法查看运行身份') && !textIncludes('native-run'));
  tree.render(<ExecutionIdentity run={{...run,state:'succeeded',revision:3,identity:{...identity,nativeRunId:'stored-run',
    native:{...identity.native,recovery:'new'}}}} />);
  await until('stored receipt does not require a fresh read',()=>textIncludes('新建原生会话') && textIncludes('stored-run'));
  if (calls!==3) throw Error('redundant identity request');
  tree.unmount();
  return true;
}

async function resumeAcrossDeployments() {
  const tree=createRoot(root);
  const first={organizationId,projectId,id:deploymentId,sessionId,name:'助手甲',harness:'hermes' as const};
  const second={...first,id:crypto.randomUUID(),sessionId:crypto.randomUUID(),name:'助手乙',harness:'opencode' as const};
  const replacement={...first,sessionId:crypto.randomUUID()};
  let targets=[first,second];
  let restored=false;
  const turns:{id:string;deploymentId:string;sessionId:string;prompt:string}[]=[];
  let releaseHistory:(()=>void)|undefined;
  const extra:Partial<DesktopInterface>={
    listHarnessDeployments:async()=>({ok:true,deployments:targets}),
    clearHarnessFiles:async()=>({ok:true,files:[]}),
    readSessionCapabilities:async id=>({ok:true,capabilities:{
      release:{...fixtureRelease,harness:id===first.id?'hermes':'opencode',features:{...fixtureRelease.features,native_resume:yes},
        evidence:[{...fixtureRelease.evidence[0]!,passed:['new_session','native_resume']}]},
      deployment_revision_id:id,required_capabilities:['new_session'],missing:[],disabled_by_policy:[],
    }}),
    listHarnessRuns:async (id,_,session)=>{
      if(session===replacement.sessionId&&!restored) {
        await new Promise<void>(resolve=>{releaseHistory=resolve;});
        return denied;
      }
      return {ok:true,nextCursor:null,runs:turns.filter(t=>t.deploymentId===id&&(t.sessionId===session||restored)).reverse()
        .map(t=>({id:t.id,sessionId:t.sessionId,state:'succeeded' as const,promptPreview:t.prompt,acceptedAt:new Date().toISOString()}))};
    },
    startHarnessRun:async(id,prompt,_key,_files,session)=>{
      const turn={id:crypto.randomUUID(),deploymentId:id,sessionId:session!,prompt};
      turns.push(turn);
      return {ok:true,run:{...turn,state:'accepted'}};
    },
    followHarnessRun:async id=>{
      const turn=turns.find(t=>t.id===id);
      return turn?{ok:true,run:{...turn,state:'succeeded',reply:'回复-'+turn.prompt}}:denied;
    },
    unfollowHarnessRun:async()=>{},
  };
  const previous={...api};
  Object.assign(api,extra);
  tree.render(<Workbench/>);
  const selector=()=>root.querySelector<HTMLSelectElement>('#harness-deployment')!;
  const input=()=>root.querySelector<HTMLTextAreaElement>('#harness-input')!;
  function draft(prompt:string) {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input(),prompt);
    input().dispatchEvent(new Event('input',{bubbles:true}));
  }
  for(const [target,prompt] of [[first,'甲01'],[second,'乙02'],[first,'甲03']] as const) {
    await until('can select '+prompt,()=>!!selector()&&!selector().disabled);
    selector().value=target.id;
    selector().dispatchEvent(new Event('change',{bubbles:true}));
    await until('switched to '+prompt,()=>textIncludes(target.sessionId)&&!input().disabled&&enabled('刷新历史'));
    if(target===first&&turns.length) {
      await until('original session restored',()=>textIncludes('回复-甲01')&&!textIncludes('回复-乙02'));
    }
    draft(prompt);
    await until('ready '+prompt,()=>enabled('下发指令'));
    click('下发指令');
    await until('reply '+prompt,()=>textIncludes('回复-'+prompt)&&!input().value&&enabled('刷新历史'));
    if(turns.at(-1)?.sessionId!==target.sessionId||turns.at(-1)?.deploymentId!==target.id) throw Error('wrong destination');
  }
  draft('尚未发送');
  await until('draft on original session',()=>enabled('下发指令'));
  targets=[replacement,second];
  click('刷新部署');
  await until('waiting on new session history',()=>!!releaseHistory&&textIncludes(replacement.sessionId));
  if(textIncludes('回复-甲03')||textIncludes('甲01')||!textIncludes('正在读取运行历史'))
    throw Error('previous history exposed during replacement');
  click('将草稿和附件用于当前会话');
  await until('draft retained on replacement',()=>!input().disabled&&input().value==='尚未发送');
  if(enabled('下发指令')) throw Error('used prior history to authorize submission');
  releaseHistory!();
  await until('history refused',()=>textIncludes('当前账号无权执行此操作')&&!enabled('下发指令'));
  if(turns.length!==3||textIncludes('回复-甲03')) throw Error('stale response or repeated command');
  restored=true;
  click('刷新历史');
  const oldTurn=()=>root.querySelector<HTMLButtonElement>('[data-history-run-id="'+turns[0]!.id+'"]');
  await until('authorized older history',()=>!!oldTurn()&&enabled('下发指令'));
  oldTurn()!.click();
  await until('history is read only',()=>textIncludes('回复-甲01')&&enabled('返回当前会话')&&!enabled('下发指令'));
  click('返回当前会话');
  await until('restored to new session',()=>!textIncludes('回复-甲01')&&enabled('下发指令')&&input().value==='尚未发送');
  click('下发指令');
  await until('send once after restoration',()=>textIncludes('回复-尚未发送')&&enabled('刷新历史'));
  if(turns.map(t=>t.sessionId).join()!==[first.sessionId,second.sessionId,first.sessionId,replacement.sessionId].join())
    throw Error('unexpected session after restoration');
  tree.unmount();
  Object.assign(api,previous);
}

async function quotePluginReply() {
  const tree=createRoot(root),previous={...api};
  const deployment={organizationId,projectId,id:deploymentId,sessionId,name:'测试部署',harness:'plugin-langgraph' as const};
  const first=crypto.randomUUID();
  const other=crypto.randomUUID();
  const runs=[{id:first,prompt:'原始问题',reply:'旧答案\n第二行'},{id:other,prompt:'另一个问题',reply:'其他回复'}];
  const sent:string[]=[];
  let canSubmit=true;
  const extra:Partial<DesktopInterface>={
    listHarnessDeployments:async()=>({ok:true,deployments:[{...deployment,canSubmit}]}),
    readSessionCapabilities:async()=>({ok:true,capabilities:{
      release:{...fixtureRelease,harness:deployment.harness,profile:'external',integration_mode:'external_native',
        stop_guarantee:'none',features:{...fixtureRelease.features,native_resume:unknown,files:unknown}},
      deployment_revision_id:deploymentId,required_capabilities:['new_session'],missing:[],disabled_by_policy:[]}}),
    listHarnessRuns:async()=>({ok:true,nextCursor:null,runs:runs.map(t=>({id:t.id,sessionId,state:'succeeded',
      promptPreview:t.prompt,acceptedAt:new Date().toISOString()}))}),
    startHarnessRun:async(id,prompt,_key,files,sid,transfer,_requirements,source)=>{
      if(id!==deploymentId||sid!==sessionId||files?.length||transfer||source) throw Error('unexpected quoted command destination');
      sent.push(prompt);
      const turn={id:crypto.randomUUID(),prompt,reply:'核对完成'};
      runs.unshift(turn);
      return {ok:true,run:{...turn,deploymentId,state:'accepted'}};
    },
    followHarnessRun:async id=>{
      const turn=runs.find(t=>t.id===id);
      return turn?{ok:true,run:{...turn,deploymentId,state:'succeeded'}}:denied;
    },
    unfollowHarnessRun:async()=>{},
  };
  Object.assign(api,extra);
  const input=()=>root.querySelector<HTMLTextAreaElement>('#harness-input')!;
  const quote=()=>root.querySelector<HTMLTextAreaElement>('#reply-quote');
  function type(area:HTMLTextAreaElement,value:string) {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(area,value);
    area.dispatchEvent(new Event('input',{bubbles:true}));
  }
  try {
    tree.render(<Workbench/>);
    await until('loaded single-turn plugin reply',()=>textIncludes('旧答案')&&enabled('返回输入框'));
    if(enabled('继续对话')||quote()) throw Error('implicit native context');
    if(!enabled('引用这条回复')) throw Error('missing explicit plugin reply quotation');
    click('引用这条回复');
    await until('review the exact reply before sending',()=>quote()?.value==='旧答案\n第二行');
    if(enabled('下发指令')||sent.length||input().value) throw Error('quotation alone can be submitted');
    type(input(),'请核对');
    await until('quote plus question ready',()=>enabled('下发指令'));
    const send=root.querySelector<HTMLButtonElement>('#harness-submit')!;
    if(document.activeElement!==input() || quote()!.getBoundingClientRect().top<0 ||
      send.getBoundingClientRect().bottom>window.innerHeight)
      throw Error('quoted reply, focused instruction and submit button must fit the viewport');
    click('移除引用');
    await until('question preserved',()=>!quote()&&input().value==='请核对');
    click('引用这条回复');
    await until('existing draft retained',()=>!!quote()&&input().value==='请核对');
    if(!root.querySelector<HTMLSelectElement>('#harness-deployment')?.disabled) throw Error('quoted context is portable');
    root.querySelector<HTMLButtonElement>('[data-history-run-id="'+other+'"]')!.click();
    await until('other reply cannot inherit a quote',()=>textIncludes('其他回复')&&!quote()&&
      textIncludes('引用来源已变化')&&!enabled('下发指令'));
    root.querySelector<HTMLButtonElement>('[data-history-run-id="'+first+'"]')!.click();
    await until('quote bound to original run',()=>quote()?.value==='旧答案\n第二行');
    type(quote()!,'长'.repeat(16384));
    await until('combined input limit',()=>!enabled('下发指令')&&textIncludes('请精简'));
    type(quote()!,'第二行');
    await until('review changed context',()=>enabled('下发指令'));
    const preview=root.querySelector('.reply-quote pre')?.textContent;
    if(preview!=='【引用的回复】\n第二行\n\n【本次指令】\n请核对') throw Error('wrong quote preview');
    if(enabled('引用这条回复')||sent.length) throw Error('edited quote overwritten or automatically sent');
    click('下发指令');
    await until('independent answer',()=>textIncludes('核对完成')&&!input().value&&!quote());
    if(sent.length!==1||sent[0]!==preview) throw Error('incorrect explicit context');
    canSubmit=false;
    click('刷新部署');
    await until('read-only plugin',()=>textIncludes('当前会话暂不可下发指令')&&textIncludes('核对完成'));
    if(enabled('引用这条回复')||enabled('下发指令')) throw Error('read-only quotation');
  } finally {tree.unmount();Object.assign(api,previous);}
}

async function switchAdmissionTarget() {
  const tree = createRoot(root);
  const managed = {organizationId,projectId,id:deploymentId,sessionId,name:'托管助手',harness:'hermes' as const,canSubmit:true};
  const external = {...managed,id:crypto.randomUUID(),sessionId:crypto.randomUUID(),name:'外部服务',harness:'opencode' as const};
  const shared = {...managed,id:crypto.randomUUID(),sessionId:crypto.randomUUID(),name:'共享工具的助手'};
  let paused = false;
  let continueSwitch:(()=>void)|undefined;
  const sent:string[] = [];
  const previous = {readDeploymentAdmission:window.harniqo.readDeploymentAdmission,clearHarnessFiles:window.harniqo.clearHarnessFiles,
    changeMcpAuthorization:api.changeMcpAuthorization,readSessionCapabilities:api.readSessionCapabilities};
  let finishConsent:(()=>void)|undefined;
  let externalReads=0;
  const extra:Partial<DesktopInterface> = {
    readSessionCapabilities:async id=>{
      if (id===external.id) {
        externalReads++;
        const release: RuntimeRelease = {...fixtureRelease,harness:'opencode',profile:'external',
          integration_mode:'external_native',stop_guarantee:'logical_turn'};
        return {ok:true,capabilities:{release,deployment_revision_id:id,required_capabilities:['new_session'],
          missing:[],disabled_by_policy:[]}};
      }
      if (id===shared.id) return {ok:true,capabilities:{release:fixtureRelease,deployment_revision_id:id,
        required_capabilities:['new_session','mcp_tools'],mcp:option.mcp!,missing:[],disabled_by_policy:[]}};
      return {ok:true,capabilities:{release:fixtureRelease,deployment_revision_id:id,required_capabilities:['new_session','mcp_tools'],
        mcp:option.mcp!,mcp_authorizations:[{installation_id:option.mcp![0]!.installation_id,scopes:['reports.read'],grant_id:null}],
        missing:['mcp_tools'],disabled_by_policy:[]}};
    },
    changeMcpAuthorization:async(id,sid)=>{
      if (id!==managed.id || sid!==managed.sessionId) throw Error('consent sent to wrong target');
      await new Promise<void>(resolve=>{finishConsent=resolve;});
      return {ok:false,error:'mcp_consent_cancelled'};
    },
    clearHarnessFiles:async()=>{
      if (sent.length) await new Promise<void>(resolve=>{continueSwitch=resolve;});
      return {ok:true,files:[]};
    },
    listHarnessDeployments:async()=>({ok:true,deployments:paused ? [{...managed,canSubmit:false},external,shared] : [managed]}),
    listHarnessRuns:async()=>({ok:true,runs:[],nextCursor:null}),
    readDeploymentAdmission:async id=>({ok:true,admission:{id,mode:paused && id===managed.id?'draining':'accepting',
      revision:paused?2:1,canManage:false}}),
    startHarnessRun:async(id,input,_key,_handles,expected)=>{
      sent.push([id,expected,input].join('/'));
      return denied;
    },
  };
  Object.assign(api,extra);
  tree.render(<Workbench/>);
  const selector = ()=>root.querySelector<HTMLSelectElement>('#harness-deployment')!;
  const input = ()=>root.querySelector<HTMLTextAreaElement>('#harness-input')!;
  await until('managed target accepts work',()=>selector()?.value===managed.id && enabled('刷新接单状态'));
  await until('source requires personal consent',()=>enabled('授权此工具'));
  click('授权此工具');
  await until('browser authorization pending',()=>!!finishConsent && textIncludes('请在系统浏览器中完成授权'));
  paused = true;
  click('刷新接单状态');
  await until('paused deployment and newly eligible peer share the same directory',()=>textIncludes('暂停接单')
    && input().disabled && Array.from(selector().options).some(o=>o.value===external.id));
  selector().value = shared.id;
  selector().dispatchEvent(new Event('change',{bubbles:true}));
  await until('deployment with same installation waits for authorization',()=>textIncludes(shared.sessionId)
    && textIncludes('另一会话正在处理工具授权') && textIncludes('正在处理授权…') && !enabled('下发指令'));
  selector().value = external.id;
  selector().dispatchEvent(new Event('change',{bubbles:true}));
  await until('external target ready',()=>textIncludes(external.sessionId) && !input().disabled && textIncludes('允许接单'));
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input(),'只发给外部部署');
  input().dispatchEvent(new Event('input',{bubbles:true}));
  await until('independent external submission enabled during managed consent',()=>enabled('下发指令'));
  click('下发指令');
  await until('peer handles its own instruction',()=>sent.length>0 && !input().disabled);
  if (sent.join()!==[external.id,external.sessionId,'只发给外部部署'].join('/') || input().value!=='只发给外部部署') {
    throw Error('submission changed deployment, session or draft');
  }
  const before = externalReads;
  finishConsent!();
  await new Promise(resolve=>setTimeout(resolve,40));
  if (!enabled('下发指令') || externalReads!==before || textIncludes('未完成授权，可重新发起') || sent.length!==1) {
    throw Error('late consent failure disrupted a different deployment');
  }
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input(),'');
  input().dispatchEvent(new Event('input',{bubbles:true}));
  await until('rejected draft can be cleared',()=>!selector().disabled);
  selector().value = shared.id;
  selector().dispatchEvent(new Event('change',{bubbles:true}));
  await until('deployment change is clearing the old file scope',()=>!!continueSwitch && selector().disabled);
  if (!input().disabled) throw Error('draft can be edited and lost while changing deployment');
  continueSwitch!();
  await until('switch completes with no implicit submission',()=>textIncludes(shared.sessionId)
    && !input().disabled && !input().value && sent.length===1);
  tree.unmount();
  Object.assign(api,previous);
}

async function replaceSession(edited:boolean,live=false) {
  const tree = createRoot(root);
  let available = deploymentId;
  let current = sessionId;
  const pendingTicket = crypto.randomUUID();
  const keys: string[] = [];
  const next = crypto.randomUUID();
  const sent:string[] = [];
  const file = {handle:crypto.randomUUID(),name:'receipt.txt',sizeBytes:12};
  const item = {id:crypto.randomUUID(),sessionId:next,state:'succeeded' as const,
    acceptedAt:new Date().toISOString(),promptPreview:'保留草稿'};
  let finishLookup!: () => void;
  const missing = new Promise<{ok:true;missing:true}>(resolve=>{
    finishLookup=()=>resolve({ok:true,missing:true});
  });
  let queries=0;
  let found = false;
  const extra:Partial<DesktopInterface> = {
    recoverHarnessSubmission:async(id,ticket,discard,key)=>{
      if (id!==deploymentId || ticket!==(live ? null : pendingTicket) || discard) throw Error('wrong receipt scope');
      if (live && key!==keys[0]) throw Error('wrong live submission');
      if (live && ++queries===1) return missing;
      found=true;
      return {ok:true,item,...(key===keys[0] ? {matchesDraft:true as const} : {})};
    },
    followHarnessRun:async id=>id===item.id ? {ok:true,run:{id,deploymentId,state:item.state,prompt:item.promptPreview,reply:'已核对的结果'}} : denied,
    unfollowHarnessRun:async()=>{},
    listHarnessDeployments:async()=>({ok:true,deployments:[{organizationId,id:available,name:'办公助手',harness:'openclaw',sessionId:current,projectId,canUpload:true,
      ...(keys.length ? {pendingTicket} : {})}]}),
    listHarnessRuns:async()=>({ok:true,runs:found ? [item] : [],nextCursor:null}),
    selectHarnessFiles:async()=>({ok:true,files:[file]}),
    readHarnessUpload:async()=>({ok:true,progress:{stage:'submit',verified:1,total:1,canEdit:false}}),
    startHarnessRun:async(_deployment,input,key,handles,expected)=>{
      if (handles.join()!==file.handle) throw Error('wrong draft attachment');
      sent.push(expected + '/' + input);
      keys.push(key);
      return keys.length===1 ? {ok:false,error:'business_unavailable'} : denied;
    },
  };
  Object.assign(api,extra);
  tree.render(<Workbench />);
  const enabled = () => root.querySelector<HTMLButtonElement>('#harness-submit')?.disabled===false;
  await until('session target shown',()=>textIncludes(sessionId) && textIncludes(projectId) && textIncludes('办公助手 · OpenClaw'));
  const input = root.querySelector<HTMLTextAreaElement>('#harness-input')!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,'保留草稿');
  input.dispatchEvent(new Event('input',{bubbles:true}));
  await until('draft bound to session',enabled);
  available=crypto.randomUUID();
  click('刷新部署');
  await until('lost deployment keeps draft',()=>textIncludes('原部署已不可用') &&
    root.querySelector<HTMLTextAreaElement>('[aria-label="原部署草稿"]')?.value==='保留草稿' && !enabled());
  available=deploymentId;
  current=next;
  click('刷新部署');
  await until('session replacement blocks stale draft',()=>textIncludes(next) && textIncludes('当前会话已变更') && !enabled());
  if (sent.length) throw Error('unexpected submission during refresh');
  click('将草稿和附件用于当前会话');
  await until('draft explicitly transferred',enabled);
  click('添加文件');
  await until('file attached to the confirmed session',()=>textIncludes(file.name) && enabled());
  click('下发指令');
  await until('send uses the confirmed session',()=>sent.join()===next+'/保留草稿' && textIncludes('按原编号重试下发'));
  if (live) {
    const editor=()=>root.querySelector<HTMLTextAreaElement>('#harness-input')!;
    const locked=()=>editor().disabled && !!root.querySelector('#harness-deployment:disabled')
      && !!root.querySelector('#workbench-project:disabled') && !enabled();
    click('仅查询回执');
    await until('waiting for live lookup',()=>textIncludes('正在查询回执…') && queries===1);
    const buttons=Array.from(root.querySelectorAll('button'));
    for(const label of ['正在查询回执…','按原编号重试下发']) {
      if(!buttons.find(button=>button.textContent===label)?.disabled) throw Error('not locked: '+label);
    }
    if(!locked()) throw Error('target or draft changed during lookup');
    finishLookup();
    await until('missing receipt keeps original command',()=>textIncludes('暂未查到回执') && locked()
      && editor().value==='保留草稿' && textIncludes(file.name));
    click('仅查询回执');
    await until('live receipt recovers the run',()=>textIncludes('已核对的结果') && !textIncludes('仅查询回执'));
    if (queries!==2 || keys.length!==1 || textIncludes(file.name) || editor().value || editor().disabled)
      throw Error('live lookup repeated a command or failed to clear its draft');
    tree.unmount();
    return true;
  }
  click('按原编号重试下发');
  await until('denied lookup restores pending ticket without another send',()=>textIncludes('查询上次提交') && !enabled());
  if (keys.length!==2 || keys[0]!==keys[1] || root.querySelector<HTMLTextAreaElement>('#harness-input')?.value!=='保留草稿') {
    throw Error('changed command identity or draft during confirmation');
  }
  if (edited) {
    const editor = root.querySelector<HTMLTextAreaElement>('#harness-input')!;
    for (const value of ['下一条',item.promptPreview]) {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(editor,value);
      editor.dispatchEvent(new Event('input',{bubbles:true}));
      await until('new draft kept while waiting',()=>editor.value===value);
    }
  }
  click('查询上次提交');
  await until('recovered run is visible',()=>textIncludes('已核对的结果') && !textIncludes('查询上次提交'));
  if (keys.length!==2 || textIncludes(file.name)!==edited || enabled()!==edited ||
      root.querySelector<HTMLTextAreaElement>('#harness-input')?.value!==(edited ? item.promptPreview : '')) {
    throw Error('receipt must retire only the unchanged submitted draft, edited='+edited);
  }
  tree.unmount();
  return true;
}

async function inspectTimeline() {
  const tree=createRoot(root);
  const run = {id:crypto.randomUUID(),deploymentId,state:'succeeded' as const};
  const persistedAt = '2026-12-20T01:02:03Z';
  let reads=0;
  const extra:Partial<DesktopInterface>={
    readHarnessRunEvents: async(id,after)=>{
      if (id!==run.id) throw Error('wrong timeline scope');
      if (++reads===3) return {ok:false,error:'cursor_expired'};
      if (reads===4) return denied;
      if (after===2) return {ok:true,lastSeq:8,prunedThrough:2,after:2,nextAfter:6,hasMore:true,events:
        Array.from({length:4},(_,i)=>({id:crypto.randomUUID(),seq:i+3,persistedAt,type:'text.preview_delta',characters:20}))};
      return {ok:true,lastSeq:8,prunedThrough:2,after:6,previousAfter:2,nextAfter:8,hasMore:false,events:[
        {id:crypto.randomUUID(),seq:7,persistedAt,type:'tool.completed',
          nativeLog:{event:'tool.completed',seq:42,run_id:'run_'+'a'.repeat(32),duration:0.0372,error:false,tool_call_id:'call_file'},
          tool:{callId:'call_file',outcome:'succeeded',elapsedMs:37}},
        {id:crypto.randomUUID(),seq:8,persistedAt,type:'run.status_changed',state:'succeeded'}]};
    },
  };
  Object.assign(api,extra);
  tree.render(<RunTimeline run={run} labels={{succeeded:'执行结束'}} />);
  await until('timeline entry',()=>!!root.querySelector('.run-timeline summary'));
  if (reads!==0) throw Error('unexpected background event loading');
  root.querySelector<HTMLElement>('.run-timeline summary')!.click();
  await until('retained timeline tail',()=>textIncludes('call_file') && textIncludes('执行结束') && textIncludes('已过保留期'));
  root.querySelector<HTMLElement>('.run-native-log summary')!.click();
  await until('redacted original fields',()=>textIncludes('0.0372') && textIncludes('tool_call_id'));
  click('较早事件');
  await until('journal page replaces tail',()=>textIncludes('回复预览') && !textIncludes('call_file') && !textIncludes('0.0372') && textIncludes('本页没有留存'));
  click('较新事件');
  await until('expired journal cursor',()=>textIncludes('分页位置已变化') && !textIncludes('回复预览'));
  click('重新读取事件');
  await until('journal revocation',()=>textIncludes('当前账号无权查看事件') && !root.querySelector('.run-events'));
  tree.unmount();
  return true;
}

async function jumpTimeline() {
  const tree=createRoot(root);
  const run={id:crypto.randomUUID(),deploymentId,state:'succeeded' as const};
  const reads:(number|undefined)[]=[];
  const read:DesktopInterface['readHarnessRunEvents']=async(id,cursor)=>{
    if (id!==run.id) throw Error('wrong timeline scope');
    reads.push(cursor);
    if (cursor===2) return denied;
    const after=cursor??100002, lastSeq=100003, nextAfter=Math.min(after+4,lastSeq);
    return {ok:true,prunedThrough:2,after,lastSeq,nextAfter,hasMore:nextAfter<lastSeq,previousAfter:after-4,
      events:Array.from({length:nextAfter-after},(_,i)=>({id:crypto.randomUUID(),seq:after+i+1,
        persistedAt:'2026-12-20T01:02:03Z',type:'text.preview_delta',characters:20}))};
  };
  Object.assign(api,{readHarnessRunEvents:read});
  tree.render(<RunTimeline run={run} labels={{}} />);
  await until('large timeline entry',()=>!!root.querySelector('.run-timeline summary'));
  root.querySelector<HTMLElement>('.run-timeline summary')!.click();
  await until('jump by platform event number',()=>enabled('定位事件'));
  const jump=(value:string)=>{
    root.querySelector<HTMLInputElement>('.run-timeline input')!.value=value;
    click('定位事件');
  };
  for (const bad of ['2','100004','5e4','-3']) {
    jump(bad);
    await until('invalid event number',()=>!!root.querySelector('[role=alert]'));
  }
  jump('50001');
  await until('highlight the requested event',()=>!!root.querySelector('.run-events [aria-current=true]')?.textContent?.includes('#50001'));
  if (root.querySelectorAll('.run-events li').length!==4 || reads.join()!==',49998') throw Error('unexpected timeline read or row count');
  click('较新事件');
  await until('adjacent event page',()=>textIncludes('#50003') && !root.querySelector('.run-events [aria-current=true]'));
  jump('3');
  await until('access lost at jump',()=>textIncludes('当前账号无权查看事件') && !root.querySelector('.run-events'));
  if (reads.join()!==',49998,50002,2') throw Error('unexpected timeline reads');
  tree.unmount();
}

async function branchSession(reserve = false, refused = false) {
  const tree = createRoot(root);
  const reply = reserve ? '长'.repeat(8192)+'末尾' : '原回复';
  const child = crypto.randomUUID(), source = crypto.randomUUID(), file = crypto.randomUUID(), target = crypto.randomUUID();
  const current = { organizationId, id:deploymentId, projectId, sessionId, name:'Hermes', harness:'hermes' as const, canUpload:true };
  const destination = { ...current, id:target, sessionId:reserve ? child : crypto.randomUUID(), name:reserve ? 'OpenCode' : 'Hermes B',
    harness:reserve ? 'opencode' as const : 'hermes' as const, handoffMode:reserve ? 'fresh' as const : 'managed' as const };
  const sent:string[] = [];
  let ready = reserve, creations = 0, sentElsewhere = false;
  const readCapabilities = api.readSessionCapabilities;
  let acceptsFiles = !reserve;
  let delaySource = false;
  let resumeSource: (() => void) | undefined;
  const targetCapabilities: DesktopInterface['readSessionCapabilities'] = async (id,sid) => {
    const dest = id === target;
    if (!dest && delaySource) await new Promise<void>(resolve => { resumeSource = resolve; });
    if (dest && sid !== destination.sessionId && sid !== child) throw Error('wrong capability scope');
    const release: RuntimeRelease = {...fixtureRelease, harness:dest ? destination.harness : 'hermes',
      profile: dest && reserve ? 'external' : 'workspace_vm',
      integration_mode: dest && reserve ? 'external_native' : 'managed_native',
      stop_guarantee: dest && reserve ? 'logical_turn' : 'workspace_vm',
      features:{...fixtureRelease.features, files: dest && !acceptsFiles ? unknown : yes}};
    return {ok:true,capabilities:{release, deployment_revision_id:id, required_capabilities:['new_session'],
      missing:[], disabled_by_policy:dest && reserve ? ['tool_approval'] : []}};
  };
  const extra:Partial<DesktopInterface> = {
    readSessionCapabilities:targetCapabilities,
    listHarnessDeployments:async()=>({ok:true,deployments:[current,destination,{...current,id:crypto.randomUUID(),projectId:crypto.randomUUID(),name:'Foreign'}]}),
    listHarnessRuns:async(_id,_cursor,session)=>({ok:true,nextCursor:null,runs:session===sessionId
      ? [{id:source,sessionId,state:refused?'failed':'succeeded',acceptedAt:new Date().toISOString(),promptPreview:'原指令'}] : []}),
    followHarnessRun:async id=>({ok:true,run:refused && id===source
      ? {id,deploymentId,state:'failed',prompt:'原指令',recovery:{category:'continuation',canRerun:false}}
      : {id,deploymentId,state:'succeeded',prompt:'原指令',reply}}),
    readBranchInputs:async()=>({ok:true,files:[{id:file,name:'仅带入此文件',sizeBytes:9},{id:crypto.randomUUID(),name:'不带入',sizeBytes:8}]}),
    createSessionBranch:async input=>{
      if (!!input.reserveFresh!==reserve || input.deploymentId!==target || input.rootSessionId!==destination.sessionId || input.runId!==source
        || !input.includePrompt || input.fileIds.join()!==file || input.summary!=='交接') throw Error('invalid transfer');
      creations++;
      return {ok:true,sessionId:child};
    },
    readSessionBranch:async(id,sid)=>{
      if (id!==target || sid!==child) throw Error('branch scope');
      return {ok:true,branch:{sessionId:child,reservedFresh:reserve,sourceHarness:current.harness,targetHarness:destination.harness,sourceRunId:source,sourceSessionId:sessionId,sourceDeploymentId:deploymentId,
        workspaceId:projectId,createdAt:new Date().toISOString(),summary:'交接',sourcePrompt:'原指令',hasRuns:sentElsewhere,
        files:[{id:file,name:'仅带入此文件',sizeBytes:9}],target:{...destination,sessionId:child,canSubmit:ready},
        preparation:reserve ? null : {state:ready?'ready':'queued',preparation_id:child,principal_id:projectId,deployment_revision_id:source,
          runtime_instance_id:file,revision:1,diagnostic_code:null}}};
    },
    startHarnessRun:async(id,input,_key,_handles,sid,transfer,_requirements,handoff)=>{
      if (handoff!==(reserve ? source : undefined)) throw Error('missing source identity');
      sent.push([id,sid,input,transfer].join('/'));
      return denied;
    },
  };
  Object.assign(api,extra);
  tree.render(<Workbench />);
  const choose = (selector:string, id:string) => {
    const node=root.querySelector<HTMLSelectElement>(selector)!;
    node.value=id;
    node.dispatchEvent(new Event('change',{bubbles:true}));
  };
  await until('select source project',()=>!!root.querySelector('#workbench-project'));
  if (root.querySelector('#harness-deployment')) throw Error('project selection bypassed');
  choose('#workbench-project',organizationId+'/'+projectId);
  await until('select source',()=>!!root.querySelector('#harness-deployment option[value="'+deploymentId+'"]'));
  if (textIncludes('Foreign')) throw Error('foreign project target visible');
  choose('#harness-deployment',deploymentId);
  await until('branch from terminal run',()=>textIncludes('创建分支或切换 Harness'));
  const requirement = (name:string) => Array.from(root.querySelectorAll('.runtime-checks label'))
    .find(node=>node.textContent?.startsWith(name))!.querySelector('input')!;
  if (reserve) {
    await until('source accepts files',()=>enabled('添加文件'));
    requirement('工具审批').click();
    requirement('强停止').click();
    await until('requested both',()=>requirement('工具审批').checked && requirement('强停止').checked);
  }
  if (refused) {
    if (enabled('返回输入框') || enabled('继续对话') || enabled('再次执行')) throw Error('refused session offered reuse');
    click('选择交接目标');
    await until('refusal opens handoff',()=>!!root.querySelector('.branch-create'));
    click('选择交接目标');
  } else click(reserve ? '选择交接目标' : '创建分支或切换 Harness');
  await until('loaded input descriptors',()=>textIncludes('仅带入此文件'));
  if (sent.length || creations || root.querySelector('.branch-create input:checked')) throw Error('implicit handoff');
  if (root.querySelector('.branch-create')!.textContent.includes('Foreign')) throw Error('foreign project offered');
  if (reserve) {
    await until('managed source meets approval and strong stop',()=>enabled('创建并打开分支'));
    delaySource = true;
    click('刷新目标能力');
    await until('rechecking blocks reservation',()=>!!resumeSource && !enabled('创建并打开分支'));
    delaySource = false;
  }
  choose('.branch-create select',target);
  const checks = root.querySelectorAll<HTMLInputElement>('.branch-create input');
  if (reserve) {
    await until('fresh handoff selected',()=>textIncludes('预留并打开交接'));
    if (!checks[1]!.disabled || enabled('预留并打开交接')) throw Error('unsupported target allowed file or reservation');
    await until('destination blocks requirements',()=>textIncludes('目标未满足「工具审批、强停止」'));
    resumeSource!();
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    if (enabled('预留并打开交接') || !checks[1]!.disabled || !textIncludes('目标未满足「工具审批、强停止」')) {
      throw Error('late source response replaced target capabilities');
    }
    requirement('工具审批').click();
    requirement('强停止').click();
    await until('text-only handoff allowed',()=>enabled('预留并打开交接') && checks[1]!.disabled);
    acceptsFiles = true;
    click('刷新目标能力');
  }
  await until('target verified for file transfer',()=>!checks[1]!.disabled);
  const area = root.querySelector<HTMLTextAreaElement>('.branch-create textarea')!;
  if (area.value || (refused && textIncludes('将回复填入摘要'))) throw Error('unexpected source content');
  if (!refused) {
    click('将回复填入摘要');
    await until('selected reply remains editable',()=>area.value===reply && document.activeElement===area);
    if (sent.length || creations || checks[0]!.checked || checks[1]!.checked || enabled('将回复填入摘要')) {
      throw Error('quoting sent a command, attached inputs or enabled overwrite');
    }
    if (reserve && (enabled('预留并打开交接') || !textIncludes('超出 2 个字符'))) throw Error('long reply was clipped or accepted');
  }
  checks[0]!.click();
  checks[1]!.click();
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(area,'交接');
  area.dispatchEvent(new Event('input',{bubbles:true}));
  await until('edited summary',()=>area.value==='交接' && enabled(reserve ? '预留并打开交接' : '创建并打开分支'));
  if (enabled('将回复填入摘要')) throw Error('edited summary can be overwritten');
  click(reserve ? '预留并打开交接' : '创建并打开分支');
  const canSend = () => root.querySelector<HTMLButtonElement>('#harness-submit')?.disabled===false;
  if (reserve) await until('fresh session',()=>textIncludes(child) && textIncludes('Hermes → OpenCode') && !textIncludes('返回主会话'));
  else await until('pending branch',()=>textIncludes(child) && textIncludes('等待准备') && !canSend());
  if (sent.length || creations!==1 || textIncludes('不带入') || !textIncludes(source)) throw Error('branch isolation '+JSON.stringify({reserve,sent:sent.length,creations,unexpectedFile:textIncludes('不带入'),source:textIncludes(source),creator:!!root.querySelector('.branch-create')}));
  if (!reserve) { ready=true; click('刷新分支状态'); }
  await until('branch ready with editable content',()=>canSend() && root.querySelector<HTMLTextAreaElement>('#harness-input')?.value==='交接\n\n原指令');
  if (sent.length) throw Error('unexpected automatic submission');
  click('下发指令');
  await until('confirmed branch target and files',()=>sent.join()===[target,child,'交接\n\n原指令',true].join('/'));
  const refreshReady = () => Array.from(root.querySelectorAll('button')).some(b=>b.textContent==='刷新分支状态' && !b.disabled);
  await until('branch available after rejected send',refreshReady);
  const editor = root.querySelector<HTMLTextAreaElement>('#harness-input')!;
  if (!reserve) {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(editor,'本机编辑的草稿');
    editor.dispatchEvent(new Event('input',{bubbles:true}));
  }
  sentElsewhere = true;
  click('刷新分支状态');
  await until('first turn accepted by another client',()=>refreshReady() && !root.querySelector<HTMLInputElement>('.command-form label input[type="checkbox"]')?.checked);
  if (!textIncludes('此会话已有首条指令') || editor.value !== (reserve ? '' : '本机编辑的草稿') || sent.length !== 1 ||
      root.querySelector<HTMLInputElement>('.command-form label input[type="checkbox"]')?.checked !== false) {
    throw Error('stale first turn content or attachment');
  }
  sentElsewhere = false;
  if (reserve) {
    acceptsFiles = false;
    click('刷新能力');
    await until('file evidence withdrawn',()=>!enabled('添加文件') && textIncludes('此部署暂不支持文件输入'));
    if (!root.querySelector<HTMLInputElement>('.command-form label input[type="checkbox"]')?.disabled) {
      throw Error('unsupported inherited attachment allowed');
    }
  }
  tree.unmount();
  if (!reserve) {
    // Reopen the workbench with only the deployment ticket after loss of a branch receipt.
    const pendingTicket = crypto.randomUUID();
    const item = { id:crypto.randomUUID(), sessionId:child, state:'succeeded' as const,
      acceptedAt:new Date().toISOString(), promptPreview:'分支首轮' };
    for (const mode of ['draft','denied','resume','readOnly']) {
      const reopened = createRoot(root);
      const history: (string | undefined)[] = [];
      const followups: string[] = [];
      const restored: Partial<DesktopInterface> = {
        listHarnessDeployments:async()=>({ok:true,deployments:[{...destination,pendingTicket}]}),
        listHarnessRuns:async(_id,_cursor,sid)=>{
          history.push(sid);
          return {ok:true,nextCursor:null,runs:sid===child?[item]:[]};
        },
        recoverHarnessSubmission:async(id,ticket,discard)=>
          id===target && ticket===pendingTicket && !discard ? {ok:true,item} : denied,
        readSessionBranch:async(id,sid)=>{
          if (mode==='denied') return denied;
          const result = await extra.readSessionBranch!(id,sid);
          if (!result.ok) return result;
          const branch = result.branch;
          return {ok:true,branch:{...branch,hasRuns:true,target:{...branch.target,canSubmit:mode!=='readOnly'}}};
        },
        followHarnessRun:async id=>id===item.id ? {ok:true,run:{...item,deploymentId:target,reply:'分支首轮回复'}} : denied,
        startHarnessRun:async(id,input,_key,handles,sid,transfer,_requirements,handoff)=>{
          followups.push([id,sid,input,handles.length,transfer,handoff].join('/'));
          return denied;
        },
      };
      Object.assign(api,restored);
      reopened.render(<Workbench />);
      const input = () => root.querySelector<HTMLTextAreaElement>('#harness-input')!;
      const edit = (value:string) => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input(),value);
        input().dispatchEvent(new Event('input',{bubbles:true}));
      };
      await until('pending receipt on default session',()=>history[0]===destination.sessionId && textIncludes('查询上次提交'));
      if (mode==='draft') {
        edit('主会话草稿');
        await until('pending draft retained',()=>textIncludes('切换部署前请先提交') && !canSend());
      }
      click('查询上次提交');
      await until('recovered reply',()=>textIncludes('分支首轮回复') && !textIncludes('查询上次提交'));
      if (mode==='draft' || mode==='denied') {
        if (!textIncludes('历史会话只读') || history.includes(child) || canSend()) throw Error('unexpected session switch');
        click('返回当前会话');
        await until('original target preserved',()=>!input().disabled && input().value===(mode==='draft'?'主会话草稿':''));
      } else {
        if (textIncludes('历史会话只读')) throw Error('confirmed branch receipt still points at default session');
        await until('restored branch history',()=>history.at(-1)===child && textIncludes('目标会话 '+child));
        if (input().value || canSend() || followups.length) throw Error('replayed first-turn content');
        if (mode==='resume') {
          edit('下一条指令');
          await until('resumed composer ready',canSend);
          click('下发指令');
          await until('same branch without previous attachments',()=>followups.join()===[target,child,'下一条指令',0,false,''].join('/'));
        } else if (!input().disabled || canSend() || !textIncludes('当前会话暂不可下发指令')) throw Error('read-only branch accepts input');
      }
      reopened.unmount();
    }
  }
  if (reserve) {
    const stale = createRoot(root);
    let pending = false;
    Object.assign(api, {listHarnessDeployments:async()=>({ok:true,deployments:[{...destination,handoffMode:pending?'reserved':'fresh'}]})});
    stale.render(<Workbench />);
    const draft = () => root.querySelector<HTMLTextAreaElement>('#harness-input');
    const edit = (value:string) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(draft(),value);
      draft()!.dispatchEvent(new Event('input',{bubbles:true}));
    };
    await until('fresh destination',()=>draft()?.disabled===false);
    edit('旧草稿');
    await until('initial draft',canSend);
    pending=true;
    click('刷新部署');
    await until('stale draft editable but blocked',()=>textIncludes('此会话已预留') && draft()?.value==='旧草稿' && !draft()?.disabled && !canSend());
    edit('');
    await until('handoff unlocked',()=>Array.from(root.querySelectorAll('button')).some(b=>b.textContent==='打开待发送交接' && !b.disabled));
    click('打开待发送交接');
    const forwarded = () => root.querySelector<HTMLInputElement>('.command-form label input[type="checkbox"]')!;
    await until('restored but blocked after file capability withdrawal',()=>draft()?.value==='交接\n\n原指令'
      && forwarded().checked && !forwarded().disabled && !canSend()
      && !!root.querySelector('.workbench-files')?.textContent.includes('未满足「文件输入」'));
    forwarded().click();
    await until('explicit text-only fallback',()=>canSend() && forwarded().disabled && !forwarded().checked);
    acceptsFiles = true;
    click('刷新能力');
    await until('files available again without reselecting automatically',()=>!forwarded().disabled && !forwarded().checked);
    forwarded().click();
    await until('restored without submitting',()=>draft()?.value==='交接\n\n原指令' && forwarded().checked && canSend() && sent.length===1);
    stale.unmount();
  }
  Object.assign(api,{readSessionCapabilities:readCapabilities});
  return true;
}

async function reconnectInteractions() {
  const tree=createRoot(root);
  const {listQuestions,listApprovals,answerQuestion,respondApproval}=window.harniqo;
  const base={projectId,runId:crypto.randomUUID(),attemptId:crypto.randomUUID(),expiresAt:new Date(Date.now()+60_000).toISOString()};
  const approval={...base,id:crypto.randomUUID(),runtimeId,digest:'a'.repeat(64),summary:'发布报告.txt'};
  const question={...base,id:crypto.randomUUID(),questionId:crypto.randomUUID(),prompt:'填写标题',choices:[],multiple:false,takeover:false};
  let allowRead!:()=>void;
  const stalled=new Promise<void>(resolve=>{allowRead=resolve;});
  let approvals=0,answers=0,online=false,decisionReads=0,answerReads=0;
  let replaced=true;
  const later=crypto.randomUUID();
  const extra:Partial<DesktopInterface>={
    listApprovals:async()=>{
      if (!approvals) return {ok:true,items:[{...approval,delivery:'waiting'}],nextCursor:null};
      decisionReads++;
      await stalled;
      if (!online) return {ok:false,error:'business_unavailable'};
      return {ok:true,items:[{...approval,attemptId:replaced?later:approval.attemptId,
        delivery:'received',decision:'deny',decidedBy:member,decidedAt:new Date().toISOString()}],nextCursor:null};
    },
    listQuestions:async()=>{
      if (!answers) return {ok:true,items:[{...question,delivery:'waiting'}],nextCursor:null};
      answerReads++;
      await stalled;
      if (!online) return {ok:false,error:'business_unavailable'};
      return {ok:true,items:[{...question,attemptId:replaced?later:question.attemptId,
        delivery:'accepted',respondedBy:member,respondedAt:new Date().toISOString()}],nextCursor:null};
    },
    respondApproval:async()=>{approvals++;throw Error('lost receipt');},
    answerQuestion:async()=>{answers++;throw Error('lost receipt');},
  };
  Object.assign(api,extra);
  tree.render(<ProjectInteractions><QuestionInbox waiting={false}/><ToolApprovals waiting={false}/></ProjectInteractions>);
  await until('open both requests',()=>enabled('仅允许本次写入') && textIncludes(question.prompt));
  const field=root.querySelector<HTMLTextAreaElement>('[aria-label="回答内容"]')!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(field,'计划书');
  field.dispatchEvent(new Event('input',{bubbles:true}));
  await until('ready to answer',()=>enabled('提交回答'));
  click('提交回答');
  click('仅允许本次写入');
  await until('read both receipts before another decision',()=>decisionReads>0 && answerReads>0);
  if(enabled('提交回答')||enabled('仅允许本次写入')||enabled('拒绝')) throw Error('stale interaction enabled before receipt check');
  allowRead();
  await until('outage shown',()=>textIncludes('暂时无法读取问题') && textIncludes('暂时无法读取工具审批'));
  online=true;
  window.dispatchEvent(new Event('online'));
  await until('another attempt does not resolve either receipt',()=>textIncludes(later)
    && textIncludes('未确认提交结果') && textIncludes('未能确认提交结果')
    && !textIncludes('暂时无法读取问题') && !textIncludes('暂时无法读取工具审批'));
  replaced=false;
  click('刷新问题');
  click('刷新审批');
  await until('show authoritative outcomes after reconnect',()=>textIncludes('已拒绝') && textIncludes('执行端已接收决定')
    && textIncludes('平台已接收，等待执行端确认') && !textIncludes('未确认提交结果') && !textIncludes('未能确认提交结果'));
  if(approvals!==1 || answers!==1 || textIncludes('平台已接收决定。文件发布结果') || textIncludes('已保留草稿')
    || enabled('提交回答') || enabled('仅允许本次写入')) throw Error('interaction resent or incorrectly attributed');
  tree.unmount();
  Object.assign(api,{listQuestions,listApprovals,answerQuestion,respondApproval});
}

async function approveOutputs() {
  const tree = createRoot(root);
  const pending = { id: crypto.randomUUID(), runId: crypto.randomUUID(), attemptId: crypto.randomUUID(), projectId,
    runtimeId, digest: 'c'.repeat(64), expiresAt: new Date(Date.now() + 35_000).toISOString(), summary: '发布文件 测试报告.txt' };
  const decisions: string[] = [];
  let releaseDecision!: () => void;
  const pendingDecision = new Promise<void>(resolve => { releaseDecision = resolve; });
  const originalRead = window.harniqo.readHarnessRun;
  let mayStop = true;
  const extra: Partial<DesktopInterface> = {
    listHarnessDeployments: async () => ({ ok: true, deployments: [] }),
    readHarnessRun:async id=>({ok:true,run:{id,deploymentId,state:'waiting_approval',revision:2}}),
    listTasks: async () => ({ok:true, nextCursor:null, notificationsAvailable:false, unreadCount:1, items:[{
      id:pending.runId, mayStop, deploymentId, deploymentName:'报表', harness:'hermes', sessionId, projectId, revision:2,
      state:'waiting_approval', promptPreview:'发布报告', acceptedAt:new Date().toISOString(), unread:true,
    }]}),
    listQuestions: async () => ({ok:true,nextCursor:null,items:[{
      id:crypto.randomUUID(),questionId:crypto.randomUUID(),runId:pending.runId,attemptId:pending.attemptId,
      projectId,expiresAt:pending.expiresAt,prompt:'已回答的问题',choices:[],multiple:false,takeover:false,delivery:'received',
    }]}),
    listApprovals: async cursor => !cursor && !decisions.length
      ? { ok:true, nextCursor:priorSessionId, items:[
        { ...pending, runId:sessionId, id:runtimeId, summary:'另一条任务', delivery:'waiting' },
        { ...pending, id:priorSessionId, summary:'上次写入', delivery:'received', decision:'deny' },
      ] }
      : ({ ok: true, nextCursor: null, items: decisions.length === 0
      ? [{ ...pending, delivery: 'waiting' }]
      : decisions.length === 1 ? [
        { ...pending, delivery: 'accepted', decision: 'allow', decidedBy: member, decidedAt: new Date().toISOString() },
        { ...pending, id: sessionId, delivery: 'waiting' },
      ] : [
        { ...pending, id: sessionId, delivery: 'received', decision: 'allow', decidedBy: member, decidedAt: new Date().toISOString() },
        { ...pending, id: priorSessionId, delivery: 'waiting', expiresAt: new Date(Date.now() - 5000).toISOString() },
      ] }),
    respondApproval: async (id, digest, decision) => {
      if (id !== (decisions.length ? sessionId : pending.id) || digest !== pending.digest) throw Error('approval scope');
      decisions.push(decision);
      if (decision === 'deny') return { ok: false, error: 'approval_expired' };
      await pendingDecision;
      return { ok: true, commandId: crypto.randomUUID() };
    },
  };
  Object.assign(api, extra);
  tree.render(<Workbench />);
  await until('approver without deployment', () => textIncludes('另一条任务') && textIncludes(pending.runId));
  click('查看全部会话任务');
  await until('pending beside prior decisions',()=>textIncludes('查看待办') && textIncludes('上次写入') && textIncludes('已回答的问题'));
  click('查看待办');
  await until('find active approval on next page',()=>!!document.activeElement?.matches('article')
    && document.activeElement.textContent.includes('测试报告.txt'));
  if (!document.activeElement?.matches('article') || !document.activeElement.textContent.includes('仅允许本次写入')) {
    throw Error('pending navigation did not focus the current approval');
  }
  const denyButton=Array.from(root.querySelectorAll('button')).find(b=>b.textContent==='拒绝')!;
  denyButton.focus();
  click('拒绝');
  await until('conflicting decision visible', () => textIncludes('本次提交未生效，已有决定为「允许一次」')
    && textIncludes(member) && textIncludes('仅允许本次写入'));
  const previousInbox = root.querySelector('[aria-label="工具审批"]')!;
  if(document.activeElement!==previousInbox.querySelector('h3')) throw Error('approval decision lost keyboard focus');
  click('仅允许本次写入');
  await until('approval in flight', () => textIncludes('正在提交决定') && decisions.join() === 'deny,allow');
  click('刷新部署');
  await until('deployment refresh retains pending decision', () => !previousInbox.isConnected && textIncludes('正在提交决定')
    && !enabled('仅允许本次写入') && !textIncludes('执行端已接收决定'));
  releaseDecision();
  await until('native receipt and expiry', () => textIncludes('平台已接收决定') && textIncludes('执行端已接收决定') && textIncludes(member) && textIncludes('已过期'));
  if (textIncludes('仅允许本次写入') || decisions.join() !== 'deny,allow') throw Error('approval replay');
  await until('refreshed task list stays expanded', () => enabled('收起任务') && enabled('查看待办'));
  click('查看待办');
  await until('stale task cannot navigate to a completed or expired request',()=>textIncludes('仅显示当前账号有权处理的请求'));
  click('查看对应任务');
  await until('expired approval opens only its original task', () =>
    root.querySelector('[aria-label="任务详情"] h4')?.textContent?.includes(pending.runId) === true
    && enabled('取消运行') && enabled('返回原任务列表'));
  if (decisions.join() !== 'deny,allow') throw Error('opening a stale request resent a decision');
  click('返回原任务列表');
  await until('approval lookup restores tasks', () => enabled('收起任务'));
  mayStop = false;
  const invalidated: DesktopInterface['listApprovals'] = async () => ({ok:true,nextCursor:null,
    items:[{...pending,delivery:'invalidated',summary:'已失效的写入请求'}]});
  Object.assign(api,{listApprovals:invalidated});
  click('刷新审批');
  await until('invalidated approval links to task', () => textIncludes('已失效的写入请求') && enabled('查看对应任务'));
  click('查看对应任务');
  await until('read-only lookup fetched the run', () => textIncludes('下发指令') && enabled('返回原任务列表')
    && root.querySelector('[aria-label="任务详情"] h4')?.textContent?.includes(pending.runId) === true);
  if (enabled('取消运行') || enabled('仅允许本次写入')) throw Error('read-only approval lookup exposed actions');
  click('返回原任务列表');
  let revoked = false;
  let finishRead!: () => void;
  const delayedRead = new Promise<void>(resolve => { finishRead = resolve; });
  const reload: DesktopInterface['listApprovals'] = async () => {
    if (revoked) {
      await delayedRead;
      return { ok: true, nextCursor: null, items: [] };
    }
    return { ok: true, nextCursor: null, items: [
      { ...pending, delivery: 'waiting' },
      { ...pending, id: sessionId, summary:'保密附件', delivery: 'waiting' },
    ] };
  };
  Object.assign(api, { listApprovals: reload, respondApproval: async () => { revoked = true; return {ok:false, error:'access_denied'}; } });
  click('刷新审批');
  await until('two pending writes', () => textIncludes('保密附件') && enabled('拒绝'));
  click('拒绝');
  await until('project access revoked', () => textIncludes('当前账号无权审批'));
  if (textIncludes('保密附件') || textIncludes('仅允许本次写入')) throw Error('stale approval after permission loss');
  finishRead();
  tree.unmount();
  Object.assign(api,{readHarnessRun:originalRead});
  return true;
}

async function answerInputs() {
  const tree = createRoot(root);
  const first = { id: crypto.randomUUID(), questionId: crypto.randomUUID(), runId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(), projectId, expiresAt: new Date(Date.now() + 35_000).toISOString(),
    prompt: '请填写标题', choices: [], multiple: false, takeover: false, delivery: 'waiting' as const };
  const second = { ...first, id: crypto.randomUUID(), questionId: crypto.randomUUID(),
    prompt: '请选择格式', choices: ['文本','PDF'], multiple: true, takeover: true };
  const keys: string[] = [];
  // A question ID is scoped to its interaction. A retry can ask the same question.
  const retry = {...first, id:crypto.randomUUID(),attemptId:crypto.randomUUID(),prompt:'重新执行后请填写标题'};
  let current = first;
  let directory: 'online' | 'offline' | 'revoked' = 'online';
  const originalList = window.harniqo.listWorkbenchProjects;
  let releaseAnswer!: () => void;
  const pendingAnswer = new Promise<void>(resolve => { releaseAnswer = resolve; });
  const count = () => keys.length;
  const extra: Partial<DesktopInterface> = {
    listWorkbenchProjects: async cursor => directory === 'online' ? originalList(cursor)
      : {ok:false,error:directory === 'offline' ? 'business_unavailable' : 'access_denied'},
    listTasks:async()=>({ok:true,nextCursor:null,notificationsAvailable:false,unreadCount:1,items:[{
      id:first.runId, deploymentId, deploymentName:'报表', harness:'hermes', sessionId, projectId, revision:1,
      state:'waiting_input', promptPreview:'生成报告', acceptedAt:new Date().toISOString(), unread:true,
    }]}),
    listQuestions: async () => ({ ok: true, nextCursor: null, items: keys.length < 2 ? [current] :
      keys.length === 2 ? [second] : [{ ...second, delivery: 'received', respondedBy: member },
        { ...first, expiresAt: new Date(Date.now() - 1000).toISOString() }] }),
    answerQuestion: async (id, questionId, value, reason, key) => {
      if (keys.length < 2) {
        if (id !== first.id || questionId !== first.questionId || value !== '分析结果' || reason) throw Error('text scope');
      } else if (id !== second.id || questionId !== second.questionId || JSON.stringify(value) !== '["文本","PDF"]'
        || reason !== '值班交接') throw Error('takeover');
      keys.push(key);
      if (keys.length === 1) {
        await pendingAnswer;
        return { ok: false, error: 'business_unavailable' };
      }
      return { ok: true, commandId: crypto.randomUUID() };
    },
  };
  Object.assign(api, extra);
  tree.render(<Workbench />);
  const fill = (label: string, value: string) => {
    const input = root.querySelector<HTMLTextAreaElement>('textarea[aria-label="'+label+'"]')!;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,value);
    input.dispatchEvent(new Event('input',{bubbles:true}));
  };
  await until('question shown', () => textIncludes(first.prompt) && textIncludes(first.runId));
  click('查看全部会话任务');
  await until('question task visible',()=>textIncludes('查看待办'));
  click('查看待办');
  if (!document.activeElement?.matches('article') || !document.activeElement.textContent.includes(first.prompt)) {
    throw Error('pending navigation did not focus the current question');
  }
  if (enabled('提交回答')) throw Error('empty response allowed');
  fill('回答内容','分析结果');
  await until('answer enabled', () => enabled('提交回答'));
  Array.from(root.querySelectorAll('button')).find(b=>b.textContent==='提交回答')!.focus();
  click('提交回答');
  await until('answer pending', () => count() === 1 && textIncludes('正在提交回答'));
  const previousInbox = root.querySelector('[aria-label="运行提问"]');
  if(document.activeElement!==previousInbox?.querySelector('h3')) throw Error('answer lost keyboard focus');
  click('刷新部署');
  await until('in-flight submission survives deployment refresh', () => !!previousInbox && !previousInbox.isConnected
    && textIncludes('正在提交回答') && !enabled('提交回答'));
  releaseAnswer();
  await until('answer retained', () => enabled('提交回答') && textIncludes('已保留草稿')
    && root.querySelector<HTMLTextAreaElement>('[aria-label="回答内容"]')?.value === '分析结果');
  directory = 'offline';
  click('刷新部署');
  await until('refresh during outage hides project controls', () => textIncludes('部署读取失败') && !textIncludes(first.prompt));
  directory = 'online';
  click('刷新部署');
  await until('same question and unsent draft restored after reconnect', () => textIncludes(first.prompt) && enabled('提交回答')
    && root.querySelector<HTMLTextAreaElement>('[aria-label="回答内容"]')?.value === '分析结果');
  if (count() !== 1) throw Error('refresh replayed answer');
  current = retry;
  click('刷新问题');
  await until('retry question shown',()=>textIncludes(retry.attemptId));
  if (enabled('提交回答') || root.querySelector<HTMLTextAreaElement>('[aria-label="回答内容"]')?.value !== '') {
    throw Error('previous answer leaked into another Attempt');
  }
  current = first;
  click('刷新问题');
  await until('original draft restored',()=>textIncludes(first.attemptId) && enabled('提交回答')
    && root.querySelector<HTMLTextAreaElement>('[aria-label="回答内容"]')?.value === '分析结果');
  click('提交回答');
  await until('separate takeover', () => textIncludes(second.prompt) && !textIncludes(first.prompt));
  if (keys[0] !== keys[1]) throw Error('duplicate submission');
  root.querySelectorAll<HTMLInputElement>('.question-answer input').forEach(input => input.click());
  if (enabled('接管并回答')) throw Error('reason required');
  fill('接管理由','撤权前的理由');
  await until('draft before project revocation', () => enabled('接管并回答'));
  const priorChoices = root.querySelector('[aria-label="接管理由"]')!;
  click('刷新部署');
  await until('takeover choices and reason survive refresh', () => !priorChoices.isConnected && enabled('接管并回答')
    && root.querySelectorAll('.question-answer input:checked').length === 2
    && root.querySelector<HTMLTextAreaElement>('[aria-label="接管理由"]')?.value === '撤权前的理由');
  directory = 'revoked';
  click('刷新部署');
  await until('project access revoked', () => textIncludes('部署读取失败') && !textIncludes(second.prompt));
  directory = 'online';
  click('刷新部署');
  await until('question reloaded after new grant', () => textIncludes(second.prompt));
  if (enabled('接管并回答') || root.querySelector('.question-answer input:checked') ||
    root.querySelector<HTMLTextAreaElement>('[aria-label="接管理由"]')?.value !== '') throw Error('draft survived revocation');
  root.querySelectorAll<HTMLInputElement>('.question-answer input').forEach(input => input.click());
  fill('接管理由','值班交接');
  await until('takeover enabled', () => enabled('接管并回答'));
  click('接管并回答');
  await until('received and expired', () => textIncludes('执行端已接收回答') && textIncludes('已过期'));
  if (textIncludes('提交回答') || keys.length !== 3 || keys[2] === keys[0]) throw Error('expired or reused');
  let blocked = false;
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const reload: DesktopInterface['listQuestions'] = async () => {
    if (blocked) await gate;
    return {ok:true,nextCursor:null,items:[second, retry]};
  };
  Object.assign(api, {listQuestions:reload, answerQuestion:async () => {blocked = true; return {ok:false,error:'access_denied'};}});
  click('刷新问题');
  await until('two authorized questions', () => textIncludes(retry.prompt) && textIncludes('接管并回答'));
  fill('回答内容','撤权前的草稿');
  root.querySelector<HTMLInputElement>('.question-answer input')!.click();
  fill('接管理由','权限变更');
  await until('two drafts', () => enabled('接管并回答') && enabled('提交回答'));
  click('接管并回答');
  await until('answer denied', () => textIncludes('当前账号无权回答'));
  if (textIncludes(retry.prompt) || textIncludes('提交回答')) throw Error('question visible after access loss');
  resume();
  await until('new grant reloads questions', () => textIncludes(retry.prompt));
  if (enabled('提交回答') || enabled('接管并回答')
    || root.querySelector<HTMLTextAreaElement>('[aria-label="回答内容"]')?.value !== '') throw Error('old answer restored after access loss');
  Object.assign(api,{listWorkbenchProjects:originalList});
  tree.unmount();
  return true;
}

async function compareArtifacts() {
  const tree = createRoot(root);
  const before = { id:crypto.randomUUID(), runId:crypto.randomUUID(), name:'result.html', mediaType:'text/html',
    sha256:'a'.repeat(64), sizeBytes:12, publishedAt:new Date().toISOString(), attemptId:crypto.randomUUID() };
  const after = {...before,id:crypto.randomUUID(),runId:crypto.randomUUID(),sizeBytes:29,sha256:'b'.repeat(64)};
  const earlier = {...before,id:crypto.randomUUID(),name:'previous.bin'};
  const active = '<script>alert(1)</script><a href="https://example.invalid/">外链</a>';
  let revoked = false;
  let pinned: Baseline | undefined;
  const denials:string[]=[];
  const companion = {...after,id:crypto.randomUUID(),name:'summary.bin'};
  let saved = false;
  let saveError: 'download_unavailable' | 'invalid_workbench_response' | 'files_unavailable' | undefined;
  let office = false;
  let release: (()=>void) | undefined;
  let defer = false;
  const requests: string[] = [];
  const extra: Partial<DesktopInterface> = {
    listHarnessArtifacts: async id => revoked ? {ok:false,error:'access_denied'} :
      {ok:true,artifacts:id===before.runId ? [before,earlier] : [after,companion]},
    previewHarnessArtifact:async(runId,id,hash,page)=>{
      const file = id===before.id ? before : after;
      if (id !== file.id || file.runId !== runId || hash !== file.sha256 || page < 1 || page > (office ? 2 : 1)) throw Error('artifact identity');
      if (defer) await new Promise<void>(resolve=>{release=resolve;});
      if (revoked) return {ok:false,error:'access_denied'};
      if (office) return {ok:true,preview:{kind:'text',pages:2,label:'幻灯片文字',text:page===1?'':'后页数据'}};
      requests.push(id);
      return {ok:true,preview:{kind:'text',pages:1,label:'UTF-8',text:file===after ? active : '旧文本'}};
    },
    saveHarnessArtifact:async(runId,id,ref)=>{
      if (saveError) return {ok:false,error:saveError};
      saved = runId===after.runId && id===after.id && 'attemptId' in ref
        && ref.sha256===after.sha256 && ref.attemptId===after.attemptId && ref.name===after.name;
      return {ok:true,saved};
    },
  };
  Object.assign(api,extra);
  function show(runId:string) {
    tree.render(<ArtifactList onAccessLost={error=>denials.push(error)} key={runId} runId={runId} projectId={projectId} message={e=>e}
      baseline={pinned} pin={value=>{pinned=value;show(runId);}}/>);
  }
  show(before.runId);
  await until('file source',()=>textIncludes(before.sha256) && textIncludes('仅支持保存'));
  click('设为基准');
  await until('base confirmed',()=>textIncludes('比较基准') && !textIncludes('等待校验'));
  show(after.runId);
  await until('changed and removed',()=>textIncludes('已更改') && textIncludes(earlier.name) && textIncludes(after.sha256));
  if (requests.length) throw Error('previewed without click');
  click('预览');
  await until('active source rendered as plain text',()=>textIncludes(active));
  if (root.querySelector('script,iframe,a,object,embed,img')) throw Error('active markup');
  click('与基准对比');
  await until('line diff',()=>textIncludes('− 1  旧文本') && textIncludes('+ 1  '+active));
  if (requests.join()!==[after.id,before.id].join()) throw Error('wrong comparison');
  const saveButton=()=>Array.from(root.querySelectorAll<HTMLButtonElement>('.workbench-artifacts li button'))
    .find(b=>b.textContent==='保存文件')!;
  saveButton().focus();
  click('保存文件');
  await until('save complete',()=>saved && textIncludes('文件已通过校验并保存'));
  const savedRow = root.querySelector('.workbench-artifacts li [role="status"]')?.closest('li');
  if(document.activeElement!==saveButton()||!saveButton().getAttribute('aria-label')?.includes(after.name)) throw Error('save focus or file name lost');
  if (!savedRow?.textContent.includes(after.name) || savedRow.textContent.includes(companion.name)) throw Error('unscoped save receipt');
  for (const error of ['invalid_workbench_response','files_unavailable','download_unavailable'] as const) {
    saveError = error;
    saveButton().focus();
    click('保存文件');
    await until('save failed ' + error, () => textIncludes(error));
    if(document.activeElement!==root.querySelector('.workbench-artifacts h4')) throw Error('removed file lost focus');
    if (textIncludes(active) || textIncludes('旧文本') || textIncludes('文件已通过校验并保存') || textIncludes(after.sha256))
      throw Error('stale comparison after ' + error);
    saveError = undefined;
    click('刷新产物');
    await until('refresh reauthorizes both files',()=>textIncludes('已更改') && textIncludes(after.sha256));
    click('预览');
    await until('preview restored after verification',()=>textIncludes(active));
    click('与基准对比');
    await until('comparison restored after verification',()=>textIncludes('旧文本'));
  }
  click('关闭预览');
  await until('closed both previews',()=>!textIncludes(active));
  office=true;
  click('预览');
  await until('cover is not an empty file',()=>textIncludes('本页没有可预览的文字') && !textIncludes('空文件'));
  click('与基准对比');
  await until('two covers are not equal by text',()=>textIncludes('缺少可比较的文字') && textIncludes('文件内容不同') && !textIncludes('本页文字相同'));
  click('下一页');
  await until('page after cover',()=>textIncludes('后页数据') && textIncludes('2 / 2'));
  click('关闭预览');
  await until('closed office preview',()=>!textIncludes('后页数据'));
  office=false;
  defer=true;
  click('预览');
  await until('preview pending',()=>!!release && textIncludes('正在校验'));
  // A second card clears the shared baseline while this preview is pending.
  pinned=undefined;
  show(after.runId);
  await until('comparison scope changed',()=>!textIncludes('比较基准') && textIncludes(after.sha256));
  release!();
  await new Promise(resolve=>setTimeout(resolve,50));
  if (textIncludes(active) || textIncludes('关闭预览') || textIncludes('正在校验')) throw Error('late preview leaked across baseline change');
  release=undefined;
  click('预览');
  await until('second preview pending',()=>!!release);
  show(before.runId);
  await until('navigate before permission reply',()=>textIncludes(before.sha256));
  revoked=true;
  release!();
  await new Promise(resolve=>setTimeout(resolve,50));
  if (denials.length || !textIncludes(before.sha256)) throw Error('late denial cleared another run');
  defer=false;
  revoked=false;
  show(after.runId);
  await until('return after permission reply',()=>textIncludes(after.sha256));
  click('预览');
  await until('fresh preview without baseline',()=>textIncludes(active));
  revoked=true;
  click('刷新产物');
  await until('revoke clears previews',()=>denials.join()==='access_denied' && textIncludes('access_denied') && !textIncludes(active) && !textIncludes('旧文本'));
  tree.unmount();
  return true;
}

async function recoverLostRerun() {
  const tree=createRoot(root);
  const run={id:crypto.randomUUID(),deploymentId,revision:4,state:'failed' as const,recovery:{canRerun:true}};
  const nextRunId=crypto.randomUUID();
  const calls:string[]=[];
  let reads=0;
  const extra:Partial<DesktopInterface>={
    readHarnessRunUsage:async id=>{
      if(id!==run.id) throw Error('wrong run for rerun usage');
      if(++reads===2) return {ok:false,error:'business_unavailable'};
      return {ok:true,records:[],nextCursor:null,gateway:{maxRequests:3,authorizedRequests:3,
        confirmedResponses:reads===1 ? 1 : 3,maxOutputTokens:12,reservedOutputTokens:9,maxRequestTokens:4}};
    },
    rerunHarnessRun:async(id,revision,key)=>{
      calls.push(key);
      return {ok:false,error:'business_unavailable'};
    },
    readHarnessRun:async id=>{
      calls.push('read:'+id);
      return {ok:true,run:{...run,recovery:{canRerun:false,nextRunId}}};
    },
  };
  Object.assign(api,extra);
  tree.render(<RunRecoveryPanel run={run} offline={false} message={e=>e} accepted={()=>{calls.push('unexpected receipt');}}/>);
  await until('explicit repeat available',()=>textIncludes('再次执行'));
  click('再次执行');
  await until('repeat confirmation',()=>enabled('确认再次执行'));
  if (!textIncludes('原任务有 2 次模型请求尚未确认响应') || !textIncludes('仍可能产生费用'))
    throw Error('missing pending provider warning before rerun');
  click('返回');
  await until('back to source',()=>enabled('再次执行'));
  click('再次执行');
  await until('unavailable usage stays unknown',()=>enabled('确认再次执行') && textIncludes('无法核对原任务的模型响应'));
  click('返回');
  await until('back after unavailable usage',()=>enabled('再次执行'));
  click('再次执行');
  await until('fresh provider receipt',()=>enabled('确认再次执行') && reads===3);
  if (calls.length || textIncludes('尚未确认响应') || textIncludes('无法核对原任务的模型响应'))
    throw Error('stale provider warning or unsolicited rerun');
  const confirm=Array.from(root.querySelectorAll('button')).find(b=>b.textContent==='确认再次执行')!;
  confirm.click();
  confirm.click();
  await until('lost reply resolves through the source',()=>textIncludes(nextRunId) && textIncludes('已受理新运行'));
  if (calls.join()!==['rerun:'+run.id+':4','read:'+run.id].join() || textIncludes('再次执行') || textIncludes('重新确认原请求'))
    throw Error('duplicate rerun or wrong reconciliation');
  tree.unmount();
}

async function taskReconnect() {
  const tree=createRoot(root);
  const id=crypto.randomUUID();
  const task={id,deploymentId,deploymentName:'核对任务',harness:'hermes' as const,sessionId,projectId,
    acceptedAt:new Date().toISOString(),unread:false,mayStop:true,promptPreview:'核对报表第二页'};
  const cursor=crypto.randomUUID();
  let directory:'online'|'offline'|'denied'='online';
  let finished=false, detailOffline=false, reads=0, stops=0;
  const background=crypto.randomUUID();
  let completed=false, stopping=false;
  const extra:Partial<DesktopInterface>={
    listHarnessDeployments:async()=>directory==='online'?{ok:true,deployments:[]}:
      {ok:false,error:directory==='offline'?'business_unavailable':'access_denied'},
    listQuestions:async()=>({ok:true,items:[],nextCursor:null}),
    listApprovals:async()=>({ok:true,items:[],nextCursor:null}),
    listTasks:async(filter,query,after)=>{
      const searched=filter==='all' && query==='核对报表';
      const backgroundTask={...task,id:background,state:completed?'succeeded' as const:stopping?'stopping' as const:'running' as const,
        revision:completed?7:stopping?6:5,promptPreview:'汇总完成情况'};
      const items=filter==='active' && !completed ? [backgroundTask] :
        filter==='all' && query===background ? [backgroundTask] : searched ? [after===cursor ? {...task,state:finished?'cancelled' as const:'running' as const,revision:finished?4:3}
        : {...task,id:sessionId,state:'succeeded' as const,revision:2,promptPreview:'核对报表第一页'}] : [];
      return {ok:true,items,notificationsAvailable:false,nextCursor:searched&&!after?cursor:null,unreadCount:0};
    },
    readHarnessRun:async runId=>{
      if(runId===background) return {ok:true,run:{id:background,deploymentId,revision:completed?7:stopping?6:5,
        state:completed?'succeeded':stopping?'stopping':'running',...(completed?{reply:'汇总已完成'}:{message:'正在汇总'})}};
      if(runId!==id) throw Error('wrong restored task');
      reads++;
      if(detailOffline) return {ok:false,error:'business_unavailable'};
      return {ok:true,run:{id,deploymentId,revision:finished?4:3,state:finished?'cancelled':'running',
        message:finished?'执行端确认取消报表':'报表运行中'}};
    },
    stopHarnessRun:async runId=>{
      stops++;
      if (runId===background) return {ok:false,error:'business_unavailable'};
      return {ok:true,receipt:{runId,commandId:crypto.randomUUID(),state:'stopping',stopConfirmed:false}};
    },
    listHarnessArtifacts:async()=>({ok:true,artifacts:[]}),
    readHarnessRunUsage:async()=>({ok:true,records:[],nextCursor:null}),
  };
  Object.assign(api,extra);
  tree.render(<Workbench/>);
  await until('open task center',()=>enabled('查看全部会话任务'));
  click('查看全部会话任务');
  const search=()=>root.querySelector<HTMLInputElement>('[aria-label="搜索任务"]');
  await until('search tasks',()=>!!search());
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(search(),'核对报表');
  search()!.dispatchEvent(new Event('input',{bubbles:true}));
  await until('task search text',()=>search()?.value==='核对报表');
  click('搜索任务');
  await until('first page',()=>textIncludes('核对报表第一页'));
  root.querySelector<HTMLButtonElement>('.task-center .workbench-history-pages button')!.click();
  await until('second page',()=>textIncludes('核对报表第二页'));
  root.querySelector<HTMLButtonElement>('[aria-label="跨会话任务"] button')!.click();
  await until('active task',()=>textIncludes('报表运行中') && enabled('取消运行'));
  click('取消运行');
  await until('stop accepted',()=>textIncludes('取消请求已受理') && stops===1);
  directory='offline';
  click('刷新部署');
  await until('hide results while project is unavailable',()=>textIncludes('部署读取失败') && !textIncludes('报表运行中'));
  directory='online';
  finished=true;
  click('刷新部署');
  await until('restore task search, page and selection after deployment refresh',()=>search()?.value==='核对报表'
    && textIncludes('核对报表第二页') && textIncludes('执行端确认取消报表') && enabled('上一页'));
  if (textIncludes('报表运行中') || enabled('取消运行') || stops!==1) throw Error('stale task or duplicate stop');
  detailOffline=true;
  click('刷新详情');
  await until('only detail unavailable',()=>textIncludes('暂时无法访问业务接口'));
  detailOffline=false;
  const before=reads;
  window.dispatchEvent(new Event('online'));
  await until('retry failed detail even when list revision is unchanged',()=>reads>before && !textIncludes('暂时无法访问业务接口'));
  click('重置筛选');
  await until('unfiltered search',()=>search()?.value==='');
  const filter=root.querySelector<HTMLSelectElement>('[aria-label="任务筛选"]')!;
  filter.value='active';
  filter.dispatchEvent(new Event('change',{bubbles:true}));
  await until('active task',()=>textIncludes('汇总完成情况'));
  root.querySelector<HTMLButtonElement>('[aria-label="跨会话任务"] button')!.click();
  await until('selected active task',()=>textIncludes('正在汇总') && enabled('取消运行'));
  click('取消运行');
  await until('lost stop receipt',()=>enabled('重新确认取消'));
  stopping=true;
  click('刷新详情');
  await until('persisted stop observed',()=>textIncludes('正在等待执行端确认停止'));
  if (textIncludes('尚未确认服务器是否受理取消') || enabled('重新确认取消') || enabled('取消运行'))
    throw Error('persisted stop still offers duplicate cancellation');
  completed=true;
  click('刷新任务');
  await until('locate task that left the active filter',()=>enabled('查找原任务') && !textIncludes('正在汇总') && !enabled('取消运行'));
  click('查找原任务');
  await until('recover exact result by id',()=>search()?.value===background && textIncludes('汇总已完成'));
  if (textIncludes('正在等待执行端确认停止') || enabled('重新确认取消') || textIncludes('已取消'))
    throw Error('natural completion shown as cancellation');
  directory='denied';
  click('刷新部署');
  await until('project denied',()=>textIncludes('当前账号无权') && !search());
  directory='online';
  click('刷新部署');
  await until('new grant starts with no task navigation',()=>enabled('查看全部会话任务'));
  click('查看全部会话任务');
  await until('new grant has no search or old detail',()=>search()?.value==='' && !textIncludes('执行端确认取消报表'));
  if(Number(stops)!==2) throw Error('replayed stop');
  tree.unmount();
}

async function taskCenter() {
  const tree = createRoot(root);
  const first = {id:crypto.randomUUID(),deploymentId,deploymentName:'个人执行器',harness:'openclaw' as const,sessionId,projectId,revision:3,
    state:'failed' as const,promptPreview:'报表任务',acceptedAt:new Date().toISOString(),unread:true,preparationId};
  const second = {...first,id:crypto.randomUUID(),sessionId:priorSessionId,promptPreview:'旧会话任务',state:'succeeded' as const};
  const waiting = {...first,id:crypto.randomUUID(),state:'waiting_input' as const,unread:false,promptPreview:'等待补充'};
  const shared={...first,id:crypto.randomUUID(),state:'running' as const,sharedBy:member,mayStop:true,unread:false,promptPreview:'协作指令'};
  const viewer={...shared,id:crypto.randomUUID(),mayStop:false,promptPreview:'只读指令'};
  const delegated:string[]=[];
  const submitted={id:crypto.randomUUID(),runId:viewer.id,name:'项目说明.txt',sizeBytes:12,mediaType:'text/plain',
    snapshotId:crypto.randomUUID(),sha256:'f'.repeat(64)};
  const output={id:crypto.randomUUID(),runId:viewer.id,attemptId:crypto.randomUUID(),publishedAt:new Date().toISOString(),
    name:'共享结果.txt',sha256:'a'.repeat(64),sizeBytes:12,mediaType:'text/plain'};
  let canReadInputs=true, denyDetail=false, denyRead=false, showOutput=false;
  let offline = false, revoked = false;
  const markers: string[] = [];
  const cleaning: string[] = [];
  const attempts:string[]=[];
  let category:'execution_deadline'|'native_authorization'|'model_authorization'|'file_boundary'|'model_mismatch'|'model_rate_limit'='model_rate_limit';
  const diagnosticCalls:string[]=[];
  let diagnosticError:''|'diagnostic_expired'|'access_denied'='';
  let archived=false,archiveKey='',archiveAttempts=0,exportsRequested=0;
  const archiveOrg=crypto.randomUUID();
  let notify: ((project:string,run:string)=>void) | undefined;
  const opened:string[]=[];
  const preview={ticket:crypto.randomUUID(),json:'{"format":"harniqo.diagnostic.v1","execution":{"state":"failed"}}',sha256:'b'.repeat(64)};
  const reportId=crypto.randomUUID();
  let reportCleared=false,purged=false,removedInput=false,removedArtifact=false,historyCleared=false,auditCleared=false;
  const successor=crypto.randomUUID();
  const prep = {preparation_id:preparationId,principal_id:member,runtime_instance_id:runtimeId,
    deployment_revision_id:crypto.randomUUID(),revision:4,state:'ready' as const,diagnostic_code:null};
  const extra: Partial<DesktopInterface> = {
    listHarnessDeployments:async()=>({ok:true,deployments:[]}),
    listQuestions:async()=>({ok:true,items:[],nextCursor:null}),
    listApprovals:async()=>({ok:true,items:[],nextCursor:null}),
    onTaskNotice: listener => {
      notify = listener;
      return () => { notify = undefined; };
    },
    exportTaskData:async(id,key)=>{
      if(id!==second.id||key!==archiveKey) throw Error('unexpected export');
      exportsRequested++;
      if(exportsRequested===1) return {ok:true,saved:false};
      if(exportsRequested===2) return {ok:true,saved:true,prunedRuns:1,sha256:'f'.repeat(64)};
      if(exportsRequested===3) return {ok:false,error:'disposition_changed'};
      offline=true;
      return {ok:false,error:'access_denied'};
    },
    taskDisposition:async(id,key,body)=>{
      if(id!==second.id) throw Error('unexpected archive target');
      const blocked=body.scope==='session';
      const confirmation='c'.repeat(64);
      if(body.action==='preview') archiveKey=key;
      else {
        const token=body.action==='delete_inputs'?'d'.repeat(64):body.action==='delete_artifacts'?'e'.repeat(64):
          body.action==='delete_reports'?'0'.repeat(64):body.action==='delete_history'?'a'.repeat(64):body.action==='delete_audit'?'f'.repeat(64):
          body.action==='delete_traces'?'b'.repeat(64):confirmation;
        if(key!==archiveKey||body.confirmation!==token||blocked)
          throw Error('wrong disposition confirmation');
        if(body.action==='delete_inputs') removedInput=true;
        else if(body.action==='delete_artifacts') removedArtifact=true;
        else if(body.action==='delete_traces') purged=true;
        else if(body.action==='delete_reports') reportCleared=true;
        else if(body.action==='delete_history') historyCleared=true;
        else if(body.action==='delete_audit') auditCleared=true;
        else {
          archived=body.action==='archive';
          if(++archiveAttempts===1) throw Error('lost receipt');
        }
      }
      const empty={total:0,linked:0,within_retention:0,retain_until:null};
      return {ok:true,organization_id:archiveOrg,project_id:projectId,run_id:id,session_id:second.sessionId,
        ...(!blocked&&!reportCleared?{reports_confirmation:'0'.repeat(64),
          report_selection:[{kind:'experiment' as const,id:reportId,runs:180,reviews:9}]}:{}),
        ...(!removedInput&&!blocked?{inputs_confirmation:'d'.repeat(64)}:{}),
        ...(!removedArtifact&&!blocked?{artifacts_confirmation:'e'.repeat(64)}:{}),
        ...(removedInput?{file_removals:{pending:1,deleted:removedArtifact?1:0}}:{}),
        ...(purged&&!blocked&&!historyCleared?{history_confirmation:'a'.repeat(64)}:{}),
        ...(!blocked&&!auditCleared?{audit_confirmation:'f'.repeat(64)}:{}),
        ...(!purged&&!blocked&&body.action==='preview'?{trace_confirmation:'b'.repeat(64)}:{}),
        scope:body.scope,confirmation,committed:body.action==='preview'?null:{action:body.action,changed:1},
        runs:blocked?2:1,archived:archived?1:0,active_runs:0,uncertain_runs:blocked?1:0,pending_writers:0,
        unsettled_runs:0,managed_instances:0,branches:1,effective:{hold:false,
          days:{inputs:7,history:90,traces:1,artifacts:8,reports:7,audit:30}},
        categories:{inputs:{...empty,total:removedInput?0:1},history:purged&&!blocked?{...empty,total:historyCleared?0:1}:{...empty,total:blocked?2:1,linked:1,within_retention:1,retain_until:'2027-03-01T00:00:00Z'},
          traces:{...empty,total:purged?0:1},artifacts:{...empty,total:removedArtifact?0:1},reports:{...empty,total:reportCleared?0:1},audit:{...empty,total:auditCleared?0:1}}};
    },
    runDiagnostic:async request=>{
      if(request.runId!==first.id || (request.action!=='preview'&&request.ticket!==preview.ticket)) throw Error('wrong diagnostic scope');
      diagnosticCalls.push(request.action);
      if(request.action==='preview') return {ok:true,preview};
      if(request.action==='save'&&diagnosticError) {
        if(diagnosticError==='access_denied') offline=true;
        return {ok:false,error:diagnosticError};
      }
      return {ok:true,saved:request.action==='save'&&diagnosticCalls.filter(x=>x==='save').length===2};
    },
    listTasks:async(filter,text)=>{
      if (revoked) return {ok:false,error:'access_denied'};
      if (offline) return {ok:false,error:'business_unavailable'};
      if (text===second.id) {
        opened.push(text);
        return {ok:true,items:[{...viewer,promptPreview:'只读指令提到 '+text},second],
          notificationsAvailable:true,nextCursor:null,unreadCount:2};
      }
      const items = [first,second,waiting,shared,viewer].filter(t=>((t.id===second.id&&archived)===(filter==='archived'))&&(text.startsWith('session:') ? text==='session:'+t.sessionId : t.promptPreview.includes(text)) && (filter!=='attention'||t.state==='failed'));
      return {ok:true,items,notificationsAvailable:false,nextCursor:null,unreadCount:2-markers.length};
    },
    markTaskRead:async(id,revision)=>{
      if (denyRead) { offline=true; return {ok:false,error:'history_not_found'}; }
      if (id!==first.id || revision!==3) throw Error('wrong task');
      first.unread=false;
      markers.push(id);
      return {ok:true,revision};
    },
    stopHarnessRun:async(id,revision,key,reason)=>{
      if(id!==shared.id || revision!==3 || !key || !reason) throw Error('invalid delegated stop');
      delegated.push(reason);
      return {ok:true,receipt:{runId:id,commandId:key,state:'stopping',stopConfirmed:false}};
    },
    readHarnessRun:async id=>denyDetail && id===viewer.id ? (offline=true,{ok:false,error:'access_denied'}) :
      id===shared.id || id===viewer.id ? {ok:true,run:{id,deploymentId,state:'running',revision:3}}
      : id===second.id ? {ok:true,run:{id,deploymentId,state:'succeeded',...(historyCleared?{historyRemoved:true,prompt:'〔运行历史已清理〕'}:{reply:'旧会话真实结果字段'})}}
      : {ok:true,run:{id,deploymentId,state:'failed',revision:3,message:'任务失败原因',
        recovery:{canRerun:true,category,...(attempts.length===1 && {rerunUnconfirmed:true})}}},
    rerunHarnessRun:async (id,revision,key)=>{
      if (id!==first.id || revision!==3 || key!=='rerun:'+first.id+':3') throw Error('wrong retry');
      attempts.push(key);
      if (attempts.length===1) return {ok:false,error:'business_unavailable'};
      return {ok:true,runId:successor,acceptedAt:new Date().toISOString()};
    },
    listHarnessInputs:async id=>canReadInputs?{ok:true,files:id===viewer.id?[submitted]:[]}:{ok:false,error:'access_denied'},
    previewHarnessArtifact:async(id,file,sha,page,ref)=>{
      if(id!==viewer.id || file!==submitted.id || sha!==submitted.sha256 || page!==1 ||
        ref?.snapshotId!==submitted.snapshotId || ref.sha256!==sha) throw Error('input mismatch');
      return {ok:true,preview:{kind:'text',pages:1,label:'UTF-8',text:'附件只读内容'}};
    },
    saveHarnessArtifact:async(id,file,ref)=>{
      if(id===viewer.id&&file===output.id) {offline=true;return {ok:false,error:'access_denied'};}
      return {ok:true,saved:id===viewer.id&&file===submitted.id&&'snapshotId' in ref&&ref.snapshotId===submitted.snapshotId};
    },
    listHarnessArtifacts:async id=>({ok:true,artifacts:showOutput&&id===viewer.id?[output]:[]}),
    readHarnessRunUsage:async()=>({ok:true,records:[],nextCursor:null}),
    readDeploymentPreparation:async()=>({ok:true,preparation:cleaning.length ? {...prep,state:'cleaned',revision:5} : prep}),
    changeDeploymentPreparation:async(pid,did,id,action,revision,key)=>{
      if (pid!==projectId || did!==deploymentId || id!==preparationId || action!=='cleanup' || revision!==4) throw Error('cleanup scope');
      cleaning.push(key);
      return {ok:true,preparation:{...prep,state:'cleaned',revision:5}};
    },
  };
  Object.assign(api,extra);
  tree.render(<Workbench/>);
  await until('unread across sessions',()=>textIncludes('2 条未读'));
  if (!notify) throw Error('missing task notification navigation');
  notify(crypto.randomUUID(),second.id);
  await new Promise(resolve=>setTimeout(resolve,25));
  if (opened.length || textIncludes('旧会话任务')) throw Error('foreign project notice opened');
  click('查看全部会话任务');
  await until('system notifications denied',()=>textIncludes('系统通知不可用') && textIncludes('旧会话任务'));
  const choose = (name:string) => Array.from(root.querySelectorAll('button')).find(node=>node.textContent?.includes(name))!.click();
  const searchBox=()=>root.querySelector<HTMLInputElement>('[aria-label="搜索任务"]')!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(searchBox(),'暂未提交的搜索条件');
  searchBox().dispatchEvent(new Event('input',{bubbles:true}));
  notify(projectId,second.id);
  await until('click opens authorized exact run',()=>textIncludes('旧会话真实结果字段')
    && !textIncludes('只读指令') && document.activeElement?.getAttribute('aria-label')==='任务中心');
  if (opened.join()!==second.id || markers.length || attempts.length) throw Error('unexpected notification side effect');
  click('返回原任务列表');
  await until('notification return preserves search draft',()=>textIncludes('只读指令')
    && !textIncludes('旧会话真实结果字段') && searchBox().value==='暂未提交的搜索条件');
  revoked=true;
  notify(projectId,second.id);
  await until('revoked notice cannot reopen cached result',()=>textIncludes('当前账号无权')
    && !textIncludes('旧会话任务') && !root.querySelector('[aria-label="任务详情"]'));
  revoked=false;
  click('返回原任务列表');
  await until('return after revoked notice',()=>textIncludes('只读指令'));
  click('重置筛选');
  choose('只读指令');
  await until('shared task',()=>textIncludes('项目共享 · 提交人') && textIncludes('下发指令'));
  if(textIncludes('代停运行') || textIncludes('取消运行') || textIncludes('会话数据 · 导出、归档与清理')) throw Error('unexpected shared action');
  Array.from(root.querySelectorAll<HTMLElement>('[aria-label="任务详情"] summary')).find(node=>node.textContent==='查看输入附件')!.click();
  await until('bound input visible',()=>textIncludes(submitted.name) && textIncludes(submitted.snapshotId));
  if(textIncludes('设为基准')) throw Error('input treated as output');
  click('预览');
  await until('read-only input preview',()=>textIncludes('附件只读内容'));
  click('保存文件');
  await until('input saved',()=>textIncludes('文件已通过校验并保存'));
  canReadInputs=false;
  offline=true;
  click('刷新附件');
  const cleared=()=>textIncludes('连接中断') && textIncludes('当前账号无权') &&
    !textIncludes('只读指令') && !textIncludes('项目共享 · 提交人') && !textIncludes('2 条未读') &&
    !textIncludes('附件只读内容') && !textIncludes(submitted.name) && !textIncludes(output.name) &&
    !root.querySelector('[aria-label="任务详情"]');
  await until('denied attachment clears the entire cached task while offline',cleared);
  offline=false;
  canReadInputs=true;
  showOutput=true;
  click('重新连接任务中心');
  await until('authorized task available for reopen',()=>textIncludes('只读指令'));
  choose('只读指令');
  await until('shared output after reopen',()=>textIncludes(output.name) && enabled('保存文件'));
  const usage=extra.readHarnessRunUsage!;
  Object.assign(api,{readHarnessRunUsage:async(id:string)=>id===viewer.id?denied:usage(id)});
  offline=true;
  root.querySelector<HTMLElement>('[aria-label="任务详情"] .run-usage summary')!.click();
  await until('usage denial drops cached shared task and output before directory reconnect',cleared);
  Object.assign(api,{readHarnessRunUsage:usage});
  offline=false;
  click('重新连接任务中心');
  await until('shared task restored after permission check',()=>textIncludes('只读指令'));
  choose('只读指令');
  await until('output after usage denial',()=>textIncludes(output.name) && enabled('保存文件'));
  click('保存文件');
  await until('denied download discards the reopened task and file controls',cleared);
  offline=false;
  click('重新连接任务中心');
  await until('authorized task reloaded',()=>textIncludes('只读指令'));
  choose('只读指令');
  await until('fresh shared detail',()=>textIncludes('项目共享 · 提交人') && enabled('刷新详情'));
  denyDetail=true;
  click('刷新详情');
  await until('denied detail clears cached task summaries before offline refresh',()=>textIncludes('连接中断')
    && !textIncludes('只读指令') && !textIncludes('项目共享 · 提交人') && !textIncludes('2 条未读'));
  denyDetail=false;
  offline=false;
  click('重新连接任务中心');
  await until('granted again',()=>textIncludes('只读指令') && !root.querySelector('[aria-label="任务详情"]'));
  denyRead=true;
  click('标为已读');
  await until('denied read receipt discards cached page',()=>textIncludes('连接中断') && !textIncludes('报表任务') && !textIncludes('2 条未读'));
  denyRead=false;
  offline=false;
  click('重新连接任务中心');
  await until('reloaded current grants',()=>textIncludes('协作指令') && textIncludes('2 条未读'));
  choose('协作指令');
  await until('maintainer stop',()=>textIncludes('代停运行'));
  const reason=root.querySelector<HTMLInputElement>('input[name=reason]')!;
  reason.value='  ';
  click('代停运行');
  if (reason.validity.valid || delegated.length) throw Error('empty reason');
  reason.value='维护窗口';
  reason.dispatchEvent(new Event('input',{bubbles:true}));
  click('代停运行');
  await until('delegated receipt',()=>delegated.join()==='维护窗口' && textIncludes('执行端确认前'));
  click('查看同一会话');
  await until('same session only',()=>textIncludes('协作指令') && !textIncludes('旧会话任务'));
  click('重置筛选');
  await until('all sessions visible again',()=>textIncludes('旧会话任务'));
  click('查看待办');
  await until('unavailable request points to run',()=>textIncludes(waiting.id) && textIncludes('仅显示当前账号有权处理的请求'));
  choose('旧会话任务');
  await until('read from old session',()=>textIncludes('旧会话真实结果字段') && textIncludes(priorSessionId));
  click('会话数据 · 导出、归档与清理');
  await until('unresolved workspace',()=>textIncludes('暂不能归档')&&textIncludes('90 天'));
  if(textIncludes('删除到期轨迹')||textIncludes('确认归档')||archiveAttempts||exportsRequested) throw Error('unexpected archive action');
  if(!textIncludes('敏感业务数据')) throw Error('missing private data warning');
  click('导出会话数据包');
  await until('cancel archive picker',()=>textIncludes('已取消保存'));
  click('导出会话数据包');
  await until('archive integrity feedback',()=>textIncludes('早期轨迹已裁剪')&&textIncludes('f'.repeat(64)));
  click('导出会话数据包');
  await until('changed preview cleared',()=>textIncludes('权限或数据范围已变化')&&!textIncludes('导出会话数据包'));
  click('会话数据 · 导出、归档与清理');
  await until('fresh export preview',()=>textIncludes('导出会话数据包'));
  click('导出会话数据包');
  await until('revocation during export drops task page even offline',()=>textIncludes('连接中断')
    && !textIncludes('旧会话真实结果字段') && !textIncludes('旧会话任务') && !textIncludes('导出会话数据包'));
  offline=false;
  click('重新连接任务中心');
  await until('list after restored grant',()=>textIncludes('旧会话任务'));
  choose('旧会话任务');
  await until('reopen after restored grant',()=>textIncludes('旧会话真实结果字段'));
  click('任务数据 · 导出、归档与清理');
  await until('report action',()=>textIncludes('清理到期报告…'));
  click('清理到期报告…');
  await until('report scope',()=>textIncludes(reportId)&&textIncludes('180 条任务，9 条标注')&&textIncludes('所有成员'));
  click('取消删除');
  await until('cancel report removal',()=>!textIncludes('确认清理 1 份报告'));
  if(reportCleared) throw Error('unconfirmed report deletion');
  click('清理到期报告…');
  await until('confirm report count',()=>textIncludes('确认清理 1 份报告'));
  click('确认清理 1 份报告');
  await until('report receipt',()=>reportCleared&&textIncludes('已清理 1 份报告及其人工标注'));
  choose('旧会话任务');
  await until('reopen after report',()=>textIncludes('任务数据 · 导出、归档与清理'));
  click('任务数据 · 导出、归档与清理');
  await until('file consent available',()=>textIncludes('清理到期输入文件…'));
  click('清理到期输入文件…');
  await until('input loss warning',()=>textIncludes('原输入快照将无法再用于重跑'));
  click('取消删除');
  await until('cancel input removal',()=>!textIncludes('原输入快照将无法再用于重跑'));
  if(removedInput||removedArtifact) throw Error('removed files without consent');
  click('清理到期输入文件…');
  await until('confirm input',()=>textIncludes('确认移除 1 个输入文件'));
  click('确认移除 1 个输入文件');
  await until('pending ack',()=>removedInput&&!removedArtifact&&textIncludes('当前范围待回收 1 个'));
  choose('旧会话任务');
  await until('reopen for artifact',()=>textIncludes('任务数据 · 导出、归档与清理'));
  click('任务数据 · 导出、归档与清理');
  await until('read ack',()=>textIncludes('对象存储回执')&&textIncludes('清理到期产物…'));
  click('清理到期产物…');
  await until('download warning',()=>textIncludes('立即停止提供预览和下载'));
  click('确认移除 1 个产物');
  await until('artifact submitted',()=>removedArtifact&&textIncludes('存储已确认删除 1 个'));
  choose('旧会话任务');
  await until('reopen after artifact',()=>textIncludes('任务数据 · 导出、归档与清理'));
  click('任务数据 · 导出、归档与清理');
  await until('trace consent available',()=>textIncludes('删除到期轨迹…'));
  click('删除到期轨迹…');
  await until('irreversible warning',()=>textIncludes('此操作不可撤销'));
  click('取消删除');
  await until('cancel trace deletion',()=>!textIncludes('此操作不可撤销'));
  if(purged) throw Error('deleted without consent');
  click('删除到期轨迹…');
  await until('confirm trace count',()=>textIncludes('确认删除 1 条任务的轨迹'));
  click('确认删除 1 条任务的轨迹');
  await until('trace receipt',()=>purged&&textIncludes('指令和最终回复已保留'));
  choose('旧会话任务');
  await until('reopen task',()=>textIncludes('任务数据 · 导出、归档与清理'));
  click('任务数据 · 导出、归档与清理');
  await until('history available',()=>textIncludes('清理到期运行历史…'));
  click('清理到期运行历史…');
  await until('warn about history',()=>textIncludes('清理后不能重跑或创建分支'));
  click('取消删除');
  await until('cancel history',()=>!textIncludes('清理后不能重跑或创建分支'));
  if(historyCleared) throw Error('history removed without confirmation');
  click('清理到期运行历史…');
  await until('history confirmation',()=>textIncludes('确认清理 1 条运行历史'));
  click('确认清理 1 条运行历史');
  await until('history receipt',()=>historyCleared&&textIncludes('已清理 1 条任务的指令与回复'));
  choose('旧会话任务');
  await until('removed history',()=>textIncludes('〔运行历史已清理〕')&&!textIncludes('旧会话真实结果字段'));
  click('任务数据 · 导出、归档与清理');
  await until('audit available',()=>textIncludes('清理到期审批与澄清审计…'));
  click('清理到期审批与澄清审计…');
  await until('audit confirmation',()=>textIncludes('确认清理 1 条审批与澄清审计'));
  click('确认清理 1 条审批与澄清审计');
  await until('audit receipt',()=>auditCleared&&textIncludes('已清理 1 条审批与澄清审计记录'));
  choose('旧会话任务');
  await until('reopen after audit',()=>textIncludes('任务数据 · 导出、归档与清理'));
  click('任务数据 · 导出、归档与清理');
  await until('personal archive confirmation',()=>textIncludes('确认归档 1 条任务'));
  click('确认归档 1 条任务');
  await until('lost receipt',()=>textIncludes('重试原请求'));
  click('重试原请求');
  await until('archived row removed',()=>textIncludes('已归档 1 条任务')&&!textIncludes('旧会话任务'));
  const archiveFilter=root.querySelector<HTMLSelectElement>('[aria-label="任务筛选"]')!;
  archiveFilter.value='archived';
  archiveFilter.dispatchEvent(new Event('change',{bubbles:true}));
  await until('archived row',()=>textIncludes('旧会话任务')&&!textIncludes('报表任务'));
  choose('旧会话任务');
  await until('archived details',()=>textIncludes('任务数据 · 导出、归档与清理'));
  click('任务数据 · 导出、归档与清理');
  await until('show restore',()=>textIncludes('恢复 1 条任务'));
  click('恢复 1 条任务');
  await until('restore confirmation',()=>textIncludes('已恢复 1 条任务')&&!textIncludes('旧会话任务'));
  click('重置筛选');
  await until('restored list',()=>textIncludes('旧会话任务')&&textIncludes('报表任务'));
  const search = root.querySelector<HTMLInputElement>('input[aria-label="搜索任务"]')!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(search,'报表');
  search.dispatchEvent(new Event('input',{bubbles:true}));
  await new Promise(resolve=>setTimeout(resolve,20));
  click('搜索任务');
  await until('task search',()=>textIncludes('报表任务') && !textIncludes('旧会话任务'));
  click('重置筛选');
  await until('tasks reset',()=>textIncludes('旧会话任务'));
  const select=root.querySelector<HTMLSelectElement>('[aria-label="任务筛选"]')!;
  select.value='attention';
  select.dispatchEvent(new Event('change',{bubbles:true}));
  await until('task filter',()=>textIncludes('报表任务') && !textIncludes('旧会话任务'));
  click('标为已读');
  await until('mark revision read',()=>textIncludes('1 条未读') && markers.length===1);
  click('重置筛选');
  await until('both tasks available for diagnostic scope check',()=>textIncludes('旧会话任务')&&textIncludes('报表任务'));
  choose('报表任务');
  await until('inspect failed task',()=>textIncludes('任务失败原因') && textIncludes('清理实例'));
  click('清理实例');
  await until('explicit confirmation',()=>textIncludes('确认清理实例'));
  if (cleaning.length) throw Error('early cleanup');
  click('确认清理实例');
  await until('cleanup acknowledged',()=>textIncludes('清理完成') && cleaning.length===1);
  await until('typed failure',()=>textIncludes('模型请求受到限流'));
  for (const [reason,notice] of [
    ['native_authorization','原生服务拒绝了连接器的身份凭据'],
    ['model_authorization','模型请求未获授权'],
    ['execution_deadline','在同一会话继续下发可能需要等待最多 5 分钟'],
    ['model_mismatch','原生会话或回复中的模型'],
    ['file_boundary','文件权限或工作目录与部署配置不符'],
    ['model_rate_limit','模型请求受到限流'],
  ] as const) {
    category=reason;
    click('刷新诊断');
    await until(reason,()=>textIncludes(notice) && enabled('刷新诊断'));
  }
  if(attempts.length || diagnosticCalls.length) throw Error('diagnostic refresh caused a write');
  click('预览脱敏诊断包');
  await until('diagnostic preview',()=>textIncludes(preview.sha256)&&root.querySelector('.run-diagnostic pre')?.textContent===preview.json);
  if(diagnosticCalls.join()!=='preview') throw Error('unexpected diagnostic save');
  click('保存诊断包到本机');
  await until('cancel save retains preview',()=>textIncludes('已取消保存')&&textIncludes(preview.sha256));
  click('保存诊断包到本机');
  await until('save clears preview',()=>textIncludes('诊断包已保存到本机')&&!textIncludes(preview.sha256));
  click('预览脱敏诊断包');
  await until('review again',()=>textIncludes(preview.sha256));
  click('关闭预览');
  await until('discard local diagnostic',()=>!textIncludes(preview.sha256)&&diagnosticCalls.at(-1)==='discard');
  click('预览脱敏诊断包');
  await until('preview before changing task',()=>textIncludes(preview.sha256));
  choose('旧会话任务');
  await until('switch clears diagnostic',()=>!textIncludes(preview.sha256)&&diagnosticCalls.join()==='preview,save,save,preview,discard,preview,discard');
  choose('报表任务');
  await until('task restored',()=>textIncludes('模型请求受到限流'));
  diagnosticError='diagnostic_expired';
  click('预览脱敏诊断包');
  await until('preview before cleanup',()=>textIncludes(preview.sha256));
  click('保存诊断包到本机');
  await until('cleanup invalidates preview only',()=>!textIncludes(preview.sha256)
    && textIncludes('重新预览诊断包') && textIncludes('模型请求受到限流'));
  diagnosticError='access_denied';
  click('预览脱敏诊断包');
  await until('preview before revocation',()=>textIncludes(preview.sha256));
  click('保存诊断包到本机');
  await until('denied diagnostic clears task before offline refresh',()=>textIncludes('连接中断')
    && !textIncludes('报表任务') && !textIncludes('模型请求受到限流') && !textIncludes(preview.sha256));
  diagnosticError='';
  offline=false;
  click('重新连接任务中心');
  await until('task available after regrant',()=>textIncludes('报表任务'));
  choose('报表任务');
  await until('detail available after regrant',()=>textIncludes('模型请求受到限流'));
  click('再次执行');
  await until('warn about external effects',()=>enabled('确认再次执行') && textIncludes('可能重复写入') && textIncludes('无受管网关记录'));
  if (attempts.length) throw Error('unconfirmed rerun');
  click('确认再次执行');
  await until('ambiguous receipt',()=>textIncludes('提交回执未确认') && textIncludes('重新确认原请求'));
  if (attempts.slice().length!==1) throw Error('automatically repeated');
  choose('只读指令');
  await until('unconfirmed action stays with its source',()=>textIncludes('项目共享 · 提交人') && !textIncludes('重新确认原请求'));
  choose('报表任务');
  await until('reopen unconfirmed retry without posting it',()=>textIncludes('重新确认原请求') && textIncludes('可能重复写入'));
  if (attempts.slice().length!==1) throw Error('reopened task posted automatically');
  click('重新确认原请求');
  await until('new logical run',()=>textIncludes(successor));
  if (attempts.slice().length!==2 || attempts[0]!==attempts[1]) throw Error('changed rerun key');
  offline=true;
  click('刷新任务');
  await until('last known state',()=>textIncludes('仅显示上次同步状态') && textIncludes('报表任务'));
  offline=false;
  window.dispatchEvent(new Event('online'));
  await until('online refresh',()=>!textIncludes('连接中断') && textIncludes('报表任务'));
  revoked=true;
  click('刷新任务');
  await until('no revoked data',()=>textIncludes('当前账号无权') && !textIncludes('报表任务') && !textIncludes('任务失败原因'));
  tree.unmount();
  if (notify !== undefined) throw Error('task notification listener survived logout');
  return true;
}

async function configureComparison() {
  const tree=createRoot(root);
  const current={sessionId,id:deploymentId,projectId,name:'A',canUpload:true,harness:'hermes' as const};
  const other={sessionId:crypto.randomUUID(),id:crypto.randomUUID(),projectId,name:'B',harness:'octop' as const};
  const fill=(field:HTMLInputElement|HTMLTextAreaElement,value:string)=>{
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field),'value')!.set!.call(field,value);
    field.dispatchEvent(new Event('input',{bubbles:true}));
  };
  const keys:string[]=[];
  let plan:ReturnType<typeof comparisonPlan>;
  let started=false,cancelled=false,offline=true,revoked=false,missing=false;
  let streaming=true;
  let missingModel=true;
  const reads:string[]=[];
  const commands:string[]=[],startKeys:string[]=[];
  let interruptRead=false,changedSnapshot=false,invalidSummary=true;
  let delayPage=false,missingPage=false,pruned=false;
  let releasePage:(()=>void)|undefined;
  let approving=false,asking=false;
  let resumeLookup:(()=>void)|undefined;
  let failLookup=false;
  let holdLookup=true;
  let delegate=false,delegatedReason='';
  let canReview=false,canPublish=false;
  const publishedRoots:string[]=[],publicationKeys:string[]=[];
  const reviewKeys:string[]=[];
  let record:import('@harniqo/client/runtime').ComparisonReview|undefined;
  const peer=crypto.randomUUID();
  const run=crypto.randomUUID();
  const id=crypto.randomUUID();
  const copyId=crypto.randomUUID(),rerunId=crypto.randomUUID();
  const failedAttempt=crypto.randomUUID();
  const savedRuns:string[]=[];
  const rerunTicket=crypto.randomUUID();
  let rerunPosts=0,rerunReads=0;
  let pinned=false,shortfall=true,denyFirstStart=true;
  let readyPeers:number|null=0;
  let holdPreview=false,returnPreview:(()=>void)|undefined;
  let stopped=false,delayMetrics=false;
  let settled=false;
  let releaseMetrics:(()=>void)|undefined;
  const question={id:crypto.randomUUID(),questionId:crypto.randomUUID(),runId:run,attemptId:runtimeId,
    projectId,expiresAt:new Date(Date.now()+60000).toISOString(),choices:[],multiple:false,takeover:false,delivery:'waiting' as const};
  const write={id:crypto.randomUUID(),runId:run,attemptId:runtimeId,projectId,runtimeId,
    digest:'b'.repeat(64),expiresAt:question.expiresAt,summary:'发布文件 report.txt',delivery:'waiting' as const};
  const decisions:string[]=[];
  const extra:Partial<DesktopInterface>={
    listApprovals:async()=>({ok:true,nextCursor:null,items:[
      {...write,id:member,attemptId:sessionId},
      decisions.length?{...write,delivery:'accepted',decision:'deny'}:write,
    ]}),
    respondApproval:async (request,digest,decision)=>{
      decisions.push([request,digest,decision].join('/'));
      return {ok:true,commandId:crypto.randomUUID()};
    },
    listQuestions:async cursor=>{
      if(cursor===question.id && failLookup) {
        failLookup=false;
        return {ok:false,error:'interrupted'};
      }
      if(cursor===question.id && holdLookup) await new Promise<void>(resolve=>{resumeLookup=resolve;});
      return cursor===question.id
        ? {ok:true,nextCursor:null,items:[{...question,prompt:'当前候选的新问题'}]}
        : {ok:true,nextCursor:question.id,items:[{...question,id:priorSessionId,questionId:member,attemptId:sessionId,prompt:'上一次尝试的问题'}]};
    },
    listHarnessArtifacts:async runId=>({ok:true,artifacts:[{
      id:runId,runId,name:'report.txt',attemptId:runId===peer?failedAttempt:runtimeId,mediaType:'text/plain',
      sha256:plan.input_sha256,sizeBytes:12,publishedAt:new Date().toISOString(),
    }]}),
    saveHarnessArtifact:async(runId,fileId)=>{
      savedRuns.push(runId);
      return {ok:true,saved:runId===fileId && (runId===peer || runId===run)};
    },
    comparison:async(context,action)=>{
      if(action.action==='availability') {
        if(readyPeers===null) return {ok:false,error:'business_unavailable'};
        return {ok:true,availability:{organization_id:member,project_id:projectId,platform_epoch:runtimeId,items:[
          {session_id:plan.candidates[0]!.session_id,mode:'managed'},
          {session_id:plan.candidates[1]!.session_id,mode:'dedicated',ready:readyPeers,files_ready:0},
        ]}};
      }
      if(action.action==='command') {
        commands.push(action.body.action);
        if(action.body.action==='start') startKeys.push(action.key);
      }
      if(action.action==='read'){
        reads.push(context+'/'+action.id);
        if(interruptRead) return {ok:false,error:'business_unavailable'};
        if(changedSnapshot) return {ok:true,comparison:{id,created_at:new Date().toISOString(),
          plan:{...plan,snapshot_sha256:'f'.repeat(64),draft:{...plan.draft,prompt:'unrelated input'}}}};
      }
      if(action.action==='presets') return {ok:true,presets:{items:[comparisonPreset(plan,id,runtimeId)],
        can_publish:!!context||canPublish,can_submit:!!context||canReview,next_cursor:null}};
      if(action.action==='publish'){
        const index=context?0:1;
        if(!context&&!canPublish) return denied;
        if(action.id!==id || action.previousId!==null ||
          action.name!==(context?'Example':'Extraction') || action.rootId!==plan.candidates[index]!.session_id)
          throw Error('publish wrong target');
        if(!context) {
          publicationKeys.push(action.key);
          if(publicationKeys.length===1) return {ok:false,error:'interrupted'};
        }
        publishedRoots.push(action.rootId);
        const published=comparisonPreset(plan,id,member,index);
        published.source.name=action.name;
        return {ok:true,published};
      }
      if(action.action==='export') return invalidSummary
        ? {ok:false,error:'invalid_workbench_response'} : {ok:true,exported:true};
      if(action.action==='copyPreview') return {ok:true,plan};
      if(action.action==='rerunLookup') {
        if(action.id!==id || action.ticket!==rerunTicket) throw Error('wrong recovery identity');
        if(++rerunReads===1) return {ok:true,rerunMissing:true};
        return {ok:true,comparison:{id:rerunId,plan,created_at:new Date().toISOString(),
          origin:{kind:'rerun',comparison_id:id,snapshot_sha256:plan.snapshot_sha256}}};
      }
      if(action.action==='derive') {
        if(action.kind==='rerun'){
          if(action.digest!==plan.snapshot_sha256 || action.id!==id) throw Error('wrong rerun source');
          rerunPosts++;
          return {ok:false,error:'business_unavailable'};
        }
        if(action.digest!==plan.snapshot_sha256 || action.id!==(action.kind==='copy'?rerunId:id)) throw Error('derive wrong source');
        return {ok:true,comparison:{plan,id:copyId,created_at:new Date().toISOString(),
          origin:{kind:action.kind,comparison_id:action.id,snapshot_sha256:plan.snapshot_sha256}}};
      }
      if(action.action==='analysis') {
        const analysis=comparisonAnalysis(plan,action.id,run,context?null:peer);
        Object.assign(analysis.metrics[0]!,{input_tokens:null,output_tokens:null,total_tokens:723});
        if(context) {
          analysis.metrics[0]!.attempt_id=runtimeId;
          analysis.metrics[0]!.active_phase=stopped?null:'executing';
          analysis.metrics[1]!.active_phase='waiting';
          if(delayMetrics) await new Promise<void>(resolve=>{releaseMetrics=resolve;});
        }
        if(!context) {
          analysis.metrics[0]!.attempt_id=runtimeId;
          analysis.metrics[1]!.attempt_id=failedAttempt;
          analysis.metrics[1]!.input_tokens=100;
        }
        if(!context && settled) {
          const [a,b]=analysis.metrics;
          a!.model_cost={precision:'actual',amount:'0.000000000002',currency:'CNY',settlement_id:run};
          a!.environment_cost={precision:'actual',amount:'9007199254740992.999999999999',currency:'CNY',settlement_id:run};
          b!.environment_cost={precision:'actual',amount:'0',currency:'USD',settlement_id:peer};
          b!.model_cost={precision:'actual',amount:'0',currency:'USD',settlement_id:peer};
          a!.billing=b!.billing='settled';
        }
        analysis.can_review=canReview;
        if(record) analysis.items=[record];
        return {ok:true,analysis};
      }
      if(action.action==='review') {
        if(!canReview || !plan.draft.session_ids.includes(action.body.root_id) ||
          action.body.run_id!==(action.body.root_id===sessionId?run:peer)) throw Error('wrong candidate');
        reviewKeys.push(action.key);
        record={id:runtimeId,comparison_id:id,review:action.body,author_id:member,created_at:new Date().toISOString()};
        if(reviewKeys.length===1) return {ok:false,error:'interrupted'};
        return {ok:true,receipt:record};
      }
      if(action.action==='directory') return {ok:true,directory:{items:[{organization_id:member,project_id:projectId,id,
        prompt_preview:'saved task',created_at:new Date().toISOString(),candidates:2}],next_cursor:null}};
      if(action.action==='result') {
        const i=action.runId===peer?1:0;
        if(!context && i && missing) return {ok:false,error:'history_not_found'};
        if(!context && i && offline) return {ok:false,error:'interrupted'};
        const detail=comparisonRun(plan,id,action.runId,i?other.sessionId:runtimeId,i);
        if(!context && !i && streaming) {
          detail.state='running';
          detail.revision--;
          detail.ended_at=null;
          detail.output_text=null;
          detail.preview='answer fr';
          detail.artifacts=[];
          detail.events=[];
          detail.next_before=null;
        }
        if(!context && i) detail.served_model='gateway-group';
        if(!context && !i && missingModel) detail.served_model=null;
        if(i) detail.attempt_id=detail.artifacts[0]!.attempt_id=failedAttempt;
        if(action.before===3) {
          if(i && missingPage) return {ok:false,error:'history_not_found'};
          if(i && delayPage) await new Promise<void>(resolve=>{releasePage=resolve;});
          detail.events=[{at:detail.accepted_at,seq:1,type:'run.status_changed',state:'accepted',reason:'first-event'}];
          detail.next_before=null;
        }
        if(!i && pruned) {
          detail.events=[];
          detail.pruned_through=4;
          detail.next_before=null;
        }
        if(i) detail.input_matches=false;
        return {ok:true,detail};
      }
      if(!context && delegate && action.action==='command') {
        if(action.body.action!=='cancel' || action.body.root_id!==plan.draft.session_ids[1]) throw Error('invalid candidate');
        delegatedReason=action.body.administrator_reason??'';
      }
      if(!context && (action.action==='progress'||action.action==='command')){
        if(revoked) return denied;
        return {ok:true,progress:{comparison_id:id,snapshot_sha256:plan.snapshot_sha256,can_control:false,
          ...(delegate?{can_delegate_stop:true as const}:{}),
          items:plan.draft.session_ids.map((root_id,i)=>({root_id,attempt_id:i?failedAttempt:runtimeId,issue:null,
            session_id:i?other.sessionId:runtimeId,run_id:i?peer:run,state:i?(delegate?(delegatedReason?'stopping':'running'):'failed'):streaming?'running':'succeeded'}))}};
      }
      if(action.action==='preview') {
        if (holdPreview) await new Promise<void>(resolve=>{returnPreview=resolve;});
        pinned=action.presetId===runtimeId;
        plan=comparisonPlan(action.draft,member,projectId,runtimeId,[deploymentId,other.id]);
        if(action.draft.mode==='harness'&&!action.draft.require_approval) {
          plan.candidates[1]!.model=plan.candidates[0]!.model;
          plan.candidates[1]!.endpoint_ref=other.id;
          plan.candidates[1]!.parameters_sha256='a'.repeat(63)+'b';
          plan.differences=['endpoint_ref','parameters_sha256','integration_mode'];
          plan.candidates[0]!.required_capabilities=['tool_approval'];
          plan.candidates[1]!.required_capabilities=['files'];
          plan.blockers.push('approval','files');
        }
        if(action.draft.require_approval) {
          plan.candidates[0]!.approval_enabled=true;
          plan.candidates[0]!.capabilities.push('tool_approval');
          plan.blockers.push('approval');
        }
        if(shortfall && action.draft.mode==='configuration') plan.blockers=['project_quota','organization_quota','organization_concurrency','spend'];
        return {ok:true,plan};
      }
      if(action.action==='progress'||action.action==='command') {
        if(action.action==='command') {
          const body=action.body;
          if(body.snapshot_sha256!==plan.snapshot_sha256 || action.id!==id) throw Error('wrong comparison');
          if(body.action==='start' && denyFirstStart) {
            denyFirstStart=false;
            return {ok:false,error:'budget_exceeded'};
          }
          if(body.action==='start') started=true;
          else if(body.root_id===current.sessionId) cancelled=true;
          else throw Error('wrong candidate');
        }
        return {ok:true,...(rerunPosts && action.id===id?{rerunTicket}:{}),
          progress:{comparison_id:action.id,snapshot_sha256:plan.snapshot_sha256,can_control:true,
          items:started?plan.draft.session_ids.map((root_id,i)=>({root_id,attempt_id:i?null:runtimeId,issue:null,
            session_id:i?null:runtimeId,run_id:i?null:run,state:i?'pending':stopped?'cancelled':cancelled?'stopping':approving?'waiting_approval':asking?'waiting_input':'running'})):[]}};
      }
      if(action.action==='save') {
        if(!pinned || action.presetId!==runtimeId) throw Error('missing preset');
        keys.push(action.key);
        if(keys.length===1) return {ok:false,error:'interrupted'};
      }
      return {ok:true,comparison:{id,created_at:new Date().toISOString(),plan}};
    },
  };
  Object.assign(api,extra);
  const attachment={handle:crypto.randomUUID(),name:'orders.txt',sizeBytes:3};
  let peerSession=other.sessionId,includeThird=false;
  const third={...other,id:crypto.randomUUID(),sessionId:crypto.randomUUID(),name:'Third candidate'};
  const render=(prompt:string,ready=true,attached=false,canSubmit=true)=>tree.render(<PendingNavigation><ComparisonNavigation enabled>{ready&&<ComparisonPanel target={current} targets={[current,{...other,sessionId:peerSession,canSubmit},...(includeThird?[third]:[]),
    {...other,id:crypto.randomUUID(),projectId:crypto.randomUUID(),name:'Wrong project'}]}
    prompt={prompt} files={attached?[attachment]:[]} disabled={false} errorMessage={code=>code}/>}</ComparisonNavigation>
    <PendingInbox><ProjectInteractions><QuestionInbox waiting={false}/><ToolApprovals waiting={false}/></ProjectInteractions></PendingInbox></PendingNavigation>);
  render('task');
  await until('comparison entry',()=>textIncludes('单任务对比'));
  root.querySelector('summary')!.click();
  if(textIncludes('Wrong project')) throw Error('project leak');
  root.querySelectorAll<HTMLInputElement>('input')[1]!.click();
  const button=(label:string)=>Array.from(root.querySelectorAll('button')).find(b=>b.textContent===label);
  await until('selected candidates',()=>button('预览条件与预算')?.disabled===false);
  render('task',true,true);
  await until('file blocker names the peer',()=>textIncludes('B 暂不支持接收附件') && button('预览条件与预算')?.disabled===true);
  render('task',true,false,false);
  await until('read-only peer can be removed',()=>textIncludes('B 无提交权限') && button('预览条件与预算')?.disabled===true);
  root.querySelectorAll<HTMLInputElement>('input')[1]!.click();
  await until('blocked peer removed',()=>!textIncludes('B 无提交权限') && button('预览条件与预算')?.disabled===true);
  render('task');
  await until('peer available again',()=>!root.querySelectorAll<HTMLInputElement>('input')[1]!.disabled);
  root.querySelectorAll<HTMLInputElement>('input')[1]!.click();
  await until('preview after reselect',()=>button('预览条件与预算')?.disabled===false);
  click('预览条件与预算');
  await until('blocked comparison',()=>textIncludes('受管原生') && textIncludes('委派组合') && !!button('保存对比')?.disabled);
  if(!textIncludes('Service A 不满足工具审批要求')||textIncludes('Service B 不满足工具审批要求')||
    !textIncludes('Service B 不满足文件要求')||textIncludes('Service A 不满足文件要求'))
    throw Error('deployment-specific approval and file restrictions are not attributed to their candidate');
  if(!textIncludes('目录预览版') || !textIncludes('委派组合不计入原生支持') || !textIncludes('停止保证 · 无'))
    throw Error('comparison release scope');
  const conditions=()=>root.querySelector('[aria-label="对比快照"] .candidate-conditions');
  const groups=()=>Array.from(conditions()?.querySelectorAll('tbody tr')??[],r=>
    Array.from(r.querySelectorAll('td'),cell=>cell.textContent).join('/'));
  if(!conditions()?.textContent?.includes('同名模型使用了不同的端点引用') ||
    groups().join(',')!=='第 1 组/第 1 组/第 1 组/第 1 组/第 1 组,第 1 组/第 2 组/第 2 组/第 1 组/第 1 组' ||
    !textIncludes('模型名称可能是网关路由')) throw Error('comparison plan hides candidate-specific differences');
  const approval=root.querySelectorAll<HTMLInputElement>('input')[2]!;
  approval.click();
  await until('approval invalidates preview',()=>!button('保存对比') && !conditions());
  click('预览条件与预算');
  await until('approval blocker names only affected peer',()=>textIncludes('Service B 不满足工具审批要求')
    && !textIncludes('Service A 不满足工具审批要求') && button('保存对比')?.disabled===true);
  approval.click();
  await until('approval change clears blocker',()=>!button('保存对比'));
  const mode=root.querySelector('select')!;
  mode.value='configuration';
  mode.dispatchEvent(new Event('change',{bubbles:true}));
  await until('mode invalidates preview',()=>!button('保存对比'));
  click('查看项目预设');
  await until('available presets',()=>textIncludes('My preset'));
  const selector=root.querySelector<HTMLOptionElement>('option[value="'+runtimeId+'"]')!.closest('select')!;
  selector.value=runtimeId;
  selector.dispatchEvent(new Event('change',{bubbles:true}));
  await until('preset bound',()=>textIncludes('固定预设 My preset'));
  click('预览条件与预算');
  await until('budget preflight',()=>textIncludes('项目剩余运行次数不足') && textIncludes('组织剩余运行次数不足')
    && textIncludes('超过组织并发上限') && textIncludes('可用金额不足') && button('保存对比')?.disabled===true);
  if(keys.length || started) throw Error('over-budget comparison submitted');
  shortfall=false;
  click('预览条件与预算');
  await until('combination preview',()=>button('保存对比')?.disabled===false && !textIncludes('可用金额不足'));
  await until('isolated workspace shortage',()=>textIncludes('按需创建') && textIncludes('至少还需 1 个'));
  readyPeers=1;
  click('刷新可用量');
  await until('idle workspace is available',()=>textIncludes('已就绪 1 个')&&!textIncludes('至少还需'));
  readyPeers=null;
  click('刷新可用量');
  await until('failed refresh clears stale capacity',()=>textIncludes('暂时无法读取可用量') && !textIncludes('已就绪 1 个'));
  if(keys.length || started) throw Error('availability check changed comparison state');
  readyPeers=1;
  render('task',true,false,false);
  await until('cannot save a revoked preview',()=>textIncludes('B 无提交权限') && !button('保存对比'));
  render('task');
  await until('availability restored',()=>!textIncludes('B 无提交权限'));
  if(button('保存对比') || !enabled('预览条件与预算')) throw Error('old preview revived after admission changed');
  click('预览条件与预算');
  await until('preview again after pause',()=>enabled('保存对比'));
  holdPreview=true;
  click('预览条件与预算');
  await until('pending candidate preflight',()=>!!returnPreview);
  render('task',true,false,false);
  await until('peer paused while requesting a plan',()=>textIncludes('B 无提交权限'));
  render('task');
  await until('peer restored before response',()=>!textIncludes('B 无提交权限'));
  holdPreview=false;
  returnPreview!();
  await until('stale response stays invalid',()=>textIncludes('候选或输入已变化') && !button('保存对比'));
  includeThird=true;
  render('task');
  await until('additional peer available',()=>textIncludes('Third candidate'));
  const thirdInput=root.querySelectorAll<HTMLInputElement>('input')[2]!;
  thirdInput.click();
  await until('three selected',()=>thirdInput.checked && !!root.querySelector('option[value="3"]'));
  peerSession=crypto.randomUUID();
  render('task');
  await until('lost preset session needs explicit removal',()=>enabled('移除失效候选') && !button('保存对比')
    && !enabled('预览条件与预算'));
  click('移除失效候选');
  await until('stale preset detached and independent selection retained',()=>!textIncludes('固定预设 My preset')
    && enabled('预览条件与预算') && thirdInput.checked);
  thirdInput.click();
  await until('return to current only',()=>!enabled('预览条件与预算'));
  includeThird=false;
  const replaced = root.querySelectorAll<HTMLInputElement>('input')[1]!;
  peerSession=other.sessionId;
  render('task');
  await until('old session cannot reselect itself',()=>!replaced.isConnected && !button('移除失效候选') && !enabled('预览条件与预算'));
  if (keys.length || started) throw Error('candidate refresh dispatched a command');
  selector.value=runtimeId;
  selector.dispatchEvent(new Event('change',{bubbles:true}));
  await until('preset can be explicitly selected again',()=>textIncludes('固定预设 My preset') && enabled('预览条件与预算'));
  click('预览条件与预算');
  await until('reselected preview ready',()=>enabled('保存对比'));
  render('edited');
  await until('input invalidates preview',()=>!button('保存对比') && button('预览条件与预算')?.disabled===false);
  click('预览条件与预算');
  await until('edited preview',()=>textIncludes('edited') && button('保存对比')?.disabled===false);
  click('保存对比');
  await until('lost acknowledgement',()=>textIncludes('interrupted'));
  click('保存对比');
  await until('recovered save',()=>textIncludes(id) && !button('保存对比'));
  if(keys.length!==2 || keys[0]!==keys[1]) throw Error('changed retry identity');
  await until('ready to execute',()=>!!button('开始对比'));
  click('开始对比');
  await until('budget changed before start',()=>textIncludes('未启动任何候选') && enabled('开始对比'));
  if(started || commands.join()!=='start') throw Error('over-budget start was retried automatically');
  click('开始对比');
  await until('two independent candidates',()=>textIncludes(run) && textIncludes('等待调度') && textIncludes('执行中'));
  if(startKeys.length!==2 || startKeys[0]!==startKeys[1] || textIncludes('未启动任何候选')) throw Error('budget retry');
  approving=true;
  click('刷新执行状态');
  await until('candidate waiting for file approval',()=>!!button('查看候选待办'));
  click('查看候选待办');
  const candidateName='对比候选 1 · Service A';
  await until('matching candidate on approval',()=>document.activeElement?.matches('[aria-label="工具审批"] article')===true
    && document.activeElement.textContent.includes(candidateName));
  const card=document.activeElement as HTMLElement;
  if (card.dataset.attempt!==runtimeId || root.querySelector('[aria-label="工具审批"] article')?.textContent.includes(candidateName))
    throw Error('ambiguous approval target');
  Array.from(card.querySelectorAll('button')).find(b=>b.textContent==='拒绝')!.click();
  await until('only current candidate denied',()=>Array.from(root.querySelectorAll<HTMLElement>('[aria-label="工具审批"] article'))
    .some(item=>item.dataset.attempt===runtimeId && item.textContent.includes(candidateName)
      && item.textContent.includes('已拒绝 · 平台已接收')));
  if(decisions.join()!==[write.id,write.digest,'deny'].join('/')) throw Error('wrong candidate approval');
  click('返回原任务');
  await until('leave approval context',()=>!textIncludes(candidateName) && document.activeElement===button('查看候选待办'));
  approving=false;
  asking=true;
  click('刷新执行状态');
  await until('waiting comparison',()=>!!button('查看候选待办')&&textIncludes('等待补充输入')&&textIncludes('上一次尝试的问题'));
  const answer=()=>root.querySelector<HTMLTextAreaElement>('[aria-label="回答内容"]')!;
  fill(answer(),'原有草稿');
  click('查看候选待办');
  await until('lookup in progress',()=>!!resumeLookup && !!button('停止查找'));
  click('停止查找');
  await until('cancel lookup',()=>!!button('查看候选待办') && document.activeElement===button('查看候选待办')
    && answer()?.value==='原有草稿');
  holdLookup=false;
  resumeLookup!();
  await new Promise(resolve=>setTimeout(resolve,0));
  if(textIncludes('当前候选的新问题') || answer()?.value!=='原有草稿') throw Error('late page took over after cancellation');
  failLookup=true;
  click('查看候选待办');
  await until('second page interrupted',()=>textIncludes('未能读取待办'));
  window.dispatchEvent(new Event('online'));
  await until('question for matching attempt only',()=>!!document.activeElement?.matches('article')
    && document.activeElement.textContent.includes('当前候选的新问题') && document.activeElement.textContent.includes(candidateName)
    && !root.querySelector('[aria-label="工具审批"]')?.textContent.includes(candidateName) && !answer().value);
  click('返回原任务');
  await until('focus same candidate',()=>document.activeElement===button('查看候选待办'));
  root.querySelector<HTMLButtonElement>('.task-inbox .workbench-history-pages button')!.click();
  await until('draft survived lookup',()=>answer()?.value==='原有草稿');
  failLookup=true;
  click('查看候选待办');
  await until('manual retry available',()=>enabled('重新查找'));
  click('重新查找');
  await until('reopened current request',()=>textIncludes('当前候选的新问题') && !!button('返回原任务'));
  asking=false;
  click('刷新执行状态');
  await until('candidate resumed',()=>!button('查看候选待办'));
  click('返回原任务');
  await until('resume in same candidate row',()=>document.activeElement?.matches('.comparison-grid article')===true
    && document.activeElement.textContent.includes(run));
  click('取消此候选');
  await until('cancel only active candidate',()=>textIncludes('正在停止') && textIncludes('等待调度') && !button('开始对比'));
  click('刷新执行状态');
  await until('reload durable state',()=>textIncludes(run) && textIncludes('正在停止'));
  render('edited',false);
  await until('deployment unavailable',()=>!textIncludes('单任务对比'));
  render('edited');
  await until('restore open deployment comparison after directory reload',()=>textIncludes(run)
    && textIncludes('正在停止') && textIncludes('等待调度') && !!root.querySelector('details.comparison[open]'));
  if(!conditions()?.textContent?.includes('计划模型 2 组') ||
    !conditions()?.textContent?.includes('端点引用 1 组') || textIncludes('同名模型使用了不同的端点引用'))
    throw Error('restored comparison must use its own frozen conditions');
  if(reads.join()!==current.id+'/'+id || commands.join()!=='start,start,cancel') throw Error('deployment comparison replay');
  const firstMetric=()=>root.querySelector('.comparison-grid .comparison-metrics')?.textContent;
  await until('executing metrics before confirmation',()=>!!firstMetric()?.includes('2.345 秒 · 进行中'));
  stopped=delayMetrics=true;
  click('刷新执行状态');
  await until('confirmed cancel with metrics outstanding',()=>textIncludes('已取消') && !!releaseMetrics);
  if(firstMetric()?.includes('2.345 秒 · 进行中')) throw Error('cancelled candidate still shows active execution');
  const overview=()=>root.querySelector('[aria-label="候选概览"]');
  const totals=()=>overview()?.querySelector('[aria-label="已知费用小计"]')?.textContent??'';
  if(totals().includes('CNY')) throw Error('included stale cost');
  delayMetrics=false;
  releaseMetrics!();
  await until('terminal measurements',()=>!!firstMetric()?.includes('2.345 秒') && !firstMetric()?.includes('进行中'));
  await until('cancelled cost and pending peer',()=>totals().includes('估算 0.00123 CNY') &&
    overview()?.textContent?.includes('已结束 1 / 2')===true && overview()?.textContent?.includes('等待调度')===true);
  const showReuse=()=>root.querySelector<HTMLElement>('.comparison-reuse > summary')!.click();
  showReuse();
  await until('publish form',()=>!!button('发布预设'));
  fill(root.querySelector<HTMLInputElement>('.comparison-reuse input:not([type=checkbox])')!,'Example');
  const presetRoot=()=>root.querySelector<HTMLSelectElement>('.comparison-reuse select')!;
  function chooseRoot(value:string) {
    presetRoot().value=value;
    presetRoot().dispatchEvent(new Event('change',{bubbles:true}));
  }
  if(presetRoot().value || !button('发布预设')?.disabled) throw Error('first candidate selected without confirmation');
  chooseRoot(sessionId);
  await until('publish enabled',()=>button('发布预设')?.disabled===false);
  click('发布预设');
  await until('version visible',()=>textIncludes('已发布项目预设 Example · v1'));
  if(!button('新建并重跑')?.disabled) throw Error('rerun without confirmation');
  root.querySelector<HTMLInputElement>('.comparison-reuse input[type=checkbox]')!.click();
  await until('confirmed',()=>button('新建并重跑')?.disabled===false);
  click('新建并重跑');
  await until('rerun outcome unknown',()=>!!button('查询重跑回执') && !button('新建并重跑'));
  click('查询重跑回执');
  await until('in-flight rerun needs deliberate retry',()=>!!button('沿用原请求重试')?.disabled);
  if(rerunPosts!==1 || !textIncludes('仍可能在处理')) throw Error('premature retry');
  click('查询重跑回执');
  await until('new execution',()=>textIncludes(rerunId) && textIncludes('已提交重跑'));
  if(rerunReads!==2 || rerunPosts!==1 || button('查询重跑回执')) throw Error('duplicate rerun');
  showReuse();
  await until('copy controls',()=>!!button('预览副本'));
  click('预览副本');
  await until('copy preview',()=>button('保存副本')?.disabled===false);
  click('保存副本');
  await until('copy linked',()=>textIncludes(copyId) && textIncludes('复制自') && textIncludes(rerunId));
  render('edited',false);
  await until('hide prior deployment session',()=>!textIncludes('单任务对比'));
  const previousSession=current.sessionId;
  current.sessionId=crypto.randomUUID();
  render('edited');
  await until('replacement session starts closed',()=>!!root.querySelector('details.comparison:not([open])'));
  if(reads.length!==1 || textIncludes(copyId)) throw Error('comparison crossed deployment sessions');
  current.sessionId=previousSession;
  const history=(ready=true)=>tree.render(<ComparisonNavigation enabled>{ready&&<ComparisonHistory errorMessage={code=>code}/>}</ComparisonNavigation>);
  history();
  await until('independent comparison history',()=>textIncludes('对比记录'));
  root.querySelector('summary')!.click();
  await until('project-visible comparison',()=>textIncludes('saved task'));
  root.querySelector<HTMLButtonElement>('.comparison-history button')!.click();
  const firstReply=()=>root.querySelector('.comparison-grid .comparison-reply')?.textContent;
  const previewLabel='最近的流式片段，尚无完整回复';
  await until('partial reply while peer is offline',()=>firstReply()==='answer fr' && textIncludes(previewLabel)
    && !textIncludes('answer from A') && !!button('重试读取') && enabled('刷新执行状态'));
  streaming=false;
  click('刷新执行状态');
  await until('one final answer replaces preview while peer remains offline',()=>firstReply()==='answer from A'
    && !textIncludes(previewLabel) && !!button('重试读取'));
  offline=false;
  window.dispatchEvent(new Event('online'));
  await until('reconnected beside first result',()=>textIncludes('partial result')&&textIncludes('answer from A')
    && textIncludes('model_unavailable')&&textIncludes('与对比快照不一致')&&textIncludes('report.txt')
    && textIncludes('read_file') && textIncludes('12 ms') && textIncludes('指令和附件一致'));
  const resultFor=(answer:string)=>Array.from(root.querySelectorAll('.comparison-grid article'))
    .find(node=>node.textContent?.includes(answer))?.textContent??'';
  const first=resultFor('answer from A'), second=resultFor('partial result');
  if(!first.includes('计划模型 model-a') || !first.includes('上报模型 未上报') ||
      first.includes('上报模型与计划不一致') || !second.includes('计划模型 model-b') ||
      !second.includes('上报模型 gateway-group') || !second.includes('上报模型与计划不一致') ||
      textIncludes('（实测）') || !textIncludes('模型组名')) throw Error('unverified comparison model attribution');
  missingModel=false;
  history(false);
  await until('project unavailable',()=>!textIncludes('answer from A'));
  interruptRead=true;
  history();
  await until('interrupted history recovery',()=>!!button('重试恢复对比'));
  if(textIncludes('answer from A') || textIncludes('partial result')) throw Error('stale comparison exposed');
  interruptRead=false;
  window.dispatchEvent(new Event('online'));
  await until('restore both results after project reconnect',()=>textIncludes('partial result')&&textIncludes('answer from A')
    && !!root.querySelector('details.comparison[open]'));
  const restored=resultFor('answer from A');
  if(!restored.includes('上报模型 model-a') || restored.includes('上报模型与计划不一致') ||
      restored.includes('（实测）')) throw Error('restored comparison model attribution');
  if(reads.slice(1).join()!==Array(3).fill('/'+id).join() || commands.join()!=='start,start,cancel') throw Error('history comparison replay');
  await until('analysis measurements',()=>textIncludes('估算 0.00123 CNY') && textIncludes('已对账 0.5 CNY') &&
    textIncludes('2.345 秒') && textIncludes('审批决定 2') && textIncludes('输入 100 · 输出 未知'));
  if (!resultFor('answer from A').includes('总计 723 · 输入 未知 · 输出 未知 tokens')
    || !resultFor('partial result').includes('总计 未知 · 输入 100 · 输出 未知 tokens')) {
    throw Error('reported total must survive reconnect without inventing missing token counts');
  }
  if(button('开始对比')||button('取消此候选')||button('保存标注')) throw Error('reader controls');
  await until('mixed result costs',()=>totals().includes('已对账 0.5 CNY') && totals().includes('估算 0.00123 CNY')
    && totals().includes('2 项费用未知') && !!overview()?.textContent?.includes('已结束 2 / 2'));
  const rows=overview()!.querySelectorAll('tbody tr');
  if(rows.length!==2 || !rows[1]?.textContent?.includes('执行失败') || !rows[1]?.textContent?.includes('0.5 CNY')
    || !rows[0]?.textContent?.includes('2.345 秒')) throw Error('comparison row attribution');
  rows[1]!.querySelector('button')!.click();
  await until('focus failed candidate',()=>!!document.activeElement?.matches('.comparison-grid article') &&
    !!document.activeElement.textContent?.includes(peer));
  settled=true;
  if(!overview()?.textContent?.includes('指标更新于')) throw Error('missing measurement time');
  click('刷新费用与指标');
  await until('exact cost by currency and precision',()=>totals().includes('已对账 9007199254740993.000000000001 CNY')
    && !totals().includes('估算') && totals().includes('已对账 0 USD') && !totals().includes('费用未知'));
  if(overview()!.scrollWidth>overview()!.clientWidth) throw Error('cost outside comparison panel');
  settled=false;
  const failedCard=root.querySelectorAll<HTMLElement>('.comparison-execution > .comparison-grid > article')[1]!;
  for(const [field,value] of Object.entries({run:peer,attempt:failedAttempt,error:'model_unavailable',
    reply:'partial result',tokens:'输入 100 · 输出 未知',file:'report.txt'}))
    if(!failedCard.textContent.includes(value)) throw Error('reopened failed candidate missing '+field);
  for(const card of [failedCard,root.querySelector<HTMLElement>('.comparison-execution > .comparison-grid > article')!]) {
    const target=card===failedCard?peer:run;
    Array.from(card.querySelectorAll('button')).find(b=>b.textContent==='查看原始运行')!.click();
    await until('reader artifact controls',()=>!!button('预览') && !!button('保存文件')
      && !!card.querySelector('.workbench-artifacts')?.textContent.includes(target));
    click('保存文件');
    await until('reader saves correct candidate',()=>card.textContent.includes('文件已通过校验并保存'));
    click('返回并排对比');
    await until('reader back to results',()=>!button('保存文件'));
  }
  if(savedRuns.join()!==[peer,run].join()) throw Error('file saved from the wrong candidate');
  showReuse();
  await until('reader export',()=>button('导出结果摘要')?.disabled===false);
  click('导出结果摘要');
  await until('unverified report not saved',()=>textIncludes('无法核对对比摘要，未保存文件')&&!textIncludes('已保存对比结果摘要'));
  invalidSummary=false;
  click('导出结果摘要');
  await until('saved summary',()=>textIncludes('已保存对比结果摘要')&&!textIncludes('无法核对对比摘要'));
  if(button('预览副本')||button('发布预设')||button('新建并重跑')) throw Error('reader mutation controls');
  canReview=true;
  click('刷新指标与最新记录');
  await until('write access',()=>!!button('选择此候选')?.disabled);
  const editor=root.querySelector<HTMLDetailsElement>('.comparison-editor')!;
  editor.open=true;
  fill(editor.querySelector('textarea')!,'fewer corrections');
  if(!button('选择此候选')?.disabled) throw Error('missing scope');
  fill(editor.querySelector('input')!,'contract extraction');
  await until('review ready',()=>button('选择此候选')?.disabled===false);
  click('选择此候选');
  await until('review lost receipt',()=>editor.textContent!.includes('interrupted'));
  click('选择此候选');
  await until('scope and decision shown',()=>textIncludes('已保存本次选择') && textIncludes('contract extraction')
    && textIncludes('fewer corrections') && textIncludes('选择 · Service A'));
  if(reviewKeys.length!==2 || reviewKeys[0]!==reviewKeys[1]) throw Error('review duplicated');
  const secondEditor=root.querySelectorAll<HTMLDetailsElement>('.comparison-editor')[1]!;
  secondEditor.open=true;
  fill(secondEditor.querySelector('input')!,'partial extraction');
  fill(secondEditor.querySelector('textarea')!,'useful partial result');
  const submitSecond=()=>Array.from(secondEditor.querySelectorAll('button')).find(b=>b.textContent==='选择此候选')!;
  await until('second choice ready',()=>!submitSecond().disabled);
  submitSecond().click();
  await until('second choice saved',()=>textIncludes('选择 · Service B')&&textIncludes('useful partial result'));
  if(button('发布预设')||publishedRoots.join()!==sessionId) throw Error('choice granted publication or changed a preset');
  canPublish=true;
  click('刷新预设与权限');
  await until('maintainer reuse controls',()=>!!button('发布预设'));
  if(presetRoot().value!==other.sessionId) throw Error('confirmed second choice did not carry into preset');
  chooseRoot(sessionId);
  fill(root.querySelector<HTMLInputElement>('.comparison-reuse input:not([type=checkbox])')!,'Extraction');
  fill(secondEditor.querySelector('textarea')!,'more evidence');
  await until('additional choice ready',()=>!submitSecond().disabled);
  submitSecond().click();
  await until('new reason in history',()=>root.querySelector('.comparison-reviews')?.textContent?.includes('more evidence')===true);
  if(presetRoot().value!==sessionId) throw Error('manual preset draft overwritten');
  root.querySelector<HTMLDetailsElement>('.comparison-reuse fieldset details')!.open=true;
  click('使用这项选择');
  await until('restore from choice',()=>presetRoot().value===other.sessionId && button('发布预设')?.disabled===false);
  click('发布预设');
  await until('unconfirmed preset stays editable',()=>!!root.querySelector('.comparison-reuse [role=alert]') &&
    !button('发布预设')?.disabled && presetRoot().value===other.sessionId);
  click('发布预设');
  await until('publish selected candidate',()=>textIncludes('已发布项目预设 Extraction · v1'));
  if(publicationKeys.length!==2 || publicationKeys[0]!==publicationKeys[1]) throw Error('publication retry created a new key');
  if(!button('发布预设')?.disabled) throw Error('accidental second edition enabled');
  if(publishedRoots.join()!==[sessionId,other.sessionId].join()) throw Error('wrong preset source');
  canPublish=false;
  fill(root.querySelector<HTMLInputElement>('.comparison-reuse input:not([type=checkbox])')!,'No grant');
  await until('existing form before revocation',()=>button('发布预设')?.disabled===false);
  click('发布预设');
  await until('publication revoked',()=>!button('发布预设')&&textIncludes('没有发布预设的权限'));
  if(publishedRoots.length!==2 || !textIncludes('answer from A')) throw Error('revocation affected comparison results');

  click('查看原始运行');
  await until('original identity',()=>textIncludes('输入快照')&&textIncludes('工作区')&&!!button('更早事件'));
  click('更早事件');
  await until('prior page',()=>textIncludes('first-event'));
  click('最新事件');
  await until('back to recent events',()=>!textIncludes('first-event') && !!button('更早事件'));
  click('更早事件');
  await until('prior page before retention',()=>textIncludes('first-event'));
  pruned=true;
  window.dispatchEvent(new Event('online'));
  await until('trace retention refresh',()=>textIncludes('截至 #4 的事件已过保留期'));
  if(textIncludes('first-event') || button('更早事件') || !textIncludes('answer from A')) {
    throw Error('pruned journal survived a retention refresh or lost final output');
  }
  click('返回并排对比');
  await until('back to both',()=>root.querySelectorAll('.comparison-grid article:not([hidden]) .comparison-reply').length===2);
  const expandPeer=()=>Array.from(root.querySelectorAll('button')).filter(b=>b.textContent==='查看原始运行')[1]!.click();
  expandPeer();
  await until('peer expanded',()=>!!button('更早事件'));
  delayPage=true;
  click('更早事件');
  await until('old event page in flight',()=>!!releasePage);
  missing=true;
  window.dispatchEvent(new Event('online'));
  await until('missing receipt only removes one result',()=>textIncludes('history_not_found') &&
    !textIncludes('partial result') && textIncludes('answer from A'));
  if(!button('返回并排对比')) throw Error('lost the only return action when expanded run disappeared');
  click('返回并排对比');
  await until('other result is still visible',()=>!!root.querySelector('.comparison-grid article:not([hidden]) .comparison-reply')
    ?.textContent?.includes('answer from A'));
  releasePage!();
  delayPage=missing=false;
  click('重试读取');
  await until('candidate reloads',()=>textIncludes('partial result'));
  expandPeer();
  await until('no stale events after reload',()=>!!button('更早事件') && !textIncludes('first-event'));
  missingPage=true;
  click('更早事件');
  await until('unavailable older page also clears this candidate',()=>textIncludes('history_not_found') &&
    !textIncludes('partial result') && !button('保存文件'));
  click('返回并排对比');
  delegate=true;
  click('刷新执行状态');
  await until('delegate a single candidate',()=>!!button('代停此候选'));
  if(button('取消此候选') || button('开始对比') || button('新建并重跑')) throw Error('unexpected author rights');
  fill(root.querySelector<HTMLInputElement>('.comparison-grid input[name=reason]')!,'切换部署');
  click('代停此候选');
  await until('await candidate stop',()=>delegatedReason==='切换部署' && !button('代停此候选'));
  revoked=true;
  click('刷新执行状态');
  await until('revoke view',()=>textIncludes('已不可访问')&&!textIncludes('answer from A')&&!textIncludes('saved task'));
  const atRevoke=reads.length;
  history(false);
  await until('revoked view removed',()=>!textIncludes('对比记录'));
  history();
  await until('revoked view stays closed',()=>!!root.querySelector('details.comparison:not([open])'));
  if(reads.length!==atRevoke) throw Error('retried revoked comparison');

  // Exercise the actual workbench directory lifecycle, including a reader without a deployment.
  revoked=false;
  delegate=false;
  missing=false;
  const original={...api};
  const primary=organizationId+'/'+projectId, alternate=organizationId+'/'+crypto.randomUUID();
  let directory:'online'|'offline'|'denied'='online';
  let multiple=false;
  const workbench:Partial<DesktopInterface>={
    listWorkbenchProjects:async()=>directory==='online'
      ? {ok:true,projects:multiple?[primary,alternate]:[primary],nextCursor:null}
      : {ok:false,error:directory==='offline'?'business_unavailable':'access_denied'},
    selectWorkbenchProject:async()=>({ok:true,deployments:[]}),
    clearHarnessFiles:async()=>({ok:true,files:[]}),
    listTasks:async()=>({ok:true,items:[],nextCursor:null,unreadCount:0,notificationsAvailable:false}),
    listQuestions:async()=>({ok:true,items:[],nextCursor:null}),
    listApprovals:async()=>({ok:true,items:[],nextCursor:null}),
  };
  Object.assign(api,workbench);
  tree.render(<Workbench/>);
  const entry=()=>Array.from(root.querySelectorAll('summary')).find(item=>item.textContent==='对比记录');
  const closed=()=>entry()?.closest('details')?.open===false;
  const openRecord=async()=>{
    await until('reader directory ready',()=>!!root.querySelector('#workbench-project') && !!entry());
    if(closed()) entry()!.click();
    else click('刷新对比记录');
    await until('reader can select comparison',()=>textIncludes('saved task'));
    root.querySelector<HTMLButtonElement>('.comparison-history button')!.click();
    await until('reader comparison open',()=>textIncludes('answer from A')&&textIncludes('partial result'));
  };
  await openRecord();
  directory='offline';
  click('刷新部署');
  await until('outage hides comparison',()=>textIncludes('部署读取失败')&&!textIncludes('answer from A'));
  directory='online';
  click('刷新部署');
  await until('same project restores comparison',()=>textIncludes('answer from A')&&textIncludes('partial result'));
  interruptRead=true;
  click('刷新部署');
  await until('manual restore available',()=>enabled('重试恢复对比'));
  interruptRead=false;
  click('重试恢复对比');
  await until('manual restore reloaded',()=>textIncludes('answer from A')&&textIncludes('partial result'));
  changedSnapshot=true;
  click('刷新部署');
  await until('refuse different snapshot',()=>textIncludes('无法确认原对比')&&!textIncludes('unrelated input')&&!textIncludes('answer from A'));
  changedSnapshot=false;
  await openRecord();
  directory='denied';
  click('刷新部署');
  await until('denial hides comparison',()=>textIncludes('部署读取失败')&&!textIncludes('answer from A'));
  const beforeGrant=reads.length;
  directory='online';
  multiple=true;
  click('刷新部署');
  await until('fresh grant does not reopen',closed);
  if(reads.length!==beforeGrant) throw Error('reopened after access loss');
  await openRecord();
  const select=root.querySelector<HTMLSelectElement>('#workbench-project')!;
  select.value=alternate;
  select.dispatchEvent(new Event('change',{bubbles:true}));
  await until('other project starts closed',()=>root.querySelector<HTMLSelectElement>('#workbench-project')?.value===alternate
    && closed());
  if(commands.join()!=='start,start,cancel,cancel') throw Error('replayed comparison command');
  if(reads.length!==beforeGrant+1 || textIncludes('answer from A')) throw Error('comparison crossed projects');
  tree.unmount();
  Object.assign(api,original);
  return true;
}
async function configureDatasets() {
  const tree=createRoot(root);
  const other=crypto.randomUUID();
  const digest='d'.repeat(64);
  const ident={organization_id:member,project_id:projectId};
  const v={...ident,name:'Harniqo Starter 20',license:'MIT',confidential:false,previous_id:null,version:1,
    task_count:20,sha256:digest};
  const published={...v,id:runtimeId,created_at:'2026-12-21T00:00:00.000Z',author_id:member};
  let exists=false;
  let readCount=0;
  let imported:import('@harniqo/client/runtime').DatasetSample[]=[];
  let retries=0;
  const roots=[sessionId,crypto.randomUUID(),crypto.randomUUID()];
  const ids=[deploymentId,crypto.randomUUID(),crypto.randomUUID()];
  const experiment=experimentFixture(member,projectId,runtimeId,crypto.randomUUID(),roots,ids);
  const textRevision=crypto.randomUUID(),documentRevision=crypto.randomUUID();
  const withApproval=experiment.manifest.candidates[0]!.pin!;
  experiment.manifest.candidates[1]!.pin!.endpoint_ref=crypto.randomUUID();
  // Same short prefix, distinct full parameter digests.
  experiment.manifest.candidates[1]!.pin!.parameters_sha256=withApproval.parameters_sha256.slice(0,63)+
    (withApproval.parameters_sha256.endsWith('0')?'1':'0');
  withApproval.approval_enabled=true;
  withApproval.capabilities.push('tool_approval');
  withApproval.required_capabilities=['tool_approval'];
  const targets=roots.map((sessionId,i)=>({sessionId,id:ids[i]!,name:'Candidate '+i,projectId,
    harness:i?'octop' as const:'hermes' as const}));
  let confirmed=false,holdPreview=false;
  const saveRequests:string[]=[],saveReads:string[]=[];
  let recoveringSave=false;
  let releasePreview:(()=>void)|undefined;
  experiment.manifest.draft.retry_undispatched=true;
  experiment.manifest.tasks[0]!.verifier='code';
  experiment.manifest.budget.spend={revision_id:runtimeId,currency:'USD',remaining:'200',per_run_hold:'1',planned_hold:'150',per_verification_hold:'0.25',verification_count:120};
  let staleBill=false,staleRun=false,withRepetitions=false,invalidUsagePage=false;
  let inputCheck:import('../../src/shared/interface').TrialExecution['inputCheck']='matched';
  let reportRequests=0;
  let costRequests=0;
  let reportError:'business_unavailable'|'history_not_found'|undefined;
  let exportError:'business_unavailable'|'access_denied'|'download_integrity_failed'|undefined;
  let awaitingGrade=false;
  let interruptReport:()=>void=()=>{throw Error('report not requested');};
  const failedJudge=crypto.randomUUID();
  const lateJudge=crypto.randomUUID();
  const reviewReads:number[]=[];
  const secondResult={run_id:crypto.randomUUID(),attempt_id:crypto.randomUUID(),
    verification:{id:crypto.randomUUID(),state:'failed',reason:'tests_failed',
      verdicts:['passed','time_limit','wrong_output','time_limit']},
    judge:{id:failedJudge,state:'verifier_error',reason:'JUDGE_INVALID_REPLY'}} as const;
  let execution=executionFixture(experiment.manifest,'planned',0);
  const controlPosts:string[]=[];
  let delayedStart=true;
  let stopReason='';
  const replay=structuredClone(experiment.manifest);
  replay.sha256='e'.repeat(64);
  replay.draft.experiment_id=crypto.randomUUID();
  replay.draft.rerun_of={experiment_id:experiment.manifest.draft.experiment_id,sha256:experiment.manifest.sha256};
  let incompatible=true;
  let earlier=structuredClone(experiment.manifest);
  earlier.draft.experiment_id=crypto.randomUUID();
  earlier.sha256='b'.repeat(64);
  earlier.candidates[0]!.pin!.model='earlier-model';
  earlier.tasks[0]!.verifier_sha256='c'.repeat(64);
  const fault=crypto.randomUUID();
  const injected=structuredClone(experiment.manifest);
  injected.sha256='d'.repeat(64);
  Object.assign(injected.draft,{experiment_id:fault,purpose:'reliability',injections:{runner_pre_dispatch:[1],run_cancel:[2,3]}});
  const completedFaults=reportFixture(injected);
  const activeFaults=executionFixture(injected,'running',2);
  activeFaults.items[0]=completedFaults.progress.items[0]!;
  const cancellationRun=crypto.randomUUID();
  Object.assign(activeFaults.items[1]!,{state:'queued',run_id:cancellationRun,session_id:crypto.randomUUID()});
  Object.assign(completedFaults.progress.items[1]!,activeFaults.items[1],{state:'cancelled'});
  completedFaults.items[1]!.execution_ms=0;
  completedFaults.usage.admitted++;
  const assessments:import('@harniqo/client/runtime').TrialReview[]=[];
  let savedKey='';
  let holdReviews=false,releaseReviews:(()=>void)|undefined;
  const runForApproval=crypto.randomUUID();
  const trialDecisions:string[]=[];
  let progressError:'business_unavailable'|'invalid_workbench_response'|undefined;
  let historyReply:'ok'|'offline'|'changed'='ok';
  const experimentReads:string[]=[];
  const missingRun=crypto.randomUUID();
  const observed=reportFixture(experiment.manifest).progress.items[0]!.retry!;
  let bulkPreview:string[]|undefined;
  let measuredAttempt=observed.attempt_id,allocationAttempt=observed.first_attempt_id;
  let served:string|undefined='replacement-model';
  const extra:Partial<DesktopInterface>={
    readHarnessRunUsage:async id=>{
      if(id!==experiment.manifest.draft.experiment_id) return denied;
      return {ok:true,nextCursor:null,records:[{id:crypto.randomUUID(),attemptId:measuredAttempt,
        nativeRunId:'run_'+'a'.repeat(32),recordedAt:experiment.created_at,...(served&&{model:served}),
        cost:'unknown',measurement:{source:'hermes_admission_usage',tokens:{total:77}}}],
        environments:[{id:crypto.randomUUID(),attemptId:allocationAttempt,source:'platform_allocation',
          durationMs:450,cost:'unknown'}]};
    },
    listApprovals:async()=>{
      const trial=execution.items.find(t=>t.run_id===runForApproval);
      const entry={runId:runForApproval,projectId,runtimeId,digest,summary:'重试后待写入的报告',
        expiresAt:new Date(Date.now()+60000).toISOString()};
      return {ok:true,nextCursor:null,items:trial?.retry?[
        {...entry,id:priorSessionId,attemptId:trial.retry.first_attempt_id,delivery:'waiting'},
        {...entry,id:member,attemptId:trial.retry.attempt_id,...(trialDecisions.length?
          {delivery:'received' as const,decision:'deny' as const}:{delivery:'waiting' as const})},
      ]:[]};
    },
    respondApproval:async (id,hash,decision)=>{
      trialDecisions.push([id,hash,decision].join('/'));
      return {ok:true,commandId:crypto.randomUUID()};
    },
    listHarnessArtifacts:async()=>({ok:true,artifacts:[]}),
    experiment:async action=>{
      if(action.action==='preview'&&action.draft.session_ids.length>3) {
        bulkPreview=action.draft.session_ids;
        return {ok:false,error:'interrupted'};
      }
      if(action.action==='availability') return {ok:true,availability:{
        organization_id:member,project_id:projectId,platform_epoch:runtimeId,
        grading:{dataset_id:runtimeId,versions:[
          {version_id:textRevision,available:57},{version_id:documentRevision,available:1},
        ]},
        items:roots.slice(0,2).map(session_id=>({session_id,mode:'dedicated' as const,ready:2,files_ready:1})),
      }};
      if(action.action==='read' && recoveringSave) {
        saveReads.push([action.projectId,action.id,action.sha256].join('/'));
        if(saveReads.length===1) return {ok:false,error:'business_unavailable'};
        if(saveReads.length===3) return {ok:false,error:'experiment_changed'};
        recoveringSave=false;
        return {ok:true,experiment:action.id===replay.draft.experiment_id?{...experiment,manifest:replay}:experiment};
      }
      if(action.action==='read') {
        experimentReads.push(action.id);
        if(historyReply==='offline') return {ok:false,error:'business_unavailable'};
        if(historyReply==='changed' && action.sha256===experiment.manifest.sha256) return {ok:false,error:'experiment_changed'};
      }
      if(action.action==='read'&&action.id===fault) return {ok:true,experiment:{...experiment,manifest:injected}};
      if(action.action==='progress'&&action.id===fault) return {ok:true,progress:structuredClone(activeFaults)};
      if(action.action==='report'&&action.id===fault) return {ok:true,report:{...completedFaults,reliability:[
        {point:'runner_pre_dispatch',ordinal:1,observation:'observed',reconciliation_seq:null},
        {point:'run_cancel',ordinal:2,observation:'observed',started_seq:4,reconciliation_seq:null},
        {point:'run_cancel',ordinal:3,observation:'not_observed',reconciliation_seq:null}]}};
      if(action.action==='rerunPreview') {
        if(action.id!==experiment.manifest.draft.experiment_id||action.sha256!==experiment.manifest.sha256) throw Error('wrong parent');
        const manifest=structuredClone(replay);
        if(incompatible) {
          const pin=manifest.candidates[1]!.pin!;
          pin.model='replacement-model';
          pin.harness_version='1.2';
          pin.limits.memory_mib*=2;
          manifest.blockers=['source_candidates'];
        }
        return {ok:true,manifest};
      }
      if(action.action==='confirm'&&action.sha256===replay.sha256) {
        saveRequests.push(action.sha256);
        recoveringSave=true;
        return {ok:false,error:'invalid_workbench_response'};
      }
      if(action.action==='progress'&&action.id===replay.draft.experiment_id) return {ok:true,progress:executionFixture(replay,'planned',0)};
      if(action.action==='reference') {
        if(action.id!==earlier.draft.experiment_id||action.sha256!==earlier.sha256||
           action.currentId!==experiment.manifest.draft.experiment_id) throw Error('wrong report identity');
        return {ok:true,reference:{manifest:earlier,report:reportFixture(earlier)}};
      }
      if(action.action==='candidateCosts') {
        const {progress,usage}=reportFixture(experiment.manifest);
        if(action.id!==progress.experiment_id||action.sha256!==progress.sha256||action.asOf!==usage.as_of||
          action.projectId!==projectId) throw Error('wrong costs snapshot');
        if(++costRequests===1) return {ok:false,error:'cursor_expired'};
        const none={admitted:0,model:null,environment:null,retry:null,grading:null,amount:null,held:null,
          settled:0,pending:0,unpriced:0,released:0};
        return {ok:true,costs:[
          {...none,admitted:1,model:'0',environment:'0.14',retry:'0.12',grading:'0.03',amount:'0.17',settled:2,unpriced:1},
          {...none,admitted:1,held:'1.75',pending:2},none,
        ]};
      }
      if(action.action==='exportExperiment'||action.action==='exportTrace') {
        if(exportError) return {ok:false,error:exportError};
        if(action.action==='exportExperiment'&&action.withEvidence&&action.ledger)
          return {ok:true,exported:true,folder:'harniqo-checked',archives:2};
        const report=reportFixture(experiment.manifest);
        return {ok:true,exported:action.id===report.progress.experiment_id && action.sha256===report.progress.sha256 &&
          action.asOf===report.usage.as_of && (action.action==='exportExperiment'||
            (action.ordinal===1 && action.runId===report.progress.items[0]!.run_id))};
      }
      if(action.action==='report') {
        if(reportError) return {ok:false,error:reportError};
        if(++reportRequests===1) {
          await new Promise<void>(resolve=>{interruptReport=resolve;});
          throw Error('report offline');
        }
        const report=reportFixture(experiment.manifest);
        report.progress.can_review=true;
        report.progress.items[0]!.judge=reportRequests===2?{id:lateJudge,state:'pending'}:
          {id:lateJudge,state:'failed',reason:'rubric_mismatch',checks:[true,false]};
        report.summary.conflicts=reportRequests===2?0:1;
        report.progress.items[0]!.review_count=2;
        report.summary.reviewed=1;
        if(awaitingGrade) {
          const first=report.progress.items[0]!;
          first.verification={id:first.verification!.id,state:'pending'};
          first.judge={id:lateJudge,state:'pending'};
          first.review_count=0;
          Object.assign(report.items[0]!,{final:'grading',delivery:'not_passed',archived:false});
          Object.assign(report.summary,{reviewed:0,conflicts:0});
          for(const group of [report.summary,report.summary.candidates[0]!])
            Object.assign(group.final,{valid:0,passed:0,delivered:0});
        }
        if(withRepetitions) {
          // #1 passed only on retry. The same task failed on #2 and was cancelled on #3.
          Object.assign(report.progress.items[1]!,{state:'succeeded',...secondResult});
          report.summary.assisted=1;
          Object.assign(report.items[1]!,{first:'task_failed',final:'task_failed',archived:true,answers:1,decisions:2,
            first_attempt_id:report.progress.items[1]!.attempt_id});
          for(const group of [report.summary,report.summary.candidates[0]!]) {
            group.first.valid=1;
            Object.assign(group.final,{valid:2,repeated:1,mixed:1});
          }
        }
        return {ok:true,report};
      }
      if(action.action==='trialRun'&&(staleRun||action.reportAsOf!==reportFixture(experiment.manifest).usage.as_of))
        return {ok:false,error:'cursor_expired'};
      if(action.action==='trialRun') return {ok:true,inputCheck,checkedGrades:['verification'],run:{id:action.runId,deploymentId,state:'succeeded',prompt:'报告样本指令',reply:'报告样本回复'}};
      if(action.action==='usage') {
        if(invalidUsagePage&&action.after===30) return {ok:false,error:'invalid_workbench_response'};
        if(staleBill && action.reportAsOf===reportFixture(experiment.manifest).usage.as_of) return {ok:false,error:'cursor_expired'};
        return {ok:true,usage:usageFixture(experiment.manifest,action.after)};
      }
      if(action.action==='progress') return progressError ? {ok:false,error:progressError}
        : {ok:true,progress:structuredClone(execution)};
      if(action.action==='evidence'||action.action==='exportEvidence') {
        const item=execution.items[action.ordinal-1]!;
        if(action.verificationId!==item.judge?.id) throw Error('wrong evidence');
        if(action.action==='exportEvidence') return {ok:true,exported:action.sha256===digest};
        return {ok:true,sha256:digest,evidence:archiveFixture(experiment.manifest,item,true)};
      }
      if(action.action==='reviews') {
        reviewReads.push(action.ordinal);
        const item=execution.items[action.ordinal-1]!;
        if(!item.verification) throw Error('ungraded');
        if(holdReviews) await new Promise<void>(resolve=>{releaseReviews=resolve;});
        const records=action.ordinal===2?[]:assessments.map(r=>({...r,ordinal:action.ordinal}));
        return {ok:true,reviews:{evidence_sha256:digest,revision:records.length,next_before:null,records,
          evidence:{experiment_id:action.id,sha256:execution.sha256,ordinal:item.ordinal,
            trial_id:reportFixture(experiment.manifest).items[item.ordinal-1]!.trial_id,run_id:item.run_id!,
            ...(item.judge?{judge:item.judge}:{}),
            agent_attempt_id:item.attempt_id!,verification:item.verification,prompt:'核对导出结果',success_condition:'内容完整',
            output:'合成复核回复 <script>1</script>',output_sha256:digest,artifact_sha256:null}}};
      }
      if(action.action==='review') {
        if(action.body.revision===1 && action.key!==savedKey && assessments.length===1) {
          assessments.unshift({...action.body,id:crypto.randomUUID(),revision:2,author_id:member,created_at:'2026-12-21T01:10:00.000Z'});
          execution.items[action.body.ordinal-1]!.review_count=2;
          throw Error('lost after commit');
        }
        if(!savedKey) {savedKey=action.key;throw Error('lost receipt');}
        if(action.key!==savedKey||action.body.decision!=='uncertain'||action.body.reason!=='需要补充材料') throw Error('changed review');
        const review={...action.body,id:crypto.randomUUID(),revision:1,author_id:member,created_at:'2026-12-21T01:00:00.000Z'};
        assessments.push(review);
        execution.items[action.body.ordinal-1]!.review_count=1;
        return {ok:true,review};
      }
      if(action.action==='control') {
        const c=action.command;
        controlPosts.push(c.action);
        if(delayedStart) {
          delayedStart=false;
          return {ok:false,error:'business_unavailable'};
        }
        if(c.administrator_reason) stopReason=c.administrator_reason;
        if(c.sha256!==execution.sha256 || c.revision!==execution.revision || action.id!==execution.experiment_id)
          throw Error('stale command');
        execution=executionFixture(experiment.manifest,c.action==='pause'?'paused':c.action==='cancel'?'cancelled':'running',c.revision+1);
        if(c.action==='start') {
          const item=execution.items.find(t=>t.ordinal>3 && t.state==='pending')!;
          const next=crypto.randomUUID();
          Object.assign(item,{run_id:runForApproval,session_id:crypto.randomUUID(),state:'waiting_approval',attempt_id:next,
            retry:{first_attempt_id:crypto.randomUUID(),attempt_id:next,reason:'not_dispatched',first_environment_ms:382}});
          execution.items[0]!.issue='PROVIDER_INTERACTIVE_RESERVE';
          execution.items[1]!.issue='PROVIDER_CONCURRENCY';
          execution.items[2]!.issue='PROVIDER_CONCURRENCY';
          for(const ordinal of [172,173,174,175]) {
            Object.assign(execution.items[ordinal-1]!,{state:ordinal===174?'stopping':'reconciling',
              run_id:crypto.randomUUID(),session_id:crypto.randomUUID(),attempt_id:crypto.randomUUID()});
          }
          execution.can_review=true;
          const graded=execution.items.find(t=>t.ordinal>4 && t.state==='pending')!;
          Object.assign(graded,{state:'succeeded',run_id:crypto.randomUUID(),session_id:crypto.randomUUID(),
            attempt_id:crypto.randomUUID(),verification:{id:crypto.randomUUID(),state:'failed',reason:'structure_mismatch',checks:[true,false]}});
          const code=execution.items.find(t=>t.ordinal>4 && t.state==='pending')!;
          Object.assign(code,{state:'succeeded',run_id:crypto.randomUUID(),session_id:crypto.randomUUID(),
            attempt_id:crypto.randomUUID(),verification:{id:crypto.randomUUID(),state:'failed',reason:'tests_failed',
              verdicts:['passed','time_limit','runtime_error','wrong_output','output_limit']}});
          const browser=execution.items.find(t=>t.ordinal>4 && t.state==='pending')!;
          const task=experiment.manifest.trials[browser.ordinal-1]!.task;
          experiment.manifest.tasks[task-1]!.judge={profile_id:crypto.randomUUID(),model:'judge-fixture',
            criteria:2,verifier_sha256:digest,version_id:crypto.randomUUID(),version_sha256:digest};
          Object.assign(browser,{judge:{id:crypto.randomUUID(),state:'passed',checks:[true,true],reason:'matched'},state:'succeeded',run_id:crypto.randomUUID(),session_id:crypto.randomUUID(),
            attempt_id:crypto.randomUUID(),verification:{id:crypto.randomUUID(),state:'failed',reason:'state_mismatch',checks:[false,true,true]}});
        }
        if(c.action==='start') throw Error('lost start IPC receipt');
        if(c.action==='pause') return {ok:false,error:'business_unavailable'};
        if(c.action==='cancel'&&!c.administrator_reason) return {ok:false,error:'invalid_workbench_response'};
        return {ok:true,progress:execution};
      }
      if(action.action==='preview'&&action.draft.purpose==='baseline') {
        const manifest=structuredClone(experiment.manifest);
        Object.assign(manifest.draft,action.draft);
        const writer=manifest.candidates[0]!;
        writer.accepts_files=true;
        writer.pin!.required_capabilities=[];
        Object.assign(writer.pin!,{stage:'stable',approval_enabled:true,capabilities:['new_session','files','tool_approval'],
          tool_policy:{read_inputs:true,write_output:'approval',clarify:false}});
        manifest.tasks[0]!.verifier='file';
        for(const task of manifest.tasks) task.version_id=task.verifier==='file'?documentRevision:textRevision;
        manifest.candidates[1]!.accepts_files=true;
        manifest.candidates[1]!.pin!.capabilities.push('files');
        manifest.candidates[1]!.issues=['release'];
        for(const t of manifest.trials) if(t.candidate===2) t.issues=['release'];
        manifest.eligible=60;
        Object.assign(manifest.budget,{project_remaining:56,organization_remaining:58,concurrent_limit:1});
        Object.assign(manifest.budget.spend!,{planned_hold:'75',remaining:'74.999999999999',verification_count:60});
        manifest.blockers=['quota','max_runs','concurrency','spend'];
        return {ok:true,manifest};
      }
      if(action.action==='preview') {
        if(action.draft.dataset_id!==runtimeId||action.draft.session_ids.join()!==roots.join()||action.draft.repetitions!==3
          ||action.draft.max_runs!==180 || !action.draft.retry_undispatched) throw Error('wrong experiment draft');
        if(holdPreview) await new Promise<void>(resolve=>{releasePreview=resolve;});
        return {ok:true,manifest:experiment.manifest};
      }
      if(action.action==='confirm') {
        if(action.sha256!==experiment.manifest.sha256) throw Error('wrong manifest digest');
        confirmed=true;
        saveRequests.push(action.sha256);
        recoveringSave=true;
        throw Error('lost IPC reply after commit');
      }
      if(action.action==='list') return {ok:true,page:{items:[{id:experiment.manifest.draft.experiment_id,
        created_at:experiment.created_at,dataset_id:runtimeId,sha256:experiment.manifest.sha256,
        planned:180,eligible:120,purpose:'exploratory'},
        {id:fault,created_at:experiment.created_at,dataset_id:runtimeId,sha256:'d'.repeat(64),planned:180,eligible:120,purpose:'reliability'},
        {id:earlier.draft.experiment_id,created_at:experiment.created_at,dataset_id:runtimeId,sha256:earlier.sha256,
          planned:180,eligible:120,purpose:'exploratory'}],next_cursor:null}};
      return {ok:true,experiment};
    },
    dataset:async action=>{
      if(action.action==='projects') return {ok:true,directory:{items:[{...ident,can_publish:true,can_submit:true},
        {...ident,project_id:other,can_publish:false,can_submit:false}],next_cursor:null}};
      if(action.action==='list') return {ok:true,page:{items:action.projectId===other?
        [{...published,name:'Protected',confidential:true,project_id:other}]:[],next_cursor:null}};
      if(action.action==='read') {
        if(action.projectId===other) return {ok:true,detail:{version:{...published,name:'Protected',confidential:true,project_id:other},tasks:null}};
        if(action.projectId!==projectId||action.id!==runtimeId||!exists) throw Error('wrong existing version');
        if(++readCount===1) return {ok:false,error:'interrupted'};
        if(readCount===2) return {ok:true,detail:{version:{...published,sha256:'a'.repeat(64)},tasks:imported}};
        return {ok:true,detail:{version:published,tasks:imported}};
      }
      if(action.action==='preview') {
        const data=JSON.parse(action.json) as import('@harniqo/client/runtime').DatasetImport;
        if(data.tasks.length!==20 || data.tasks.filter(t=>t.files.length).length!==5) throw Error('starter tasks');
        const tasks=data.tasks.map(({files,verifier,...t})=>({...t,files:files.map(({base64,...f})=>f),
          verifier:verifier.kind,input_sha256:digest,verifier_sha256:digest}));
        imported=tasks;
        return {ok:true,preview:{...v,tasks,existing_id:exists?runtimeId:null}};
      }
      if(action.projectId!==projectId||action.digest!==digest) throw Error('wrong preview');
      if(++retries===1) return {ok:false,error:'interrupted'};
      exists=true;
      return {ok:true,published};
    },
  };
  Object.assign(api,extra);
  // The same label can belong to different deployments, including ones outside this project.
  const pool=Array.from({length:33},(_,i)=>({...targets[0]!,id:crypto.randomUUID(),sessionId:crypto.randomUUID(),
    name:'Shared',harness:i<26?`plugin-lab-${i}` as const:'hermes' as const}));
  const editBatch=(task_count=20)=>tree.render(<ExperimentEditor projectId={projectId} errorMessage={code=>code}
    denied={()=>{}} version={{...published,task_count}} targets={[...pool,{...targets[0]!,projectId:other},
      {...targets[1]!,canSubmit:false},{...targets[2]!,handoffMode:'reserved'}]}/>);
  editBatch();
  const boxes=()=>[...root.querySelectorAll<HTMLInputElement>('.experiment-targets input[type=checkbox]')];
  await until('all 33 permitted deployments, no implicit subset',()=>boxes().length===33&&
    textIncludes(pool[31]!.id)&&!enabled('添加匹配部署（33）')&&!enabled('预检实验'));
  boxes()[31]!.click();
  const search=root.querySelector<HTMLInputElement>('.experiment-editor input[type=search]')!;
  const filterTargets=(value:string)=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(search,value);
    search.dispatchEvent(new Event('input',{bubbles:true}));
  };
  filterTargets('PLUGIN-LAB-');
  await until('filter plugins without losing the first selection',()=>boxes().length===26&&enabled('添加匹配部署（26）'));
  click('添加匹配部署（26）');
  await until('26 plus the selected native target',()=>textIncludes('已选 27 / 32')&&boxes().every(t=>t.checked));
  filterTargets('shared');
  await until('preserve order when adding more',()=>boxes().length===33&&boxes()[31]!.checked&&!enabled('添加匹配部署（6）'));
  for(const item of boxes().slice(26,31)) item.click();
  await until('32 deployment limit',()=>boxes()[32]!.disabled&&textIncludes('计划 1920 项'));
  filterTargets(pool[31]!.id);
  await until('find exact deployment',()=>boxes().length===1&&boxes()[0]!.checked);
  editBatch(43);
  await until('total cap still applies',()=>textIncludes('最多 4096 项')&&!enabled('预检实验'));
  editBatch();
  await until('batch ready for preview',()=>enabled('预检实验'));
  click('预检实验');
  await until('ordered draft across filters',()=>textIncludes('interrupted')&&bulkPreview?.join()===
    [pool[31]!,...pool.slice(0,31)].map(t=>t.sessionId).join());
  click('清空选择');
  await until('clear hidden candidates too',()=>textIncludes('已选 0 / 32')&&!enabled('预检实验'));
  const renderCandidates=(paused=-1)=>tree.render(<PendingNavigation><Datasets errorMessage={code=>code}
    targets={targets.map((t,i)=>({...t,canSubmit:i!==paused}))}/>
    <PendingInbox><ProjectInteractions><ToolApprovals waiting={false}/></ProjectInteractions></PendingInbox></PendingNavigation>);
  renderCandidates();
  await until('dataset panel',()=>textIncludes('批量评测 · 任务集'));
  root.querySelector<HTMLElement>('.datasets > summary')!.click();
  await until('empty dataset page',()=>textIncludes('项目还没有已发布的任务集'));
  const publish=()=>Array.from(root.querySelectorAll('button')).find(b=>b.textContent==='发布任务集 v1');
  click('载入单题纯文本示例');
  await until('single text example',()=>!!root.querySelector('textarea')?.value.includes('Mixed text'));
  const textSample=JSON.parse(root.querySelector('textarea')!.value);
  const [task]=textSample.tasks;
  if(!textSample.confidential || textSample.tasks.length!==1 || task.files.length || task.require_approval ||
    task.prompt!=='Return the sum of 17 and 8 as digits.' || task.verifier.kind!=='exact_text' ||
    task.verifier.expected!=='25') throw Error('text-only task');
  click('载入模型评审示例');
  await until('judge example',()=>!!root.querySelector('textarea')?.value.includes('"rubric"'));
  click('载入浏览器预约示例');
  await until('browser example',()=>!!root.querySelector('textarea')?.value.includes('page.html'));
  click('载入 Python 代码测试示例');
  await until('code examples',()=>!!root.querySelector('textarea')?.value.includes('solution.py'));
  click('载入 4 项文件与办公文档示例');
  await until('document examples',()=>!!root.querySelector('textarea')?.value.includes('brief.pptx'));
  click('载入 20 项示例');
  await until('starter data',()=>!!root.querySelector('textarea')?.value.includes('Harniqo Starter 20'));
  click('校验并预览');
  await until('dataset review',()=>textIncludes('orders.txt') && !!publish()?.disabled);
  const sample=root.querySelector<HTMLSelectElement>('.datasets article select')!;
  sample.value='1';
  sample.dispatchEvent(new Event('change',{bubbles:true}));
  await until('dataset sample switch',()=>textIncludes('inventory.txt'));
  root.querySelector<HTMLInputElement>('.datasets input[type=checkbox]')!.click();
  await until('rights confirmed',()=>publish()?.disabled===false);
  const fileInput=root.querySelector<HTMLInputElement>('.datasets input[type=file]')!;
  const importFile=(data:BlobPart)=>{
    const transfer=new DataTransfer();
    transfer.items.add(new File([data],'dataset.json',{type:'application/json'}));
    fileInput.files=transfer.files;
    fileInput.dispatchEvent(new Event('change',{bubbles:true}));
  };
  const editor=root.querySelector<HTMLTextAreaElement>('.datasets textarea')!;
  const draft=editor.value;
  for(const [bytes,reason] of [[new Uint8Array(1048577),'1 MiB'],[new Uint8Array([255]),'UTF-8'],
    ['  ','文件为空'],['{"broken":','格式错误'],['{"tasks":[]}','非空 tasks']] as const) {
    importFile(bytes);
    await until('invalid import preserves draft and cancels approval: '+reason,()=>
      !!root.querySelector('.datasets [role=alert]')?.textContent?.includes(reason)
      &&editor.value===draft&&!publish()&&enabled('校验并预览'));
    if(retries!==0) throw Error('invalid upload published draft');
  }
  importFile(JSON.stringify(JSON.parse(draft)));
  await until('valid import replaces draft',()=>editor.value!==draft&&editor.value.includes('Harniqo Starter 20'));
  click('校验并预览');
  await until('replacement needs fresh approval',()=>!!publish()?.disabled);
  root.querySelector<HTMLInputElement>('.datasets input[type=checkbox]')!.click();
  await until('replacement approved',()=>publish()?.disabled===false);
  click('发布任务集 v1');
  await until('lost publication receipt',()=>textIncludes('interrupted'));
  click('发布任务集 v1');
  await until('saved dataset',()=>textIncludes('已发布 Harniqo Starter 20') && !publish() && root.querySelector('textarea')?.value==='');
  for(const option of [...root.querySelectorAll<HTMLInputElement>('.experiment-editor input[type=checkbox]')].slice(0,3)) option.click();
  await until('planned 180',()=>textIncludes('计划 180 项'));
  const retry=root.querySelectorAll<HTMLInputElement>('.experiment-editor input[type=checkbox]')[4]!;
  if(retry.checked) throw Error('retry must be opt-in');
  retry.click();
  const purpose=root.querySelector<HTMLSelectElement>('.experiment-editor select')!;
  purpose.value='reliability';purpose.dispatchEvent(new Event('change',{bubbles:true}));
  await until('missing samples',()=>textIncludes('请标记至少一项可靠性样本'));
  const enterFault=(index:number,value:string)=>{
    const input=root.querySelectorAll<HTMLInputElement>('.experiment-samples input')[index]!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,value);
    input.dispatchEvent(new Event('input',{bubbles:true}));
  };
  enterFault(0,'1');enterFault(1,'1');
  await until('overlap',()=>textIncludes('试验 1 已标记'));
  enterFault(1,'2');
  await until('preview sample',()=>textIncludes('#2 · 任务 1 / 候选 1 / 重复 2')&&!textIncludes('试验 1 已标记'));
  enterFault(1,'7');
  await until('marker on third candidate',()=>textIncludes('#7 · 任务 1 / 候选 3 / 重复 1'));
  const lastCandidate=root.querySelectorAll<HTMLInputElement>('.experiment-editor input[type=checkbox]')[2]!;
  lastCandidate.click();
  await until('changed marker needs review',()=>textIncludes('#7 · 任务 2 / 候选 1 / 重复 1')
    &&enabled('确认新的样本对应关系')&&!enabled('预检实验'));
  click('确认新的样本对应关系');
  await until('marker accepted',()=>enabled('预检实验'));
  lastCandidate.click();
  await until('restoring width also moves markers',()=>enabled('确认新的样本对应关系')&&!enabled('预检实验'));
  click('确认新的样本对应关系');
  await until('marker restored',()=>enabled('预检实验')&&textIncludes('#7 · 任务 1 / 候选 3 / 重复 1'));
  purpose.value='baseline';purpose.dispatchEvent(new Event('change',{bubbles:true}));
  await until('prepare baseline',()=>!root.querySelector('.experiment-samples')&&enabled('预检实验'));
  const limits=(concurrency:string,runs:string,cap:string)=>{
    for(const [name,value] of [['最大并发',concurrency],['运行次数上限',runs],['金额上限',cap]] as const) {
      const input=[...root.querySelectorAll<HTMLInputElement>('.experiment-editor input')]
        .find(node=>node.closest('label')?.textContent?.startsWith(name))!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(input,value);
      input.dispatchEvent(new Event('input',{bubbles:true}));
    }
  };
  limits('3','59','72.5');
  click('预检实验');
  await until('separate baseline limits',()=>textIncludes('可执行 60 · 不兼容 120')&&
    textIncludes('项目剩余次数还差 4 次')&&textIncludes('组织剩余次数还差 2 次')&&textIncludes('实验运行次数上限还差 1 次')&&
    textIncludes('平台并发上限还差 2 个名额')&&textIncludes('项目可用余额还差 0.000000000001 USD')&&
    textIncludes('实验金额上限还差 2.5 USD')&&!enabled('确认保存实验'));
  await until('only eligible repetitions need workspaces',()=>textIncludes('需要 60 个')&&textIncludes('至少还需 58 个')
    &&root.querySelectorAll('.workspace-readiness li').length===1);
  await until('only eligible tasks count toward each grading revision',()=>
    textIncludes('文件结构 · 最多需要 3 个 · 预计可用 1 个 · 还缺 2 个')&&
    textIncludes('文本匹配 · 最多需要 57 个 · 预计可用 57 个')&&
    root.querySelectorAll('.grading-readiness [data-available]').length===2);
  const conditions=root.querySelector('.experiment-matrix .candidate-conditions')!;
  if(!conditions.textContent?.includes('端点引用 2 组')||!conditions.textContent.includes('推理参数 2 组')||!conditions.textContent.includes('未固定配置 1 个')||
    conditions.querySelector('tbody tr:last-child td')?.textContent!=='未知') throw Error('unavailable pin compared as known');
  const issue=root.querySelector<HTMLSelectElement>('.experiment-matrix select')!;
  issue.value='approval';issue.dispatchEvent(new Event('change',{bubbles:true}));
  await until('only the writer needs output approval on task one',()=>textIncludes('要求审批 3')&&textIncludes('匹配 3 / 180')&&
    [...root.querySelectorAll('.experiment-matrix table[aria-label="计划试验明细"] tbody tr')].map(row=>row.firstElementChild?.textContent).join() === '1,2,3'&&
    textIncludes('写入产物需审批'));
  issue.value='issue-release';issue.dispatchEvent(new Event('change',{bubbles:true}));
  await until('find excluded preview release',()=>textIncludes('发布阶段不匹配 · 60 项')&&textIncludes('匹配 60 / 180')&&
    root.querySelector('.experiment-matrix table[aria-label="计划试验明细"] tbody tr')?.firstElementChild?.textContent==='4');
  const onlyFirst=root.querySelector<HTMLSelectElement>('.experiment-matrix select[aria-label="筛选候选"]')!;
  onlyFirst.value='1';onlyFirst.dispatchEvent(new Event('change',{bubbles:true}));
  await until('exclusion follows candidate filter',()=>textIncludes('发布阶段不匹配 · 0 项')&&textIncludes('没有匹配项。'));
  const releases=root.querySelector('[aria-label="发布阶段受限的候选"]');
  if(releases?.querySelectorAll('button').length!==1 || !releases.textContent?.includes('Service B · octop 1.0')
    || !releases.textContent.includes('目录预览版') || !releases.textContent.includes('目录稳定版'))
    throw Error('baseline must identify the excluded release and how to replace it');
  click('查看候选 2 的 60 项试验');
  await until('navigate to original excluded trials without modifying baseline',()=>onlyFirst.value==='2'
    && issue.value==='issue-release' && document.activeElement===issue && textIncludes('匹配 60 / 180')
    && root.querySelector('.experiment-matrix table[aria-label="计划试验明细"] tbody tr')?.firstElementChild?.textContent==='4'
    && purpose.value==='baseline' && !enabled('确认保存实验'));
  if(confirmed||controlPosts.length) throw Error('a blocked preflight must not create or start an experiment');
  limits('1','','');
  purpose.value='exploratory';purpose.dispatchEvent(new Event('change',{bubbles:true}));
  await until('markers hidden',()=>!root.querySelector('.experiment-samples'));
  click('预检实验');
  await until('matrix separates unavailable',()=>textIncludes('可执行 120 · 不兼容 60') && textIncludes('含 120 次独立评分，每次 0.25 USD') && textIncludes('确认保存实验'));
  if(!textIncludes('目录预览版') || !textIncludes('委派组合不计入原生支持') || !textIncludes('停止保证 · 无'))
    throw Error('experiment release scope');
  const filter=root.querySelector<HTMLSelectElement>('.experiment-matrix select')!;
  filter.value='approval';filter.dispatchEvent(new Event('change',{bubbles:true}));
  await until('all repeats of the deployment requiring approval',()=>textIncludes('要求审批 60')&&
    textIncludes('匹配 60 / 180')&&textIncludes('部署要求审批能力'));
  filter.value='incompatible';filter.dispatchEvent(new Event('change',{bubbles:true}));
  await until('only failed preflight',()=>root.querySelectorAll('.experiment-matrix table[aria-label="计划试验明细"] tbody tr').length===30
    && root.querySelector('.experiment-matrix table[aria-label="计划试验明细"] tbody tr')?.textContent?.includes('执行配置不可用')===true);
  const selectMatrix=(label:string,value:string)=>{
    const field=root.querySelector<HTMLSelectElement>('.experiment-matrix select[aria-label="'+label+'"]');
    if(!field) throw Error('missing matrix filter '+label);
    field.value=value;
    field.dispatchEvent(new Event('change',{bubbles:true}));
  };
  selectMatrix('筛选任务','20');
  selectMatrix('筛选候选','3');
  selectMatrix('筛选重复序号','3');
  const visibleTrials=()=>[...root.querySelectorAll('.experiment-matrix table[aria-label="计划试验明细"] tbody tr')].map(row=>row.firstElementChild?.textContent);
  await until('locate incompatible trial 180',()=>textIncludes('匹配 1 / 180')&&visibleTrials().join()==='180');
  selectMatrix('筛选候选','1');
  await until('empty intersection',()=>textIncludes('匹配 0 / 180') && !visibleTrials().length);
  filter.value='all';filter.dispatchEvent(new Event('change',{bubbles:true}));
  await until('locate first candidate last repetition',()=>visibleTrials().join()==='174' &&
    !!root.querySelector('.experiment-matrix table[aria-label="计划试验明细"] tbody')?.textContent?.includes('Service A'));
  click('清除明细筛选');
  await until('restore all trials',()=>textIncludes('匹配 180 / 180')&&visibleTrials().length===30&&visibleTrials()[0]==='1');
  const all=root.querySelectorAll<HTMLInputElement>('.experiment-editor input[type=checkbox]')[3]!;
  all.click();
  await until('invalidate preview',()=>!textIncludes('确认保存实验'));
  all.click();
  click('预检实验');
  await until('ready to confirm',()=>textIncludes('确认保存实验'));
  renderCandidates(1);
  await until('paused candidate preserves the full draft',()=>textIncludes('计划 180 项')&&enabled('移除失效候选')
    &&!enabled('预检实验')&&!textIncludes('确认保存实验'));
  renderCandidates();
  await until('restoration requires a new preview',()=>enabled('预检实验')&&!textIncludes('确认保存实验')&&textIncludes('计划 180 项'));
  holdPreview=true;
  click('预检实验');
  await until('pending matrix',()=>!!releasePreview);
  renderCandidates(2);
  await until('pause while previewing',()=>textIncludes('移除失效候选')&&textIncludes('计划 180 项'));
  renderCandidates();
  await until('restore before reply',()=>!textIncludes('移除失效候选'));
  holdPreview=false;
  releasePreview!();
  await until('late preview discarded',()=>textIncludes('候选已变化，请重新预检。')&&enabled('预检实验')&&!textIncludes('确认保存实验'));
  renderCandidates(2);
  await until('remove third candidate explicitly',()=>enabled('移除失效候选'));
  click('移除失效候选');
  await until('only explicit removal shrinks plan',()=>textIncludes('计划 120 项')&&enabled('预检实验'));
  renderCandidates();
  await until('restored candidate stays unselected',()=>textIncludes('Candidate 2')&&textIncludes('计划 120 项'));
  root.querySelectorAll<HTMLInputElement>('.experiment-editor input[type=checkbox]')[2]!.click();
  await until('third candidate reselected',()=>textIncludes('计划 180 项')&&enabled('预检实验'));
  if(confirmed||controlPosts.length) throw Error('candidate refresh submitted an experiment');
  click('预检实验');
  await until('fresh matrix',()=>textIncludes('确认保存实验'));
  click('确认保存实验');
  await until('lost experiment receipt offers a read-only check',()=>enabled('核对保存结果'));
  if(enabled('确认保存实验') || controlPosts.length) throw Error('unconfirmed save permits a second submission');
  window.dispatchEvent(new Event('online'));
  await until('experiment receipt',()=>confirmed && textIncludes('已保存实验清单') && !textIncludes('确认保存实验'));
  const saveIdentity=(m:typeof experiment.manifest)=>[projectId,m.draft.experiment_id,m.sha256].join('/');
  if(saveReads.join()!==[saveIdentity(experiment.manifest),saveIdentity(experiment.manifest)].join()||
    saveRequests.join()!==experiment.manifest.sha256||controlPosts.length) throw Error('reconnect repeated or changed save');
  await until('start available',()=>textIncludes('启动实验'));
  click('启动实验');
  await until('charge confirmation',()=>textIncludes('将按清单派发 120 项试验'));
  progressError='business_unavailable';
  click('确认启动实验');
  await until('start receipt and first read lost',()=>textIncludes('15 秒后自动查询')&&!enabled('启动实验'));
  progressError=undefined;
  window.dispatchEvent(new Event('online'));
  await until('unconfirmed start',()=>textIncludes('尚未确认启动实验') && !enabled('确认启动实验'));
  if(controlPosts.join()!=='start'||enabled('启动实验')) throw Error('repeated uncertain start');
  click('刷新进度');
  await until('explicit start available again',()=>enabled('启动实验'));
  click('启动实验');
  await until('confirm start again',()=>enabled('确认启动实验'));
  // The start commits. Its receipt and the first reconciliation read are
  // both lost while the computer stays online. Only a GET may follow.
  const originalTimeout=window.setTimeout;
  const resumeReads:(()=>void)[]=[];
  window.setTimeout=((fn:TimerHandler,ms?:number,...args:unknown[])=>{
    if(ms!==15000 || typeof fn!=='function') return originalTimeout(fn,ms,...args);
    resumeReads.push(()=>fn(...args));
    return -resumeReads.length;
  }) as typeof window.setTimeout;
  try {
    progressError='business_unavailable';
    click('确认启动实验');
    await until('unreachable after committed start schedules a read',()=>
      textIncludes('15 秒后自动查询') && resumeReads.length===1);
    if(controlPosts.join()!=='start,start'||enabled('启动实验')) throw Error('outage allowed a repeated start');
    progressError=undefined;
    resumeReads.shift()!();
  } finally {window.setTimeout=originalTimeout;}
  await until('started',()=>textIncludes('暂停派发') && textIncludes('已重新读取进度') && textIncludes('执行中 · 计划 180'));
  if(controlPosts.join()!=='start,start'||resumeReads.length) throw Error('reconciliation repeated the start');
  await until('pool limits explained',()=>textIncludes('模型服务商并发已满 · 2 项') &&
    textIncludes('模型服务商剩余名额已为交互运行预留 · 1 项'));
  const unresolved=()=>root.querySelector('[aria-label="正在核对的试验"]');
  const entries=()=>[...unresolved()?.querySelectorAll('li')??[]].map(li=>li.textContent);
  if(entries().length!==2 || !entries()[0]?.includes('Service A · Hermes') || !entries()[1]?.includes('Service B · Octop'))
    throw Error('unconfirmed trials missing from the candidate summary');
  selectMatrix('筛选任务','1');
  selectMatrix('筛选重复序号','3');
  click('查看候选 1 的 2 项核对记录');
  const trialTable=()=>root.querySelector('table[aria-label="计划试验明细"]')!;
  await until('locate unconfirmed trials across pages',()=>visibleTrials().join()==='172,173'
    && document.activeElement===root.querySelector('.experiment-matrix select')
    && trialTable().textContent?.includes(execution.items[171]!.run_id!)===true
    && !trialTable().textContent?.includes(execution.items[173]!.run_id!));
  click('查看候选 2 的 1 项核对记录');
  await until('locate peer without submitting',()=>visibleTrials().join()==='175' &&
    trialTable().textContent?.includes(execution.items[174]!.attempt_id!)===true);
  const tracked=execution.items[174]!;
  const gradeId=crypto.randomUUID();
  Object.assign(tracked,{state:'succeeded',verification:{id:gradeId,state:'passed',reason:'matched'}});
  Object.assign(execution.items[175]!,{state:'reconciling',run_id:crypto.randomUUID(),session_id:crypto.randomUUID(),
    attempt_id:crypto.randomUUID()});
  click('刷新进度');
  await until('keep the selected row and grade when another trial begins reconciling',()=>
    visibleTrials().join()==='175' && trialTable().textContent?.includes(gradeId)===true
    && trialTable().textContent?.includes(tracked.run_id!)===true && trialTable().textContent?.includes('运行成功')===true
    && textIncludes('其中 0 项仍在核对') && textIncludes('可复核 4 项 · 未复核 4 项'));
  const liveFilter=root.querySelector<HTMLSelectElement>('.experiment-matrix select')!;
  liveFilter.value='reconciling';
  liveFilter.dispatchEvent(new Event('change',{bubbles:true}));
  await until('live filter shows the new outstanding trial only',()=>visibleTrials().join()==='176');
  if(controlPosts.join()!=='start,start') throw Error('drill down repeated an experiment command');
  click('清除明细筛选');
  await until('restore all experiment rows',()=>textIncludes('匹配 180 / 180 项试验'));
  root.querySelector<HTMLElement>('.trial-reviews summary')!.click();
  click('随机抽取未复核项');
  await until('review sample',()=>textIncludes('合成复核回复 <script>1</script>')&&!root.querySelector('.trial-reviews script'));
  const assessment=root.querySelector<HTMLSelectElement>('.trial-reviews article select')!;
  assessment.value='uncertain';
  assessment.dispatchEvent(new Event('change',{bubbles:true}));
  const comment=root.querySelector<HTMLTextAreaElement>('.trial-reviews textarea')!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(comment,'需要补充材料');
  comment.dispatchEvent(new Event('input',{bubbles:true}));
  await until('review ready',()=>!!root.querySelector('.trial-reviews fieldset button:enabled'));
  click('保存人审意见');
  await until('uncertain receipt',()=>textIncludes('保留原意见重试'));
  click('刷新人审记录');
  await until('unchanged read preserves pending request',()=>!textIncludes('保留原意见重试')&&comment.value==='需要补充材料'&&!comment.matches(':disabled'));
  click('保存人审意见');
  // The random sample can be on another page, including the just-resolved trial 175.
  const reviewed=experiment.manifest.trials[reviewReads.at(-1)! - 1]!;
  selectMatrix('筛选任务',String(reviewed.task));
  await until('review retained',()=>[...trialTable().querySelectorAll('tbody tr')].some(row=>
    row.firstElementChild?.textContent===String(reviewed.ordinal)&&row.textContent?.includes('已人审 1 次'))&&
    textIncludes('原评分已保留')&&textIncludes('第 1 条 · 无法判断'));
  click('清除明细筛选');
  assessment.value='fail';
  assessment.dispatchEvent(new Event('change',{bubbles:true}));
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(comment,'补充材料后仍未通过');
  comment.dispatchEvent(new Event('input',{bubbles:true}));
  await until('append without refresh',()=>enabled('保存人审意见'));
  click('保存人审意见');
  await until('uncertain after commit',()=>textIncludes('保留原意见重试'));
  click('刷新人审记录');
  await until('check newer record before appending',()=>textIncludes('第 2 条 · 未通过')&&!textIncludes('人审意见已保存'));
  if(!comment.matches(':disabled')||comment.value!=='补充材料后仍未通过'||assessments.length!==2)
    throw Error('stale draft silently rebased');
  holdReviews=true;
  click('刷新人审记录');
  await until('block editing during refresh',()=>!!releaseReviews&&!enabled('核对后继续编辑'));
  releaseReviews!();
  await until('unchanged second refresh keeps conflict',()=>enabled('核对后继续编辑'));
  click('核对后继续编辑');
  await until('explicit draft reconciliation',()=>!comment.matches(':disabled')&&comment.value==='补充材料后仍未通过');
  click('放弃草稿并返回抽样');
  await until('remaining samples include the recovered grade',()=>textIncludes('可复核 4 项 · 未复核 3 项'));
  const waitFilter=root.querySelector<HTMLSelectElement>('.experiment-matrix select')!;
  waitFilter.value='failedScore';
  waitFilter.dispatchEvent(new Event('change',{bubbles:true}));
  await until('failed grades with ordered evidence',()=>root.querySelectorAll('.experiment-matrix table[aria-label="计划试验明细"] tbody tr').length===3
    && textIncludes('模型评审通过，客观评分仍为未通过。') && textIncludes('附加模型评审 · 通过 · judge-fixture')
    && root.querySelectorAll('[aria-label="模型评审结果"] li').length===2
    && textIncludes('浏览器最终状态与目标不符') && textIncludes('评分未通过 · 2/3 项')
    && textIncludes('评分未通过 · 1/5 个用例') && textIncludes('执行超时') && textIncludes('输出超限')
    && root.querySelectorAll('[aria-label="代码测试结果"] li').length===5
    && textIncludes('评分未通过 · 1/2 项') && root.querySelectorAll('[aria-label="评分检查项"] li').length===5);
  const judgeEvidence=Array.from(root.querySelectorAll('details')).find(node=>
    node.querySelector(':scope > summary')?.textContent?.includes('附加模型评审 · 通过 · judge-fixture'))!;
  judgeEvidence.querySelector<HTMLElement>('summary')!.click();
  judgeEvidence.querySelector<HTMLButtonElement>('.verification-file button')!.click();
  await until('verified judge file',()=>textIncludes('归档已核对 · 1 分') && textIncludes('输入 43 / 输出 7 tokens')
    && textIncludes('已强制停止并确认实例不存在'));
  click('保存评分证据 JSON');
  await until('verified judge download',()=>textIncludes('文件摘要与归档一致'));
  waitFilter.value='retry';
  waitFilter.dispatchEvent(new Event('change',{bubbles:true}));
  await until('retry retains first receipt',()=>root.querySelectorAll('.experiment-matrix table[aria-label="计划试验明细"] tbody tr').length===1
    && textIncludes('已重试 1 项') && textIncludes('已确认未下发') && textIncludes('环境占用 382 毫秒')
    && textIncludes(execution.items.find(t=>t.retry)!.retry!.first_attempt_id));
  click('查看试验待办');
  const retried=execution.items.find(t=>t.retry)!;
  const trialLabel='试验 4 · 候选 2 · Service B · Octop · 第 1 次重复 · 重试';
  await until('trial approval on retry attempt',()=>!!document.activeElement?.matches('[aria-label="工具审批"] article')
    && document.activeElement.textContent.includes('重试后待写入的报告')
    && document.activeElement.textContent.includes(trialLabel));
  const currentCard=document.activeElement as HTMLElement;
  if(currentCard.dataset.attempt!==retried.retry!.attempt_id ||
    root.querySelector('[aria-label="工具审批"] article')?.textContent.includes(trialLabel))
    throw Error('retry approval matched the first attempt');
  Array.from(currentCard.querySelectorAll('button')).find(b=>b.textContent==='拒绝')!.click();
  await until('retry decision receipt',()=>Array.from(root.querySelectorAll<HTMLElement>('[aria-label="工具审批"] article'))
    .some(el=>el.dataset.attempt===retried.retry!.attempt_id && el.textContent.includes('已拒绝 · 执行端已接收决定')));
  if(trialDecisions.join()!==[member,digest,'deny'].join('/')) throw Error('wrong trial approval');
  click('返回原任务');
  await until('return to filtered experiment',()=>document.activeElement?.textContent==='查看试验待办' && waitFilter.value==='retry');
  waitFilter.value='waiting';
  waitFilter.dispatchEvent(new Event('change',{bubbles:true}));
  await until('only constrained trials',()=>root.querySelectorAll('.experiment-matrix table[aria-label="计划试验明细"] tbody tr').length===3);
  click('暂停派发');
  await until('paused',()=>textIncludes('恢复派发') && textIncludes('已重新读取进度'));
  if(unresolved()) throw Error('stale candidate summary after a progress refresh');
  progressError='business_unavailable';
  click('刷新进度');
  await until('paused experiment offline',()=>!!root.querySelector('.experiment-execution [role=alert]') && !enabled('恢复派发'));
  // Already admitted trials continue during a pause. Only one has no grade.
  Object.assign(execution.items[0]!,{state:'succeeded',session_id:crypto.randomUUID(),run_id:missingRun});
  Object.assign(execution.items[1]!,{state:'succeeded',session_id:crypto.randomUUID(),run_id:crypto.randomUUID(),
    attempt_id:crypto.randomUUID(),verification:{id:crypto.randomUUID(),state:'pending'}});
  progressError=undefined;
  window.dispatchEvent(new Event('online'));
  await until('reconnect reads the paused experiment without resuming it',()=>enabled('恢复派发'));
  if(controlPosts.join()!=='start,start,pause') throw Error('replayed a control on reconnect');
  await until('missing primary grade separate from pending',()=>textIncludes('待出分 1 · 缺少评分 1'));
  waitFilter.value='missingScore';
  waitFilter.dispatchEvent(new Event('change',{bubbles:true}));
  await until('locate only ungraded success',()=>visibleTrials().join()==='1' && textIncludes(missingRun)
    && textIncludes('暂无评分记录') && textIncludes('匹配 1 / 180'));
  waitFilter.value='waiting';
  waitFilter.dispatchEvent(new Event('change',{bubbles:true}));
  click('恢复派发');
  await until('resumed',()=>textIncludes('执行中 · 计划 180') && execution.revision===3);
  await until('capacity cleared',()=>!textIncludes('模型服务商并发已满') && textIncludes('没有匹配项'));
  click('取消实验');
  await until('cancel confirmation',()=>textIncludes('确认取消实验'));
  click('确认取消实验');
  await until('cancelled and denominator preserved',()=>textIncludes('已取消 120')&&textIncludes('不兼容 60')&&!textIncludes('启动实验'));
  if(!textIncludes('已重新读取进度') || controlPosts.join()!=='start,start,pause,resume,cancel')
    throw Error('uncertain experiment control was replayed');
  // A finished Run can precede its Harbor receipt. Advance only the grading clock.
  const schedule=window.setTimeout;
  const ticks:(()=>void)[]=[];
  const delays:number[]=[];
  window.setTimeout=((fn:TimerHandler,ms?:number,...args:unknown[])=>{
    if((ms!==15000 && ms!==30000 && ms!==60000) || typeof fn!=='function') return schedule(fn,ms,...args);
    delays.push(ms);
    ticks.push(()=>fn(...args));
    return -ticks.length;
  }) as typeof window.setTimeout;
  try {
    const trial=execution.items[0]!;
    Object.assign(trial,{state:'succeeded',session_id:crypto.randomUUID(),run_id:missingRun,attempt_id:crypto.randomUUID()});
    click('刷新进度');
    await until('terminal run without a receipt must schedule a grade refresh',()=>
      textIncludes('待出分 0 · 缺少评分 1') && ticks.length===1);
    const id=crypto.randomUUID();
    trial.verification={id,state:'pending'};
    ticks.shift()!();
    await until('late grade queued',()=>textIncludes('待出分 1 · 缺少评分 0') && ticks.length===1);
    waitFilter.value='pendingScore';
    waitFilter.dispatchEvent(new Event('change',{bubbles:true}));
    await until('locate only queued grades',()=>visibleTrials().join()==='1' && textIncludes('等待评分'));
    // The platform may go away while this computer stays online. No browser
    // online event will fire when the service comes back.
    progressError='business_unavailable';
    ticks.shift()!();
    await until('unreachable platform retains queued grade and schedules a read',()=>
      !!root.querySelector('.experiment-execution [role=alert]') && ticks.length===1
        && visibleTrials().join()==='1' && delays.at(-1)===15000);
    ticks.shift()!();
    await until('second outage slows polling',()=>ticks.length===1 && delays.at(-1)===30000);
    for(let n=0;n<2;n++) {
      ticks.shift()!();
      await until('sustained outage caps retries at one per minute',()=>ticks.length===1 && delays.at(-1)===60000
        && textIncludes('60 秒后自动查询'));
    }
    progressError=undefined;
    trial.verification={id,state:'running'};
    ticks.shift()!();
    await until('grade leaves queue after service recovery',()=>textIncludes('没有匹配项') && ticks.length===1
      && !root.querySelector('.experiment-execution [role=alert]') && delays.at(-1)===15000);
    waitFilter.value='runningScore';
    waitFilter.dispatchEvent(new Event('change',{bubbles:true}));
    await until('locate running grade',()=>visibleTrials().join()==='1' && textIncludes('评分中'));
    progressError='invalid_workbench_response';
    ticks.shift()!();
    await until('unexpected response requires manual refresh',()=>
      !!root.querySelector('.experiment-execution [role=alert]') && !textIncludes('秒后自动查询'));
    if(ticks.length) throw Error('retried an invalid progress response');
    progressError=undefined;
    trial.verification={id,state:'passed',reason:'matched'};
    click('刷新进度');
    await until('late grade complete',()=>textIncludes('独立评分 · 通过 1') && textIncludes('没有匹配项'));
    waitFilter.value='waiting';
    waitFilter.dispatchEvent(new Event('change',{bubbles:true}));
    if(ticks.length || controlPosts.join()!=='start,start,pause,resume,cancel') throw Error('unexpected grade poll or control');
  } finally {window.setTimeout=schedule;}
  execution={...executionFixture(experiment.manifest,'paused',5),can_control:false,can_delegate_stop:true};
  click('刷新进度');
  await until('delegate paused execution',()=>textIncludes('代停实验'));
  if(textIncludes('恢复派发')||textIncludes('取消实验')) throw Error('author rights leaked');
  root.querySelector<HTMLInputElement>('.experiment-execution input[name=reason]')!.value='资源维护';
  click('代停实验');
  await until('confirm delegated stop',()=>textIncludes('确认代停实验') && textIncludes('代停原因 · 资源维护'));
  if(stopReason) throw Error('stopped before confirmation');
  click('确认代停实验');
  await until('cancelled by maintainer',()=>stopReason==='资源维护' && textIncludes('已取消 120'));
  click('查看实验用量与费用');
  await until('adjusted charge',()=>textIncludes('已结算 1 项 · 0.14 USD')&&textIncludes('更正前 0.75 USD')
    &&textIncludes('执行及评分已结算合计 0.17 USD')&&textIncludes('客观评分 · 已结算 0.03 USD')&&textIncludes('更正前 0.08 USD')
    &&textIncludes('环境占用（毫秒） 901')&&textIncludes('模型 0 USD')&&textIncludes('总 token 未知'));
  invalidUsagePage=true;
  click('下一页费用');
  await until('unverified next page hides previous figures',()=>textIncludes('试验 31–60 的费用未通过核对')
    &&!textIncludes('执行及评分已结算合计')&&!textIncludes('更正前 0.75 USD'));
  invalidUsagePage=false;
  click('重新核对费用');
  await until('cost page retains totals',()=>textIncludes('试验 31–60 / 180')&&textIncludes('已结算 1 项 · 0.14 USD')
    &&textIncludes('评分已结算 1 项 · 0.03 USD')&&!textIncludes('更正前 0.08 USD')&&!textIncludes('更正前 0.75 USD'));
  click('收起费用');
  const reportButton=(name:string)=>Array.from(root.querySelectorAll<HTMLButtonElement>('.experiment-report button'))
    .find(b=>b.textContent===name)!;
  const opener=reportButton('查看实验报告');
  opener.focus();
  opener.click();
  await until('report loading',()=>textIncludes('正在核对评分与交付文件'));
  opener.click();
  interruptReport();
  await until('report retry',()=>textIncludes('报告读取失败，请重试。'));
  if(document.activeElement!==opener || reportRequests!==1) throw Error('report retry lost keyboard focus or repeated load');
  opener.click();
  await until('frozen settings in report',()=>{
    const content=root.querySelector('.experiment-report .candidate-conditions')?.textContent;
    return !!content?.includes('推理参数 2 组')&&content.includes('端点引用 2 组');
  });
  await until('denominator and coverage',()=>textIncludes('1 / 180') && textIncludes('无有效样本（0 / 0）')
    && root.querySelectorAll('.experiment-report table[aria-label="首次与最终结果"] tbody tr').length===8
    && textIncludes('不兼容 · 60 项') && textIncludes('已取消 · 119 项'));
  click('对照同题回复');
  await until('report opens the three matching candidates',()=>textIncludes('报告样本回复')&&
    Array.from(root.querySelectorAll<HTMLElement>('.reply-columns article'),node=>node.dataset.ordinal).join()==='1,4,7');
  const reasons=Array.from(root.querySelectorAll('.reply-columns article'),node=>
    Array.from(node.querySelectorAll('p'),p=>p.textContent).filter(text=>text.startsWith('未派发 · ')).join());
  if(reasons.join('|')!=='||未派发 · 执行配置不可用') throw Error('wrong reason for incompatible candidate in reply comparison');
  if(!root.querySelector('.reply-columns [data-ordinal="4"]')?.textContent?.includes('没有已完成的文本回复。'))
    throw Error('cancelled trial treated as incompatible');
  click('收起回复对照');
  await until('collapse disposes report text',()=>!textIncludes('报告样本回复'));
  const inView=root.querySelector<HTMLSelectElement>('.experiment-report select')!;
  inView.value='1';
  inView.dispatchEvent(new Event('change',{bubbles:true}));
  await until('filtered report before judge result',()=>enabled('清除报告筛选'));
  const updateHint='已有新评分，当前报告仍显示原快照';
  if(textIncludes(updateHint)) throw Error('older progress marked newer report stale');
  execution.items[0]={...reportFixture(experiment.manifest).progress.items[0]!,
    judge:{id:lateJudge,state:'failed',reason:'rubric_mismatch',checks:[true,false]}};
  click('刷新进度');
  await until('late judge visible without replacing the open report',()=>textIncludes(updateHint));
  if(!inView.isConnected || inView.value!=='1' || Number(reportRequests)!==2) throw Error('replaced report under reader');
  click('刷新实验报告');
  await until('refreshed report includes judge result',()=>textIncludes('评分冲突 · 1 项') && !textIncludes(updateHint));
  if(root.querySelector<HTMLSelectElement>('.experiment-report select')?.value!=='1'||enabled('查看试验 4'))
    throw Error('refresh lost selected candidate after late grade');
  click('清除报告筛选');
  await until('all candidates after refresh',()=>enabled('查看试验 4'));
  const costTable=()=>root.querySelector('table[aria-label="各候选费用"]');
  if(costRequests!==0) throw Error('full ledger should be opt-in');
  click('核对各候选费用');
  await until('ledger change discards partial results',()=>textIncludes('账单与当前报告不一致')&&!costTable());
  click('刷新实验报告');
  await until('report refresh resets cost check',()=>enabled('核对各候选费用')&&!textIncludes('账单与当前报告不一致'));
  click('核对各候选费用');
  await until('settlements, retries and unknowns remain distinct',()=>{
    const [a='',b='',c='']=[...costTable()?.querySelectorAll('tbody tr')??[]].map(tr=>tr.textContent??'');
    return a.includes('0.17 USD')&&a.includes('模型 0 USD')&&a.includes('其中重试 0.12 USD')&&
      a.includes('评分 0.03 USD')&&a.includes('未定价 1 笔')&&b.includes('预留 1.75 USD')&&
      b.includes('未结算 2 笔')&&!b.includes('0 USD')&&c.includes('未受理')&&!c.includes('0 USD');
  });
  click('查看候选 2 的试验');
  await until('bill filters to candidate two',()=>enabled('查看试验 4')&&!enabled('查看试验 1')&&!enabled('查看试验 7'));
  click('清除报告筛选');
  click('刷新实验报告');
  await until('new snapshot removes checked costs',()=>!costTable()&&enabled('核对各候选费用')&&enabled('查看试验 1'));
  click('对比历史实验');
  await until('historical results exclude injected faults',()=>textIncludes(earlier.draft.experiment_id)&&!textIncludes(fault));
  Array.from(root.querySelectorAll<HTMLButtonElement>('.experiment-report button')).find(b=>b.textContent?.includes(earlier.draft.experiment_id))!.click();
  await until('report comparison and drift',()=>textIncludes('评分规则或版本')&&textIncludes('执行配置、模型或环境')
    &&textIncludes('earlier-model')&&root.querySelectorAll('table[aria-label="按部署对比候选"] tbody tr').length===3);
  const interventionCounts=[...root.querySelectorAll('table[aria-label="历史实验结果对比"] tbody tr td:nth-child(6)')];
  if(interventionCounts.map(cell=>cell.textContent).join()!=='1 / 0 / 1,1 / 0 / 0') throw Error('human review counted as assistance');
  const refreshHistory=()=>Array.from(root.querySelectorAll<HTMLButtonElement>('.experiment-report button'))
    .find(b=>b.textContent?.includes(earlier.draft.experiment_id))!.click();
  const baseline=structuredClone(experiment.manifest);
  baseline.draft.experiment_id=earlier.draft.experiment_id;
  baseline.sha256=earlier.sha256;
  baseline.budget.spend!.remaining='120';
  const pin=baseline.candidates[0]!.pin!;
  pin.limits=Object.assign({memory_mib:pin.limits.memory_mib},pin.limits);
  earlier=structuredClone(baseline);
  earlier.candidates[0]!.pin!.limits.memory_mib*=2;
  refreshHistory();
  const rows=()=>root.querySelectorAll('table[aria-label="按部署对比候选"] tbody tr');
  await until('resource-only drift on the affected deployment',()=>rows().length===3&&
    rows()[0]!.textContent?.includes('资源限制')===true&&!rows()[1]!.textContent?.includes('资源限制')&&
    !textIncludes('未发现已核对条件的差异'));
  earlier=structuredClone(baseline);
  const second=earlier.candidates[1]!.pin!;
  second.memory_policy='workspace';
  second.tool_policy={read_inputs:true,write_output:'disabled',clarify:true};
  second.skills=[{name:'outline',version:'1',sha256:digest}];
  second.adapter_version='2.0';
  earlier.trials[6]!.issues=['files'];
  refreshHistory();
  await until('policy and exclusion changes',()=>['记忆策略','工具或审批权限','技能或 MCP','运行时版本']
    .every(label=>rows()[1]?.textContent?.includes(label))&&textIncludes('可执行范围'));
  earlier=baseline;
  refreshHistory();
  await until('balance and key order do not change conditions',()=>textIncludes('未发现已核对条件的差异'));
  const changeRows=()=>root.querySelectorAll('table[aria-label="历史试验结果变化"] tbody tr');
  if(!textIncludes('已配对 180 项，结果变化 0 项')) throw Error('identical reports should pair all trials');
  // Both reports have one pass at ordinal 1, but it belongs to different deployments.
  earlier=structuredClone(baseline);
  const [one,two,three]=earlier.candidates;
  earlier.candidates=[two!,one!,three!];
  earlier.draft.session_ids=earlier.candidates.map(c=>c.session_id);
  refreshHistory();
  await until('equal totals still expose a change on both deployments',()=>changeRows().length===2 &&
    textIncludes('已配对 180 项，结果变化 2 项') && enabled('打开当前试验 1') && enabled('打开当前试验 4'));
  const [oldRow,newRow]=changeRows();
  if(!oldRow?.textContent?.includes('历史 #4')||!newRow?.textContent?.includes('历史 #1')||
    !oldRow.textContent.includes('评分通过')||!oldRow.textContent.includes('已取消')) throw Error('paired by rank');
  click('打开当前试验 1');
  await until('jump to current result and focus',()=>enabled('收起试验 1') && textIncludes('报告样本回复') &&
    document.activeElement===reportButton('收起试验 1') && !enabled('查看试验 4'));
  click('清除报告筛选');
  earlier=structuredClone(earlier);
  earlier.tasks[0]!.verifier_sha256='d'.repeat(64);
  refreshHistory();
  await until('different grading skips the affected task',()=>textIncludes('已配对 171 项，结果变化 0 项')&&
    textIncludes('当前未配对 9 项，历史未配对 9 项')&&!changeRows().length);
  earlier=structuredClone(baseline);
  earlier.candidates[1]!.issues=['draining'];
  for(const row of earlier.trials) if(row.candidate===2) row.issues=['draining'];
  earlier.eligible=60;
  refreshHistory();
  await until('changes respect display limit',()=>changeRows().length===10&&textIncludes('结果变化 60 项')&&
    enabled('显示更多变化（剩余 50 项）')&&!enabled('打开当前试验 32'));
  click('显示更多变化（剩余 50 项）');
  await until('additional changes in trial order',()=>changeRows().length===20&&enabled('打开当前试验 32'));
  click('打开当前试验 32');
  await until('jump beyond first report page',()=>enabled('收起试验 32')&&!enabled('查看试验 1')&&
    document.activeElement===reportButton('收起试验 32'));
  click('清除报告筛选');
  earlier=structuredClone(baseline);
  earlier.dataset.sha256='e'.repeat(64);
  refreshHistory();
  await until('do not pair unrelated datasets',()=>textIncludes('任务集版本不同，未逐项配对')&&!changeRows().length);
  forgetReports([{kind:'experiment',id:earlier.draft.experiment_id,runs:120,reviews:3}]);
  await until('only historical report retired',()=>textIncludes('已清理历史对比中的实验报告')&&
    !textIncludes('earlier-model')&&textIncludes('导出对账报告'));
  click('收起历史对比');
  click('导出对账报告');
  await until('audit exported',()=>textIncludes('对账报告已保存。'));
  click('导出对账报告和评分原件');
  await until('archive folder exported',()=>textIncludes('已保存对账报告和 2 份评分原件')&&
    textIncludes('打开对账文件夹')&&textIncludes('harniqo-checked'));
  exportError='download_integrity_failed';
  click('导出对账报告和评分原件');
  await until('no stale success for incomplete set',()=>textIncludes('未能核对全部评分原件')&&!textIncludes('harniqo-checked'));
  exportError='business_unavailable';
  click('导出清单与报告');
  await until('failed save is distinct from success and retry is available',()=>
    textIncludes('未能连接平台核对导出权限，文件未保存。')&&enabled('导出清单与报告')&&!textIncludes('对账报告已保存。'));
  exportError=undefined;
  click('导出清单与报告');
  await until('saved report snapshot',()=>textIncludes('清单与报告已保存。'));
  inputCheck={files:[{filename:'orders.txt',size_bytes:89,sha256:'c'.repeat(64)}]};
  click('查看试验 1');
  await until('trial record',()=>textIncludes('报告样本回复') && textIncludes('执行时间线与原始日志')
    && textIncludes('首次已确认未下发') && textIncludes('当前费用')
    && textIncludes('执行来源与轨迹') && textIncludes('输入 SHA-256') && textIncludes('Harbor') && textIncludes('ATIF'));
  const attachment=root.querySelector<HTMLDetailsElement>('.report-detail .trial-input-check')!;
  attachment.closest('details:not(.trial-input-check)')!.querySelector('summary')!.click();
  attachment.querySelector('summary')!.click();
  if(!attachment.open||!attachment.textContent?.includes('orders.txt · 89 字节')||
      attachment.querySelector('code')?.textContent!=='c'.repeat(64)) throw Error('trial detail lost the checked attachment');
  root.querySelector<HTMLElement>('.report-detail .run-usage summary')!.click();
  const usageText=()=>root.querySelector('.report-detail .run-usage')?.textContent??'';
  await until('retry model drift visible',()=>usageText().includes('计划模型 · model-a')&&
    usageText().includes('replacement-model')&&usageText().includes('上报模型与计划不一致')&&
    usageText().includes('首次')&&usageText().includes('重试'));
  measuredAttempt=observed.first_attempt_id;
  click('刷新用量');
  await until('undispatched attempt cannot report model usage',()=>usageText().includes('用量与试验记录不一致')&&
    !usageText().includes('replacement-model')&&textIncludes('报告样本回复'));
  measuredAttempt=observed.attempt_id;
  served=undefined;
  click('刷新用量');
  await until('missing model stays unknown',()=>usageText().includes('未上报')&&!usageText().includes('上报模型与计划不一致'));
  allocationAttempt=crypto.randomUUID();
  click('刷新用量');
  await until('foreign environment cost suppressed',()=>usageText().includes('用量与试验记录不一致')&&
    !usageText().includes('环境占用时长')&&textIncludes('当前费用'));
  click('导出脱敏轨迹');
  await until('saved selected trace',()=>textIncludes('脱敏轨迹已保存。'));
  click('收起试验 1');
  await until('close first trial',()=>!textIncludes('报告样本回复')&&!root.querySelector('.trial-input-check'));
  inputCheck='restricted';
  click('查看试验 1');
  await until('restricted trial retains the bill only',()=>textIncludes('本题含保密附件')&&textIncludes('当前费用')&&
    !textIncludes('报告样本回复')&&!textIncludes('报告样本指令')&&!root.querySelector('.trial-input-check'));
  click('收起试验 1');
  await until('close restricted trial',()=>!textIncludes('本题含保密附件'));
  inputCheck='matched';
  staleBill=true;
  click('查看试验 1');
  await until('drift hides the bill without hiding the original run',()=>textIncludes('已隐藏费用明细')
    && textIncludes('报告样本回复') && !root.querySelector('.report-detail table') &&
    !!root.querySelector('.report-detail')?.textContent?.includes('指令与冻结任务一致') &&
    !!root.querySelector('.report-detail')?.textContent?.includes('回复与主评分原件一致'));
  staleBill=false;
  staleRun=true;
  click('收起试验 1');
  await until('close stale detail',()=>!textIncludes('报告样本回复'));
  click('查看试验 1');
  await until('stale run hidden independently',()=>textIncludes('已隐藏运行详情') && !textIncludes('报告样本回复')
    && !!root.querySelector('.report-detail table'));
  staleRun=false;
  const resultFilter=root.querySelectorAll<HTMLSelectElement>('.experiment-report select')[1]!;
  resultFilter.value='conflict';resultFilter.dispatchEvent(new Event('change',{bubbles:true}));
  await until('only conflicting grades',()=>textIncludes('评分冲突 · 1 项') && enabled('查看试验 1') && !enabled('查看试验 2'));
  click('查看试验 1');
  await until('judge cannot override a primary pass',()=>textIncludes('按主评分计为通过') &&
    root.querySelector('.report-detail ol[aria-label="模型评审结果"] li:nth-child(2)')?.textContent==='未通过');
  if(enabled('复核此试验')) throw Error('cannot review without live permission');
  execution.can_review=true;
  execution.items[0]!.review_count=2;
  click('刷新进度');
  await until('conflict links to its review',()=>enabled('复核此试验'));
  holdReviews=false;
  const beforeOpen=reviewReads.length;
  const reviewButton=reportButton('复核此试验');
  reviewButton.click();
  await until('open the selected conflict in the existing editor',()=>reviewReads.length===beforeOpen+1 &&
    reviewReads.at(-1)===1 && !!root.querySelector('details.trial-reviews[open] article') &&
    textIncludes('第 2 条 · 未通过') && !!document.activeElement?.closest('.trial-reviews'));
  const reportDraft=root.querySelector<HTMLTextAreaElement>('.trial-reviews textarea')!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(reportDraft,'保留试验一的复核草稿');
  reportDraft.dispatchEvent(new Event('input',{bubbles:true}));
  await until('draft present',()=>enabled('放弃草稿并返回抽样'));
  click('返回报告中的试验 1');
  await until('return to the exact filtered result',()=>document.activeElement===reviewButton &&
    resultFilter.value==='conflict' && enabled('收起试验 1'));
  execution.items[0]!.review_count=3;
  click('刷新进度');
  await until('preserve report review snapshot',()=>textIncludes('已有新的人审记录') &&
    textIncludes('当前筛选共审批 0 次 · 回答 0 次 · 人审 2 次'));
  resultFilter.value='ungradedFirst';resultFilter.dispatchEvent(new Event('change',{bubbles:true}));
  await until('first attempt excluded, retry still traceable',()=>textIncludes('首次评分统计中，180 项未计入')
    && textIncludes('启动或基础设施异常 1 项') && enabled('查看试验 1') && !textIncludes('报告样本回复'));
  resultFilter.value='ungradedFinal';resultFilter.dispatchEvent(new Event('change',{bubbles:true}));
  await until('successful retry is graded once',()=>textIncludes('最终评分统计中，179 项未计入')
    && textIncludes('已取消 119 项') && textIncludes('不兼容 60 项') && !enabled('查看试验 1') && textIncludes('1 / 180'));
  const reportCandidate=root.querySelector<HTMLSelectElement>('.experiment-report select')!;
  reportCandidate.value='1';reportCandidate.dispatchEvent(new Event('change',{bubbles:true}));
  await until('candidate exclusions scoped to selection',()=>textIncludes('最终评分统计中，59 项未计入')
    && textIncludes('已取消 59 项') && !textIncludes('不兼容 60 项') && textIncludes('1 / 180'));
  reportCandidate.value='0';reportCandidate.dispatchEvent(new Event('change',{bubbles:true}));
  resultFilter.value='incompatible';resultFilter.dispatchEvent(new Event('change',{bubbles:true}));
  await until('report filter',()=>textIncludes('共 60 项') && !textIncludes('报告样本回复'));
  click('下一页结果');
  await until('report page',()=>textIncludes('第 2 页'));
  const nextPage=reportButton('下一页结果');
  nextPage.focus();
  nextPage.click();
  await until('last report page',()=>nextPage.disabled && textIncludes('第 3 页'));
  if(!document.activeElement?.matches('table[aria-label="报告试验明细"] tbody button')) throw Error('report end lost keyboard focus');
  if(!root.querySelector('.experiment-report .actions span[role="status"]')?.textContent?.includes('第 3 页')) throw Error('report page not announced');
  reportError='business_unavailable';
  click('刷新实验报告');
  await until('interrupted refresh keeps last page',()=>textIncludes('仍显示上次成功读取的报告')&&enabled('查看试验 180'));
  reportError=undefined;
  click('刷新实验报告');
  await until('successful retry keeps page and filter',()=>!textIncludes('仍显示上次成功读取的报告')&&
    textIncludes('共 60 项 · 第 3 页')&&enabled('查看试验 180')&&!enabled('查看试验 1'));
  const locate=(value:string)=>{
    const box=root.querySelector<HTMLInputElement>('.experiment-report input[type="search"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(box,value);
    box.dispatchEvent(new Event('input',{bubbles:true}));
  };
  locate('180');
  await until('last planned trial resets paging',()=>enabled('查看试验 180') && !enabled('查看试验 179') && textIncludes('共 1 项 · 第 1 页'));
  locate('1');
  await until('candidate and result filters still apply',()=>textIncludes('当前筛选范围内未找到匹配的试验'));
  reportButton('清除报告筛选').focus();
  click('清除报告筛选');
  await until('clear returns to filter',()=>document.activeElement===resultFilter);
  locate(' '+experiment.manifest.candidates[0]!.session_id.toUpperCase()+' ');
  await until('find by retry Attempt',()=>enabled('查看试验 1')&&!enabled('查看试验 2'));
  click('查看试验 1');
  await until('run and bill before refresh',()=>textIncludes('报告样本回复')&&!!root.querySelector('.report-detail table'));
  staleBill=true;
  withRepetitions=true;
  click('刷新实验报告');
  const mixedButton=()=>root.querySelector<HTMLButtonElement>('button[aria-label="全部 · 最终 · 查看分歧组"]');
  await until('mixed only on final',()=>!!mixedButton()&&!root.querySelector('button[aria-label="全部 · 首次 · 查看分歧组"]'));
  await until('reload selected attempt without stale charges',()=>!enabled('查看试验 2')&&
    textIncludes('报告样本回复')&&textIncludes('已隐藏费用明细')&&!root.querySelector('.report-detail table'));
  staleBill=false;
  mixedButton()!.click();
  await until('show all repetitions including cancellation but not another candidate',()=>textIncludes('最终结果有分歧的任务与候选共 1 组')
    && enabled('查看试验 1')&&enabled('查看试验 2')&&enabled('查看试验 3')&&!enabled('查看试验 4')&&textIncludes('1 / 180'));
  const revised=root.querySelectorAll<HTMLSelectElement>('.experiment-report select')[1]!;
  revised.value='mixedFirst';revised.dispatchEvent(new Event('change',{bubbles:true}));
  await until('retry excluded from first',()=>textIncludes('首次结果有分歧的任务与候选共 0 组')&&!enabled('查看试验 1'));
  const codeOptions=()=>Array.from(revised.querySelectorAll('optgroup[label="代码用例失败"] option'),o=>o.textContent);
  if(!codeOptions().includes('执行超时 · 1 项')||!codeOptions().includes('输出不符 · 1 项'))
    throw Error('missing code failure filters or counted cases instead of trials');
  for(const verdict of ['time_limit','wrong_output']) {
    revised.value='code-'+verdict;revised.dispatchEvent(new Event('change',{bubbles:true}));
    await until('same trial with '+verdict,()=>enabled('查看试验 2')&&!enabled('查看试验 1')&&
      !enabled('查看试验 3')&&textIncludes('共 1 项 · 第 1 页')&&textIncludes('1 / 180'));
  }
  const candidateScope=root.querySelector<HTMLSelectElement>('.experiment-report select')!;
  candidateScope.value='2';candidateScope.dispatchEvent(new Event('change',{bubbles:true}));
  await until('code failure scoped to selected candidate',()=>!enabled('查看试验 2')&&codeOptions().includes('输出不符 · 0 项'));
  candidateScope.value='0';candidateScope.dispatchEvent(new Event('change',{bubbles:true}));
  await until('code failure after restoring candidates',()=>enabled('查看试验 2'));
  for(const [filter,ordinal,counts] of [
    ['reviewed',1,'审批 0 次 · 回答 0 次 · 人审 2 次'],
    ['decisions',2,'审批 2 次 · 回答 1 次 · 人审 0 次'],
    ['answers',2,'审批 2 次 · 回答 1 次 · 人审 0 次'],
  ] as const) {
    revised.value=filter;revised.dispatchEvent(new Event('change',{bubbles:true}));
    await until('separate intervention counts '+filter,()=>enabled('查看试验 '+ordinal)&&!enabled('查看试验 '+(3-ordinal))
      && textIncludes('已人审 · 1 项')&&textIncludes('当前筛选共'+counts)&&textIncludes('1 / 180'));
  }
  revised.value='judgeError';revised.dispatchEvent(new Event('change',{bubbles:true}));
  locate(failedJudge);
  await until('judge failure scoped to its primary result',()=>enabled('查看试验 2')&&!enabled('查看试验 1')
    && textIncludes('附加模型评审异常单独列出')&&textIncludes('任务未通过'));
  click('查看试验 2');
  await until('progress for a different attempt cannot open review',()=>textIncludes('请刷新进度和实验报告')&&!enabled('复核此试验'));
  Object.assign(execution.items[1]!,{state:'succeeded',...secondResult,attempt_id:crypto.randomUUID()});
  click('刷新进度');
  await until('progress changed to a mismatched attempt',()=>textIncludes('可复核 2 项'));
  if(enabled('复核此试验')) throw Error('matching grade ID hid a changed attempt');
  Object.assign(execution.items[1]!,{state:'succeeded',...secondResult});
  click('刷新进度');
  await until('matching result can open review',()=>enabled('复核此试验'));
  click('复核此试验');
  await until('second result does not overwrite draft',()=>textIncludes('试验 1 有未保存的人审意见') &&
    reportDraft.isConnected && reportDraft.value==='保留试验一的复核草稿');
  if(reviewReads.length!==beforeOpen+1 || assessments.length!==2) throw Error('review navigation reissued a request');
  click('放弃草稿并返回抽样');
  await until('review closed',()=>!reportDraft.isConnected);
  click('复核此试验');
  await until('after discarding draft the second review opens',()=>reviewReads.at(-1)===2 &&
    !!root.querySelector('.trial-reviews article h4')?.textContent?.startsWith('试验 2 ·') &&
    textIncludes('人审记录 · 0 条'));
  for(const scope of ['.report-detail','.trial-reviews article']) {
    const verdicts=Array.from(root.querySelectorAll(scope+' [aria-label="代码测试结果"] li'),li=>li.textContent);
    if(verdicts.join('/')!=='通过/执行超时/输出不符/执行超时') throw Error('code verdict order in '+scope);
  }
  click('收起试验 2');
  await until('review opener removed',()=>!enabled('复核此试验'));
  click('返回报告中的试验 2');
  await until('fallback to report refresh',()=>document.activeElement===opener);
  click('查看试验 2');
  await until('review still allowed',()=>enabled('复核此试验'));
  execution.can_review=false;
  click('刷新进度');
  await until('revocation removes review link',()=>!root.querySelector('.trial-reviews')&&!enabled('复核此试验'));
  reportButton('收起实验报告').focus();
  click('收起实验报告');
  await until('collapse returns to report button',()=>document.activeElement===opener);
  withRepetitions=false;
  awaitingGrade=true;
  click('查看实验报告');
  await until('reopen without old search',()=>enabled('查看试验 1')&&enabled('查看试验 2'));
  const grading=root.querySelectorAll<HTMLSelectElement>('.experiment-report select')[1]!;
  grading.value='grading';grading.dispatchEvent(new Event('change',{bubbles:true}));
  await until('pending grading only',()=>enabled('查看试验 1')&&!enabled('查看试验 2'));
  click('查看试验 1');
  await until('awaiting first score',()=>textIncludes('主评分 · 等待评分')&&
    !enabled('导出对账报告和评分原件')&&textIncludes('仍有评分未完成'));
  awaitingGrade=false;
  click('刷新实验报告');
  await until('scored trial leaves filter',()=>textIncludes('试验 1 已不符合当前筛选')&&
    !root.querySelector('.report-detail')&&grading.value==='grading');
  click('定位试验 1');
  await until('follow scored trial',()=>textIncludes('主评分 · 通过')&&textIncludes('报告样本回复')&&
    !enabled('查看试验 2')&&!textIncludes('已不符合当前筛选')&&document.activeElement===reportButton('收起试验 1'));
  reportError='history_not_found';
  click('刷新实验报告');
  await until('removed report cannot remain visible',()=>textIncludes('报告已清理或当前账号无权查看')&&
    !root.querySelector('.experiment-report table')&&!textIncludes('导出对账报告'));
  reportError=undefined;
  click('预检固定版本重跑');
  await until('rerun refuses drift',()=>textIncludes('候选、配置或环境已变化')&&
    !!Array.from(root.querySelectorAll('button')).find(b=>b.textContent==='确认保存重跑实验')?.disabled);
  const drift=()=>root.querySelector('[aria-label="重跑候选变化"]');
  const changed=drift()?.textContent??'';
  if(drift()?.querySelectorAll('li').length!==1||!['候选 2','Service B','model-b','replacement-model',
    '1.0','1.2','资源限制'].every(label=>changed.includes(label))||changed.includes('Service A'))
    throw Error('rerun preview did not identify the affected candidate and changed conditions');
  click('取消重跑预检');
  await until('source preserved',()=>!textIncludes('重跑预检 · 新实验')&&textIncludes('已保存实验清单 · '+experiment.manifest.draft.experiment_id));
  incompatible=false;
  click('预检固定版本重跑');
  await until('frozen rerun preview',()=>textIncludes('重跑来源 · '+experiment.manifest.draft.experiment_id));
  if(drift()||textIncludes('replacement-model')) throw Error('old drift leaked into an unchanged rerun');
  const beforeReplay=controlPosts.length;
  click('确认保存重跑实验');
  await until('mismatched replay never replaces source',()=>textIncludes('保存结果与预检清单不一致')&&
    textIncludes('已保存实验清单 · '+experiment.manifest.draft.experiment_id)&&enabled('核对保存结果'));
  click('核对保存结果');
  await until('new run remains planned',()=>textIncludes('已保存实验清单 · '+replay.draft.experiment_id)&&textIncludes('未启动'));
  click('查看项目实验');
  await until('listed experiment',()=>textIncludes('可执行 120/180'));
  if(saveReads.slice(2).join()!==[saveIdentity(replay),saveIdentity(replay)].join()||
    saveRequests.join()!==[experiment.manifest.sha256,replay.sha256].join()||controlPosts.length!==beforeReplay)
    throw Error('recovery must only read the new experiment');
  const openOriginal=()=>root.querySelector<HTMLButtonElement>('.datasets .comparison-history button:nth-child(2)')!.click();
  const initialControls=controlPosts.length;
  historyReply='offline';
  openOriginal();
  await until('interrupted history read',()=>!!root.querySelector('.datasets .comparison-history [role=alert]'));
  historyReply='changed';
  window.dispatchEvent(new Event('online'));
  await until('reject different experiment manifest on reconnect',()=>experimentReads.length===2
    && textIncludes('实验清单与列表不一致') && root.querySelectorAll('.experiment-matrix').length===1);
  historyReply='offline';
  openOriginal();
  await until('same history interrupted again',()=>textIncludes('联网后会重新读取'));
  historyReply='ok';
  window.dispatchEvent(new Event('online'));
  await until('reopen manifest',()=>root.querySelectorAll('.experiment-matrix').length===2);
  if(experimentReads.length!==4 || experimentReads.some(id=>id!==experiment.manifest.draft.experiment_id)
    || initialControls!==controlPosts.length) throw Error('reconnect changed targets or submitted a command');
  Array.from(root.querySelectorAll<HTMLButtonElement>('.datasets .comparison-history button')).find(b=>b.textContent.includes(fault))!.click();
  await until('open marked manifest',()=>textIncludes('已保存实验清单 · '+fault)&&textIncludes('取消样本中正在运行 0 / 2 项'));
  const markedFilter=root.querySelector<HTMLOptionElement>('.experiment-matrix option[value="run_cancel"]')!.closest('select')!;
  const markedMatrix=markedFilter.closest('.experiment-matrix')!;
  markedFilter.value='run_cancel';markedFilter.dispatchEvent(new Event('change',{bubbles:true}));
  await until('find queued target',()=>markedMatrix.querySelectorAll('table[aria-label="计划试验明细"] tbody tr').length===2&&
    markedMatrix.textContent!.includes(cancellationRun)&&markedMatrix.textContent!.includes('排队中'));
  activeFaults.items[1]!.state='running';
  activeFaults.revision++;
  click('刷新进度');
  await until('same target running',()=>textIncludes('取消样本中正在运行 1 / 2 项')&&
    markedMatrix.querySelector('table[aria-label="计划试验明细"] tbody tr td:last-child')?.textContent?.startsWith('运行中')===true);
  activeFaults.state='cancelled';
  activeFaults.revision++;
  activeFaults.items=completedFaults.progress.items;
  click('刷新进度');
  await until('sample stopped',()=>!textIncludes('取消样本中正在运行')&&markedMatrix.textContent!.includes('已取消'));
  click('查看实验报告');
  await until('observations',()=>textIncludes('共标记 3 项')&&textIncludes('已观察到 · 启动事件 #4')&&!!root.querySelector('table[aria-label="故障样本观察结果"]'));
  const evidenceFilter=root.querySelectorAll<HTMLSelectElement>('.experiment-report select')[1]!;
  evidenceFilter.value='unobserved';evidenceFilter.dispatchEvent(new Event('change',{bubbles:true}));
  await until('incomplete evidence',()=>textIncludes('共 1 项')&&textIncludes('未观察到 · 未受理就已取消'));
  click('载入 20 项示例');
  await until('existing starter loaded',()=>!!root.querySelector('textarea')?.value);
  click('校验并预览');
  await until('repeat import',()=>textIncludes('无需重复发布') && !publish());
  click('打开已发布版本 v1');
  await until('read can retry without losing preview',()=>textIncludes('interrupted')&&enabled('打开已发布版本 v1')&&!!editor.value);
  click('打开已发布版本 v1');
  await until('unrelated version cannot start experiment',()=>textIncludes('读取的版本与预览不一致')
    &&!root.querySelector('.experiment-editor')&&!enabled('打开已发布版本 v1')&&!!editor.value);
  click('校验并预览');
  await until('verify again',()=>enabled('打开已发布版本 v1'));
  click('打开已发布版本 v1');
  await until('reuse exact version for new experiment',()=>!!root.querySelector('.experiment-editor')&&
    textIncludes('orders.txt')&&!textIncludes('无需重复发布')&&readCount===3&&!!editor.value
    &&document.activeElement?.getAttribute('aria-label')==='已选任务集版本');
  if(retries!==2) throw Error('existing version was published again');
  openOriginal();
  await until('original before trial revocation',()=>textIncludes('已保存实验清单 · '+experiment.manifest.draft.experiment_id)
    && enabled('查看实验报告'));
  click('查看实验报告');
  await until('original trial available',()=>enabled('查看试验 1'));
  click('查看试验 1');
  await until('original trial visible',()=>textIncludes('报告样本回复') && textIncludes('当前费用'));
  const originalEvents=window.harniqo.readHarnessRunEvents;
  Object.assign(api,{readHarnessRunEvents:async()=>({ok:false,error:'sign_in_required'})});
  root.querySelector<HTMLElement>('.report-detail .run-timeline summary')!.click();
  await until('trial access loss hides saved run and report even if project still listed',()=>
    !!root.querySelector('.datasets select') && !root.querySelector('.report-detail')
    && !textIncludes('报告样本回复') && !textIncludes('当前费用') && !textIncludes('已保存实验清单'));
  Object.assign(api,{readHarnessRunEvents:originalEvents});
  click('查看项目实验');
  await until('project experiments after access refresh',()=>!!root.querySelector('.datasets .comparison-history button:nth-child(2)'));
  openOriginal();
  await until('reopen before export withdrawal',()=>enabled('查看实验报告'));
  click('查看实验报告');
  await until('ready to export before withdrawal',()=>enabled('导出清单与报告'));
  exportError='access_denied';
  click('导出清单与报告');
  await until('export withdrawal clears private results and explains the missing file',()=>
    !!root.querySelector('.datasets select')&&textIncludes('已失去导出权限，文件未保存。')&&
    !textIncludes('已保存实验清单')&&!textIncludes('导出清单与报告'));
  exportError=undefined;
  const project=root.querySelector<HTMLSelectElement>('.datasets select')!;
  project.value=other;
  project.dispatchEvent(new Event('change',{bubbles:true}));
  await until('read-only dataset',()=>textIncludes('Protected')&&!textIncludes('Harniqo Starter 20')&&!root.querySelector('textarea'));
  Array.from(root.querySelectorAll('button')).find(b=>b.textContent.includes('Protected'))!.click();
  await until('confidential content hidden',()=>textIncludes('该版本保密') && !textIncludes('orders.txt'));
  if(retries!==2) throw Error('unexpected write');

  // The workbench pins the evaluation directory to its current project. The
  // account can retain a different project even when that directory empties.
  const original={...api};
  const primary=member+'/'+projectId, remaining=member+'/'+other;
  const deployments=targets.map(t=>({...t,organizationId:member}));
  let readable=primary, selected='';
  const selectedScopes:string[]=[], afterLoss:string[]=[];
  const scoped:Partial<DesktopInterface>={
    listWorkbenchProjects:async()=>({ok:true,projects:readable?[readable]:[],nextCursor:null}),
    selectWorkbenchProject:async scope=>{
      selectedScopes.push(scope);
      selected=scope;
      return {ok:true,deployments:scope===primary?deployments:[]};
    },
    clearHarnessFiles:async()=>({ok:true,files:[]}),
    listTasks:async()=>({ok:true,items:[],nextCursor:null,unreadCount:0,notificationsAvailable:false}),
    listQuestions:async()=>({ok:true,items:[],nextCursor:null}),
    listApprovals:async()=>({ok:true,items:[],nextCursor:null}),
    dataset:async action=>{
      if(action.action!=='projects') return extra.dataset!(action);
      const editable=selected===primary;
      return {ok:true,directory:{items:selected===readable?[{...ident,project_id:editable?projectId:other,
        can_publish:editable,can_submit:editable}]:[],next_cursor:null}};
    },
    experiment:async action=>{
      if(readable===primary) {
        if(action.action==='exportExperiment') {
          readable=remaining;
          return {ok:false,error:'access_denied'};
        }
        return extra.experiment!(action);
      }
      afterLoss.push(action.action+'/'+action.projectId);
      return {ok:true,page:{items:[],next_cursor:null}};
    },
  };
  Object.assign(api,scoped);
  tree.render(<Workbench/>);
  const picker=()=>root.querySelector<HTMLSelectElement>('#workbench-project');
  await until('scoped evaluation',()=>picker()?.value===primary && !!root.querySelector('.datasets') &&
    root.querySelectorAll('#harness-deployment option:enabled').length===3);
  root.querySelector<HTMLElement>('.datasets > summary')!.click();
  await until('scoped history',()=>enabled('查看项目实验'));
  click('查看项目实验');
  await until('scoped original',()=>!!root.querySelector('.datasets .comparison-history button:nth-child(2)'));
  openOriginal();
  await until('scoped report',()=>enabled('查看实验报告'));
  click('查看实验报告');
  await until('scoped export',()=>enabled('导出清单与报告'));
  click('导出清单与报告');
  const change='刷新并选择工作台项目';
  await until('revoked report offers workbench selection',()=>enabled(change) &&
    textIncludes('已失去导出权限，文件未保存。') && !root.querySelector('.experiment-report') &&
    !textIncludes(experiment.manifest.draft.experiment_id) && !textIncludes('暂无可读取的项目。'));
  click(change);
  await until('explicitly choose remaining project',()=>picker()?.value==='' && picker()?.options[1]?.value===remaining
    && document.activeElement===picker() && !root.querySelector('.datasets'));
  if(selectedScopes.join()!==primary) throw Error('implicitly switched workbench scope');
  picker()!.value=remaining;
  picker()!.dispatchEvent(new Event('change',{bubbles:true}));
  await until('new project starts closed',()=>picker()?.value===remaining && !root.querySelector('#harness-deployment') &&
    !!root.querySelector('details.datasets:not([open])'));
  root.querySelector<HTMLElement>('.datasets > summary')!.click();
  await until('only read-only project visible',()=>textIncludes(other+' · 只读') && enabled('查看项目实验'));
  click('查看项目实验');
  await until('no old experiments in new scope',()=>textIncludes('暂无已保存实验。') &&
    !textIncludes(experiment.manifest.draft.experiment_id) && !enabled('导出清单与报告'));
  if(afterLoss.join()!=='list/'+other || selectedScopes.join()!==[primary,remaining].join()) throw Error('cross-project replay');
  readable='';
  click('刷新项目与权限');
  await until('last project removed',()=>enabled(change));
  click(change);
  await until('account has no readable projects',()=>!picker() && !root.querySelector('.datasets') &&
    textIncludes('当前账号没有可读取的工作台项目。'));
  tree.unmount();
  Object.assign(api,original);
  return true;
}

async function teamPanel() {
  const principal_id=crypto.randomUUID(), organization_id=crypto.randomUUID(), target=crypto.randomUUID();
  const legacyManager=crypto.randomUUID();
  let changed=0, accepted=false, member=false, denied=false;
  const readTeam:DesktopInterface['readTeam']=async query=>{
    if(denied) return {ok:false,error:'access_denied'};
    const base={name:'测试组织',organization_id,principal_id,authority:member?'member' as const:'owner' as const,
      revision:accepted?2:1,next:null};
    if(query.section==='members') return {ok:true,page:{...base,section:'members',project_id:query.project_id??null,
      items:[{id:target,authority:'member',roles:[]}, {id:legacyManager,authority:'member',roles:['operator','deployment_manager']}]}};
    if(query.section==='projects') return {ok:true,page:{...base,section:'projects',project_id:null,
      items:[{id:projectId,name:'客户端测试',manage:!member,roles:member?['viewer']:['maintainer']}]}};
    return {ok:true,page:{...base,section:'invitations',project_id:null,items:[]}};
  };
  const changeTeam:DesktopInterface['changeTeam']=async body=>{
    if(body.action!=='invite_project'||body.principal_id!==principal_id||body.organization_id!==organization_id||
      body.revision!==1||body.project_id!==projectId||body.target_id!==target||
      body.roles.join(',')!=='operator,approver'||accepted) throw Error('wrong project grant');
    accepted=true;
    return {ok:true,receipt:{revision:2,project_id:projectId,invitation_id:crypto.randomUUID()}};
  };
  const readAudit:DesktopInterface['readAudit']=async query=>{
    if (query.project_id!==null || member) throw Error('audit scope mismatch');
    if (query.after) return {ok:false,error:'access_denied'};
    return {ok:true,page:{organization_id,principal_id,project_id:null,next:target,
      items:[{actor_id:principal_id,id:target,recorded_at:'2026-12-22T10:21:13Z',source:'member',
        target_id:target,kind:'organization_role',before:{authority:'member'},after:{authority:'admin'}}]}};
  };
  Object.assign(api,{readTeam,changeTeam,readAudit});
  const view=createRoot(root);
  view.render(<TeamPanel subject="oidc-account" changed={()=>changed++}/>);
  await until('team directory',()=>!!root.querySelector('.team-panel summary'));
  root.querySelector<HTMLElement>('.team-panel summary')!.click();
  await until('project membership enabled',()=>textIncludes('项目成员')&&textIncludes('oidc-account'));
  root.querySelector<HTMLElement>('.audit-trail summary')!.click();
  await until('administrator change visible',()=>textIncludes('成员 → 管理员')&&textIncludes(target));
  click('查看更早的记录');
  await until('permission loss clears audit rows',()=>textIncludes('没有查看此范围')&&!textIncludes(target));
  click('项目成员');
  await until('project invite',()=>textIncludes(target)&&textIncludes('邀请加入项目'));
  const legacyRow=Array.from(root.querySelectorAll('.team-panel article')).find(item=>item.textContent?.includes(legacyManager));
  if (!legacyRow?.textContent?.includes('含文件审批') || !legacyRow.textContent.includes('保存后')
    || legacyRow.querySelector<HTMLInputElement>('input[name="approver"]')?.checked
    || legacyRow.querySelector('input[name="deployment_manager"]')) throw Error('legacy approval grant not explained separately');
  if(textIncludes('设为管理员')) throw Error('organization controls in project roster');
  const toggle=()=>root.querySelector<HTMLElement>('.team-panel summary')!.click();
  toggle();
  await until('folding clears the reviewed roster',()=>!textIncludes(target)&&!textIncludes('邀请加入项目'));
  denied=true;
  toggle();
  await until('reopening checks permissions',()=>textIncludes('当前身份没有此权限'));
  if(textIncludes(target)||textIncludes('组织成员')||textIncludes('邀请加入项目')) throw Error('stale team controls');
  denied=false;
  click('刷新');
  await until('access restored from a new roster',()=>textIncludes(target)&&textIncludes('邀请加入项目'));
  for(const item of ['operator','approver']) root.querySelector<HTMLInputElement>('input[name="'+item+'"]')!.click();
  click('邀请加入项目');
  await until('committed invite refreshes lists',()=>changed===1&&accepted&&textIncludes('暂无待处理邀请'));
  member=true;
  click('我的项目');
  await until('no admin controls for viewer',()=>textIncludes('客户端测试')&&!textIncludes('项目成员')&&!textIncludes('创建项目')&&!textIncludes('组织成员')&&!textIncludes('组织变更审计'));
  view.unmount();
}

async function projectSwitch() {
  const tree = createRoot(root);
  const pendingTicket = crypto.randomUUID(), runId = crypto.randomUUID();
  const first = {organizationId,projectId,sessionId,id:deploymentId,name:'Hermes',harness:'hermes' as const,pendingTicket};
  const second = {organizationId,projectId:crypto.randomUUID(),sessionId:crypto.randomUUID(),
    id:crypto.randomUUID(),name:'Hermes',harness:'hermes' as const};
  const sent: string[] = [];
  let lookups = 0;
  const extra:Partial<DesktopInterface> = {
    listHarnessDeployments:async()=>({ok:true,deployments:[first,second]}),
    clearHarnessFiles:async()=>({ok:true,files:[]}),
    readTeam:async()=>({ok:true,page:{section:'projects',organization_id:organizationId,principal_id:crypto.randomUUID(),
      name:'设计团队',revision:1,authority:'member',project_id:null,next:null,items:[first,second].map((t,i)=>({
        id:t.projectId,name:i?'乙项目':'甲项目',manage:false,roles:['operator']}))}}),
    listHarnessRuns:async()=>({ok:true,runs:[],nextCursor:null}),
    recoverHarnessSubmission:async(id,ticket,discard)=>{
      if (id!==first.id || ticket!==pendingTicket || discard) throw Error('wrong recovery');
      if (++lookups===1) return {ok:true,missing:true};
      return {ok:true,item:{id:runId,sessionId,state:'succeeded',acceptedAt:new Date().toISOString(),promptPreview:'恢复任务'}};
    },
    followHarnessRun:async id=>({ok:true,run:{id,deploymentId,state:'succeeded',prompt:'恢复任务',reply:'甲项目的回复'}}),
    unfollowHarnessRun:async()=>{},
    startHarnessRun:async(id,text,_key,_files,expected)=>{
      sent.push([id,text,expected].join('/'));
      return denied;
    },
  };
  Object.assign(api,extra);
  tree.render(<Workbench platform="http://workspace.invalid" />);
  const selector=()=>root.querySelector<HTMLSelectElement>('#workbench-project')!;
  const change=(id:string)=>{
    selector().value=organizationId+'/'+id;
    selector().dispatchEvent(new Event('change',{bubbles:true}));
  };
  await until('explicit project choice before sending',()=>textIncludes('甲项目') && textIncludes('乙项目')
    && textIncludes('设计团队') && !root.querySelector('#harness-deployment'));
  change(projectId);
  await until('recover only within first project',()=>textIncludes('查询上次提交'));
  click('查询上次提交');
  await until('a temporary miss does not force dismissal',()=>textIncludes('再次查询') && textIncludes('移除本机记录'));
  click('再次查询');
  await until('recovered reply in first project',()=>textIncludes('甲项目的回复') && !selector().disabled);
  if (sent.length || lookups!==2) throw Error('unexpected replay');
  if (enabled('继续对话') || !enabled('返回输入框')) throw Error('unverified native resume offered as a continuation');
  change(second.projectId);
  await until('old run removed on project switch',()=>textIncludes(second.sessionId)
    && !textIncludes('甲项目的回复') && !root.querySelector('.workbench-run') && !textIncludes('查询上次提交'));
  const input=root.querySelector<HTMLTextAreaElement>('#harness-input')!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,'仅发给乙');
  input.dispatchEvent(new Event('input',{bubbles:true}));
  await until('draft locks project',()=>selector().disabled && root.querySelector<HTMLButtonElement>('#harness-submit')?.disabled===false);
  click('下发指令');
  await until('only second project receives command',()=>sent.join() === [second.id,'仅发给乙',second.sessionId].join('/'));
  tree.unmount();
}

async function versionGate() {
  const tree=createRoot(root);
  const original={...api};
  let upgraded=false,attempts=0;
  const blocked={ok:false,error:'version_incompatible',version:{current:'0.1.2',minimum:'0.1.10',platform:'0.1.9'}} as const;
  const extra:Partial<DesktopInterface>={
    listWorkbenchProjects:async()=>upgraded?{ok:true,projects:[organizationId+'/'+projectId],nextCursor:null}:blocked,
    selectWorkbenchProject:async()=>({ok:true,legacyDirectory:true,deployments:[{
      organizationId,projectId,id:deploymentId,name:'Hermes',sessionId,harness:'hermes'}]}),
    listHarnessRuns:async()=>({ok:true,runs:[],nextCursor:null}),
    startHarnessRun:async()=>{attempts++;return blocked;},
  };
  Object.assign(api,extra);
  tree.render(<Workbench/>);
  const required=()=>textIncludes('当前客户端为 0.1.2') && textIncludes('平台 0.1.9') && textIncludes('至少为 0.1.10');
  await until('display current and required versions before project selection',required);
  if(root.querySelector('#harness-input')) throw Error('incompatible platform exposed composer');
  upgraded=true;
  click('刷新部署');
  await until('legacy project filter notice',()=>textIncludes('由客户端筛选当前项目') && !required() && !!root.querySelector('#harness-input'));
  const input=root.querySelector<HTMLTextAreaElement>('#harness-input')!;
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')!.set!.call(input,'保留草稿');
  input.dispatchEvent(new Event('input',{bubbles:true}));
  await until('compatible session can submit',()=>enabled('下发指令'));
  click('下发指令');
  await until('version refusal while composing',required);
  if(attempts!==1 || input.value!=='保留草稿' || !input.isConnected) throw Error('lost draft or replayed submission');
  tree.unmount();
  Object.assign(api,original);
}

async function pagedProjectSwitch() {
  const tree = createRoot(root);
  const original = {...api};
  const next = crypto.randomUUID();
  const first = organizationId+'/'+projectId, second = organizationId+'/'+next;
  let active = '';
  const extra:Partial<DesktopInterface> = {
    listWorkbenchProjects:async after=>after===undefined
      ? {ok:true,projects:[first],nextCursor:projectId}
      : {ok:true,projects:[second],nextCursor:null},
    selectWorkbenchProject:async scope=>{
      active=scope;
      return {ok:true,deployments:[]};
    },
    listTasks:async()=>({ok:true,items:[],nextCursor:null,unreadCount:active===first?42:0,notificationsAvailable:true}),
    listManagementProjects:async()=>({ok:true,projects:[],nextCursor:null}),
    clearHarnessFiles:async()=>({ok:true,files:[]}),
  };
  Object.assign(api,extra);
  tree.render(<Workbench/>);
  const select = () => root.querySelector<HTMLSelectElement>('#workbench-project')!;
  const change = (scope:string) => {
    select().focus();
    select().value=scope;
    select().dispatchEvent(new Event('change',{bubbles:true}));
  };
  await until('one row with another page is not auto-selected',()=>!!select() && textIncludes('加载更多项目'));
  if (active || textIncludes('任务中心 42 条未读') || root.querySelector('.task-center')) throw Error('unscoped tasks');
  change(first);
  await until('first project unread',()=>textIncludes('42 条未读') && document.activeElement===select());
  click('加载更多项目');
  await until('second page is appended',()=>select()?.options.length===3 && !select().disabled);
  change(second);
  await until('switch removes stale task count',()=>active===second && textIncludes('0 条未读')
    && !textIncludes('42 条未读') && !root.querySelector('#harness-input') && document.activeElement===select());
  root.querySelector<HTMLElement>('.project-deployments summary')!.click();
  await until('no management of another project',()=>textIncludes('当前项目没有部署管理权限。'));
  tree.unmount();
  Object.assign(api,original);
}

async function switchEnvironment() {
  const tree=createRoot(root);
  const first={name:'本地研发',id:'1'.repeat(64),origin:'http://lab.invalid:10050',issuer:'https://id.invalid/lab',
    clientId:'desktop',apiOrigin:'https://api.invalid'};
  const second={name:'云端',id:'2'.repeat(64),origin:'https://cloud.invalid',issuer:'https://id.invalid/cloud',
    clientId:'desktop',apiOrigin:'https://cloud.invalid'};
  const old={name:'仅身份',id:'3'.repeat(64),origin:first.origin,issuer:first.issuer,clientId:first.clientId};
  let saved:import('../../src/shared/interface').SavedEnvironment[]=[second,old];
  let drift=true, leaves=0, logins=0, identityOnly=false, deploymentReads=0;
  let pendingLogin:(()=>void)|undefined, pendingCancel:(()=>void)|undefined;
  let cancelOrder:'loginFirst'|'cancelFirst'|undefined;
  let rejectCancel=true;
  const turns:{id:string; prompt:string; key:string}[]=[];
  const reconnectReaders:string[]=[];
  let interruptedHistoryReads=0;
  let releaseRetry!:()=>void;
  const stalledRetry=new Promise<void>(resolve=>{releaseRetry=resolve;});
  let release!:()=>void;
  const leaving=new Promise<void>(resolve=>{release=resolve;});
  let updateChecks=0;
  const actions:Partial<DesktopInterface>={
    getRuntimeInfo:async()=>({
      appName:'Harniqo',appId:'org.harniqo.desktop',version:'1.2.9',appVersion:'1.2.9',isPackaged:true,
      sourceCommit:'a'.repeat(40),sourceDirty:false,sourceInputHash:'b'.repeat(64),platform:'darwin',arch:'arm64',
      packageFormat:'pkg',node:'24',electron:'45',chrome:'1',rendererSecurity:{sandboxed:true,contextIsolated:true},
      updateChannel:'stable',updateRecovery:{stage:'staged',version:'1.2.10'}
    }),
    checkForUpdates:async()=>++updateChecks===1?'launch_failed':'deferred',
    onLoginChanged:()=>()=>{},
    environments:async request=>{
      if(request.action==='save') {
        if(request.name!==first.name) throw Error('wrong name');
        saved=[first,second,old];
      }
      if(request.action==='leave') {leaves++;await leaving;}
      if(request.action==='forget') saved=saved.filter(item=>item.id!==request.id);
      return {ok:true,environments:saved};
    },
    probePlatform:async origin=>{
      const item=origin===first.origin?first:second;
      if(origin==='http://pending.invalid') return {error:'identity_not_configured'};
      return {issuer:item===second&&drift?'https://changed.invalid':item.issuer,
        clientId:item.clientId,requiresIdentityConfirmation:item===first};
    },
    signIn:async (origin,confirmation)=>{
      const item=origin===first.origin?first:second;
      if(item===first&&confirmation?.savedId===old.id&&!confirmation.apiOrigin&&confirmation.issuer===old.issuer&&confirmation.clientId===old.clientId) {
        identityOnly=true;
        return {account:{issuer:old.issuer,subject:'same-subject',displayName:'登录测试',expiresAt:Date.now()+300000}};
      }
      if(identityOnly||item===first&&confirmation?.savedId||item.issuer!==confirmation?.issuer || confirmation.clientId!==item.clientId ||
        (item===first&&confirmation.apiOrigin!==item.apiOrigin) || (item===second&&confirmation.savedId!==item.id))
        throw Error('mixed identities');
      if(cancelOrder) {
        await new Promise<void>(resolve=>{pendingLogin=resolve;});
        return {account:{issuer:item.issuer,subject:'ignored',displayName:'已取消账号',expiresAt:Date.now()+300000}};
      }
      logins++;
      return {account:{issuer:item.issuer,subject:'same-subject',displayName:item.name+'用户',expiresAt:Date.now()+300000}};
    },
    signOut:async()=>{
      if(cancelOrder) {
        await new Promise<void>(resolve=>{pendingCancel=resolve;});
        if(rejectCancel) {rejectCancel=false; throw Error('cancel IPC interrupted');}
        if(cancelOrder==='cancelFirst') return 'clear_failed';
      }
      identityOnly=false;
      return 'revoked';
    },
    readSessionCapabilities:async()=>({ok:true,capabilities:{
      release:{...fixtureRelease,features:{...fixtureRelease.features,native_resume:yes},
        evidence:[{...fixtureRelease.evidence[0]!,passed:['new_session','native_resume']}]},
      deployment_revision_id:deploymentId,required_capabilities:['new_session'],missing:[],disabled_by_policy:[],
    }}),
    listHarnessRuns:async()=>{
      if(reconnectReaders.length===2) interruptedHistoryReads++;
      return {ok:true,nextCursor:null,runs:(logins===1?turns:[]).map(({id,prompt},i)=>({
        id,sessionId,state:i===1&&reconnectReaders.length<4?'running' as const:'succeeded' as const,
        promptPreview:prompt,acceptedAt:'2026-12-10T00:00:00Z',
      })).reverse()};
    },
    startHarnessRun:async(target,prompt,key,_files,session)=>{
      if(target!==deploymentId || session!==sessionId || logins!==1) throw Error('wrong conversation');
      const id=crypto.randomUUID();
      turns.push({id,prompt,key});
      return {ok:true,run:{id,deploymentId,state:turns.length===2?'running':'accepted',prompt}};
    },
    followHarnessRun:async (id,reader)=>{
      const turn=turns.find(t=>t.id===id);
      if(!turn) return denied;
      if(turn===turns[1]) {
        reconnectReaders.push(reader);
        if(reconnectReaders.length===1) return {ok:true,run:{id,deploymentId,state:'running',prompt:turn.prompt,preview:'已收到的上半段'}};
        if(reconnectReaders.length<=3) return {ok:false,error:'business_unavailable'};
        await stalledRetry;
      }
      return {ok:true,run:{id,deploymentId,state:'succeeded',prompt:turn.prompt,reply:'收到'+turn.prompt}};
    },
    listHarnessDeployments:async()=>{deploymentReads++;return {ok:true,deployments:[{organizationId,projectId,sessionId,id:deploymentId,
      name:logins===1?'甲环境部署':'乙环境部署',harness:'hermes'}]};},
  };
  Object.assign(api,actions);
  tree.render(<App />);
  await until('pending installer on restart',()=>textIncludes('发现 1.2.10 的安装包'));
  if(updateChecks) throw Error('unsolicited update check');
  click('检查更新（稳定版）');
  await until('failed launch keeps client open',()=>textIncludes('无法打开系统安装器'));
  click('检查更新（稳定版）');
  await until('can defer after retry',()=>textIncludes('已保留安装包'));
  const input=(id:string)=>root.querySelector<HTMLInputElement>('#'+id)!;
  const fill=(id:string,value:string)=>{
    const node=input(id);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node),'value')!.set!.call(node,value);
    node.dispatchEvent(new Event('input',{bubbles:true}));
  };
  const select=(id:string)=>{
    const node=root.querySelector<HTMLSelectElement>('#saved-environment')!;
    node.value=id;
    node.dispatchEvent(new Event('change',{bubbles:true}));
  };
  await until('load local environment choices',()=>!!input('saved-environment'));
  fill('platform-address',first.origin);
  await until('manual address',()=>input('platform-address').value===first.origin);
  click('测试连接');
  await until('HTTP identity fields',()=>!!input('identity-issuer'));
  if(input('identity-issuer').value||input('identity-client-id').value) throw Error('untrusted HTTP identity prefilled');
  select(old.id);
  await until('old login selected',()=>input('platform-address').readOnly&&!input('identity-issuer'));
  click('测试连接');
  await until('old login can be completed',()=>!!input('identity-api-origin'));
  if(input('identity-api-origin').readOnly) throw Error('saved login locked the empty workbench address');
  click('在浏览器登录');
  await until('login without business access',()=>textIncludes('已登录 登录测试')&&textIncludes('退出并补充业务地址'));
  if(root.querySelector('.workbench, .workbench-link')||deploymentReads) throw Error('identity-only workbench accessed');
  // Sign-out can resolve between frames. The replacement form must focus
  // its missing field when mounted, even in a background window.
  let focusedOnMount=false;
  const mounted=new MutationObserver(()=>{
    const field=input('identity-api-origin');
    if(!field) return;
    focusedOnMount=document.activeElement===field;
    mounted.disconnect();
  });
  mounted.observe(root,{childList:true,subtree:true});
  try {
    click('退出并补充业务地址');
    await until('fill only missing field',()=>document.activeElement===input('identity-api-origin')&&input('identity-issuer').value===first.issuer&&
      input('identity-client-id').value===first.clientId&&input('identity-client-id').readOnly);
    if(!focusedOnMount) throw Error('business address focus was not bound to form mount');
  } finally {mounted.disconnect();}
  fill('identity-api-origin',first.apiOrigin);
  click('在浏览器登录');
  // The option renders before the catalog effect selects its deployment.
  await until('first account and selected workspace',()=>textIncludes('甲环境部署')&&!!input('harness-input')
    &&input('harness-deployment')?.value===deploymentId&&enabled('任务能力与额度'));
  const inView=(node:HTMLElement)=>{
    const rect=node.getBoundingClientRect();
    return rect.height>0 && rect.width>0 && rect.top>=0 && rect.bottom<=innerHeight &&
      rect.left>=0 && rect.right<=innerWidth && node.contains(document.elementFromPoint(rect.x+rect.width/2,rect.y+rect.height/2));
  };
  const controls=['workbench-project','harness-deployment','harness-input','harness-submit'];
  if(!controls.every(id=>inView(input(id)))) throw Error('login must expose the command controls in '+innerWidth+'x'+innerHeight+
    ': '+controls.map(id=>id+'='+Math.round(input(id).getBoundingClientRect().bottom)).join(' '));
  const focusOn=(id:string)=>document.activeElement===input(id);
  if(!focusOn('workbench-title')) throw Error('login did not focus the workspace');
  for(const [action,id] of [
    ['任务与审批','workspace-tasks'],['对比与评测','workspace-evaluation'],['部署与管理','workspace-admin'],
    ['任务能力与额度','command-settings'],['返回指令区','workbench-targets']
  ] as const) {
    click(action);
    if(!focusOn(id)) throw Error('wrong shortcut destination '+action);
  }
  fill('harness-input','第一轮');
  await until('command enabled for selected deployment',()=>enabled('下发指令'));
  if(!inView(input('harness-submit'))) throw Error('draft pushed the send button out of view');
  input('harness-submit').focus();
  click('下发指令');
  await until('first reply in the selected session',()=>textIncludes('收到第一轮'));
  const reply=()=>root.querySelector<HTMLElement>('.workbench-session .workbench-reply')!;
  if(!inView(reply())||document.activeElement!==input('run-title')) throw Error('submitted reply outside the reading view');
  click('继续对话');
  if(document.activeElement!==input('harness-input') || !inView(input('harness-input'))) throw Error('continue did not return to composer');
  fill('harness-input','第二轮');
  await until('follow-up enabled',()=>enabled('下发指令'));
  click('下发指令');
  await until('interrupted stream retains preview',()=>enabled('立即查看状态') && textIncludes('已收到的上半段'));
  await until('history available during interruption',()=>enabled('刷新历史'));
  const readsBeforeRefresh=interruptedHistoryReads;
  click('刷新历史');
  await until('refresh same running task',()=>interruptedHistoryReads>readsBeforeRefresh&&enabled('刷新历史'));
  if(reconnectReaders.length!==2) throw Error('history refresh replaced a disconnected reader');
  window.dispatchEvent(new Event('online'));
  if(Number(reconnectReaders.length)!==3) throw Error('online ignored the pending reconnect');
  await new Promise(resolve=>setTimeout(resolve,0));
  click('立即查看状态');
  window.dispatchEvent(new Event('online'));
  click('立即查看状态');
  await new Promise(resolve=>setTimeout(resolve,0));
  if(Number(reconnectReaders.length)!==4 || new Set(reconnectReaders).size!==1 || !textIncludes('已收到的上半段'))
    throw Error('retry replaced the cursor, dropped the preview or started a second pull');
  releaseRetry();
  await until('follow-up reply in view',()=>reply()?.textContent?.includes('收到第二轮')===true && inView(reply()));
  if(turns.length!==2 || turns[0]!.key===turns[1]!.key) throw Error('two turns require two distinct commands');
  root.querySelector<HTMLAnchorElement>('.workbench-link')!.click();
  if (!focusOn('workbench-title')) throw Error('workbench focus');
  root.querySelector<HTMLElement>('.environment-save summary')!.click();
  if(input('environment-name').value) throw Error('new connection must not overwrite old environment');
  fill('environment-name',first.name);
  click('保存环境');
  await until('saved after authentication',()=>textIncludes('已保存连接信息'));
  fill('harness-input','PRIVATE_DRAFT');
  click('切换环境');
  await until('cancel is the safe default',()=>!!root.querySelector('.environment-confirm'));
  if (document.activeElement?.textContent!=='取消') throw Error('switch default action');
  document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  await until('cancel retains draft and restores focus',()=>!root.querySelector('.environment-confirm') &&
    document.activeElement?.textContent==='切换环境' && input('harness-input').value==='PRIVATE_DRAFT');
  click('切换环境');
  await until('switch confirmation',()=>textIncludes('确认切换'));
  click('确认切换');
  await until('unmount old workbench while disconnecting',()=>leaves===1&&!root.querySelector('.workbench'));
  release();
  await until('choose after disconnect',()=>!!input('saved-environment')&&!input('platform-address').value&&!textIncludes('本地研发用户'));
  select(second.id);
  await until('select cloud',()=>input('platform-address').value===second.origin);
  click('测试连接');
  await until('issuer drift blocks sign in',()=>textIncludes('已停止登录')&&!input('platform-sign-in'));
  drift=false;
  click('测试连接');
  await until('verified cloud',()=>!!input('platform-sign-in')&&!input('identity-issuer'));
  const readsBeforeCancel=deploymentReads;
  for(const order of ['loginFirst','cancelFirst'] as const) {
    cancelOrder=order;
    pendingLogin=pendingCancel=undefined;
    click('在浏览器登录');
    await until('browser pending',()=>!!pendingLogin&&enabled('取消登录'));
    click('取消登录');
    await until('cancellation sent',()=>!!pendingCancel);
    const [firstReply,lastReply]=order==='loginFirst'?[pendingLogin!,pendingCancel!]:[pendingCancel!,pendingLogin!];
    firstReply();
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    if(enabled('取消登录')||enabled('在浏览器登录')||!input('saved-environment')?.disabled
      ||textIncludes('已取消账号')||deploymentReads!==readsBeforeCancel) throw Error('premature unlock or session after '+order);
    lastReply();
    if(order==='loginFirst') {
      await until('cancel can be retried',()=>enabled('取消登录')&&!enabled('在浏览器登录')&&textIncludes('取消未完成'));
      pendingCancel=undefined;
      click('取消登录');
      await until('retry sent',()=>!!pendingCancel);
      pendingCancel!();
      await until('cancel completed',()=>textIncludes('已取消登录。')&&enabled('在浏览器登录'));
    } else {
      await until('storage failure visible',()=>textIncludes('设备上的登录记录未能删除')&&enabled('在浏览器登录'));
    }
    if(deploymentReads!==readsBeforeCancel) throw Error('cancelled identity opened the workbench');
  }
  cancelOrder=undefined;
  click('在浏览器登录');
  await until('new workspace without stale draft',()=>textIncludes('乙环境部署')&&!textIncludes('甲环境部署')
    &&input('harness-input')?.value===''&&logins===2);
  click('退出此客户端');
  await until('cloud signed out',()=>!!input('saved-environment'));
  select(first.id);
  await until('select saved HTTP',()=>input('platform-address').value===first.origin);
  click('测试连接');
  await until('restore only confirmed public fields',()=>input('identity-issuer')?.value===first.issuer &&
    input('identity-api-origin').value===first.apiOrigin && input('identity-api-origin').readOnly && input('identity-client-id').readOnly);
  click('移除环境');
  await until('removal has confirmation',()=>textIncludes('确认移除'));
  click('确认移除');
  await until('only selected entry forgotten',()=>!textIncludes('本地研发') && textIncludes('云端') && !input('identity-issuer'));
  if(!textIncludes('仅身份')) throw Error('removing the new endpoint also removed the original login');
  fill('platform-address','http://pending.invalid');
  click('测试连接');
  await until('server setup instructions',()=>textIncludes('HARNIQO_DISCOVERY_FILE')&&textIncludes('site.json')&&
    textIncludes('外部 OIDC')&&!input('platform-sign-in')&&!input('identity-api-origin'));
  tree.unmount();
}
