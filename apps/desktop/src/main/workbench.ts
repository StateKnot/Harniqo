import {isHarness} from '@harniqo/client/harness-id';
import {executionRequirements,trialCapabilityIssues} from '@harniqo/client/execution-requirements';
import { comparisonRerunCursor, submissionCursor, type CursorOwner } from './submission-cursor';
import {removalCategory,reviewedConfirmation} from '../shared/disposition';
import { eventPageCursor, eventPageSize } from '../shared/interface';
import { ComparisonExport } from './comparison-export';
import { validComparisonPresets,validComparisonPreset,type ComparisonOrigin,type ComparisonPreset } from '@harniqo/client/runtime';
import { validComparisonReviewDraft,validComparisonAnalysis,validComparisonReview } from '@harniqo/client/runtime';
import { validComparisonDirectory,validComparisonRun,type ComparisonProgress,validComparisonCommand,validComparisonProgress,type Comparison,validComparison, validComparisonPlan, validComparisonDraft, validComparisonPage, type ComparisonPlan } from '@harniqo/client/runtime';
import { validDatasetImport,validDatasetPage,validDatasetVersion,validDatasetDetail,validDatasetPreview,
  validEvaluationProjects,type EvaluationProject,type DatasetImport,type DatasetPreview } from '@harniqo/client/runtime';
import {saveTaskArchive} from './task-export';
import { diagnosticPreview } from './diagnostic';
import type { DesktopVersionRequirement, SubmissionRecovery, DiagnosticPreview, DiagnosticResult } from '../shared/interface';
import {reconcileExecution,reconcileLedger,reconcilePlanBudget,reconcileProgress,reconcileTrace,reconcileTrial,reconcileUsagePage,validAttemptUsage} from '@harniqo/client/experiment-ledger';
import { saveAuditFolder } from './audit-folder';
import { exchangeDocument,traceProjection } from './experiment-exchange';
import { observeFaults,validFaultTargets,validExperimentExchange,validTrialTrace,experimentSummary,trialOutcome,matchesLiveGrading,validExperimentReport,type ExperimentReport,validVerificationArchive,verificationDocument,validTrialReviewPage,validTrialReviewDraft,validTrialReview,type ExperimentProgress,validExperimentUsage,validExperimentCommand,validExperimentProgress,validExperimentDraft,validExperimentManifest,validExperiment,validExperimentPage,
  type ExperimentDraft,type ExperimentManifest } from '@harniqo/client/runtime';
import { experimentBudgetGaps } from '../shared/experiment-budget';
import type { ExperimentResult,DatasetResult,ComparisonResult,TrialExecution } from '../shared/interface';
import {validWorkspaceAvailability,type WorkspaceAvailabilityRequest} from '@harniqo/client/runtime';
import { isDeepStrictEqual } from 'node:util';
import { createHash,randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { DuplicateFileName, FileInputError, FrozenFileStore, maxFiles, maxFileBytes, validFileLabel, saveVerifiedDownload, verifiedContent } from './files';
import { previewFormat, previewLimit, type Format, type Preview } from '../shared/preview';
import type { FrozenFile } from './files';
import { runStreamFrames, WorkbenchError, type RunStreamFrame } from './run-stream';
import * as oauth from 'oauth4webapi';
import { browserAuthorization } from './oidc';
import {validRunInputs,validDispositionCommand,validDispositionImpact,type DispositionImpact} from '@harniqo/client/runtime';
import {validRetentionChange,validRetentionSettings,type RetentionChange,type RetentionSettings} from '@harniqo/client/runtime';
import {validAuditPage,type AuditPage,validTeamChange,validTeamPage,validTeamReceipt,type TeamPage,type TeamReceipt} from '@harniqo/client/runtime';
import {validUsageLimits,validUsageLimitsChange,type UsageLimits} from '@harniqo/client/runtime';
import { acceptsComponent, contractVersion, supportedPlatform, validRolloutCommand, validRolloutStatus, validDeploymentLifecycle, validMcpConsentResult, validMcpPins, validRuntimePage, validSessionCapabilities } from '@harniqo/client/runtime';
import { MODEL_CHECK_STATES, type ModelCheck, canAuthorizeMcp, REQUIREMENTS, type RequiredCapability, NATIVE_FAILURES, RECOVERY_CATEGORIES, TASK_FILTERS, type TaskPage, type WorkTask, HARNESS_RUN_STATES, PREPARATION_STATES, PREPARATION_DIAGNOSTICS } from '../shared/interface';
import type { WorkQuestion, ToolApproval, BranchFile, BranchRef, SessionBranch, ChildUpdate, RunEvent, RunEventsPage, HarnessUploadProgress, DeploymentPreparation, DeploymentConfiguration, DeploymentConfigurationOption, RunConfigurationSummary, DeploymentAdmission, McpInstallation, ManagedDeployment, HarnessArtifact, HarnessInput, HarnessDeployment, HarnessRun, HarnessRunHistoryPage, HarnessStopReceipt, HarnessToolResult, HarnessEnvironmentUsage, RateEstimate, GatewayBudget, ProjectRunBudget, HarnessUsagePage, HarnessUsageRecord, WorkspaceResult } from '../shared/interface';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const idempotencyKey = /^[A-Za-z0-9._:-]{16,128}$/u;
const historyCursor = /^[A-Za-z0-9_-]{1,512}$/u;
const historyPageSize = 20;
const maxDeployments = 100;
const deploymentDirectory = '/v1/workbench/deployments?include_history=true';
class DesktopUpgradeRequired extends WorkbenchError {
  constructor(readonly version: DesktopVersionRequirement) { super('version_incompatible'); }
}
const maxRuns = 128;
const maxResponseBytes = 2 * 1024 * 1024;
const maxReplyLength = 256 * 1024;
const maxPreviewUnits = 64 * 1024;
const maxVisibleTools = 12;
const maxActiveCalls = 64;
const maxEventPages = 256;

// Contract lengths and PostgreSQL char_length count Unicode code points.
// Avoid materializing an array of characters for a large snapshot.
function characterCount(text: string, limit: number) {
  if (text.length > limit * 2) throw new WorkbenchError('invalid_workbench_response');
  let count = 0;
  for (const _ of text) {
    if (++count > limit) throw new WorkbenchError('invalid_workbench_response');
  }
  return count;
}

function deltaLength(text: string) {
  if (!text.length) throw new WorkbenchError('invalid_workbench_response');
  return characterCount(text, 65536);
}

type Target = Omit<HarnessDeployment, 'sessionId' | 'projectId'> & {
  hasPreviousSessions?: boolean;
  organization_id: string;
  project_id: string;
  session_id: string;
  configuration_revision_id: string;
  deployment_revision_id: string;
  input_snapshot_id: string;
  budget_policy_id: string;
};

type RunLocation = {
  receiptKey?: string;
  rerun?: { revision:number; key:string; sending:boolean };
  successorId?: string;
  historyRemoved?: true;
  target: Target;
  deploymentRevisionId: string;
  reply?: { last: number; after: number; text: string; revision: number };
  textRead?: Promise<void>;
  snapshot?: { revision: number; state: HarnessRun['state']; canRerun?: boolean };
};
type Upload = { file: FrozenFile; key: string; prepared?: { id: string; path: string }; transferred?: boolean; fileId?: string };
type Submission = { target: Target; requirements: RequiredCapability[]; input: string; sending: boolean; handles: string[]; uploads: Upload[];
  snapshotKey: string; snapshotId?: string; handoffSource?: string; transfer: boolean; attempted?: boolean };
type StopCommand = { administratorReason: string | undefined; runId: string; revision: number; target: Target; sending: boolean };

type Follow = {
  runId: string;
  controller: AbortController;
  after: number;
  busy: boolean;
  run?: HarnessRun;
  frames?: AsyncGenerator<RunStreamFrame[]>;
  reconnecting?: boolean;
  recent: Map<number, string>;
  resyncMinSeq?: number;
  replayThrough?: number;
  fromOutput?: boolean;
  replyCharacters?: number;
  rebuilt?: boolean;
  legacy?: RunLocation;
};

export function httpsApiOrigin(input: unknown): string | undefined {
  if (typeof input !== 'string' || input.length > 2048
    || !/^https:\/\/[^/@?#\\\s\p{Cc}]+\/?$/iu.test(input)) return;
  const url = URL.parse(input);
  return url?.protocol === 'https:' && url.hostname && url.pathname === '/' ? url.origin : undefined;
}

// Match the control plane's manifestHash: sort object keys, keep array order.
const manifestHash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value,(_,v:unknown)=>
  v && typeof v==='object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a],[b])=>a<b?-1:a>b?1:0)) : v)).digest('hex');

function intactComparison({snapshot_sha256,...plan}:ComparisonPlan) {
  return plan.input_sha256===manifestHash([plan.draft.prompt,plan.files]) &&
    snapshot_sha256===manifestHash(plan);
}

function checkedPreview(plan:unknown):plan is ComparisonPlan {
  if(!validComparisonPlan(plan)||!intactComparison(plan)) return false;
  // The server can have additional restrictions, but cannot omit a blocker
  // visible in the frozen candidate. Historical plans retain their own rules.
  for(const candidate of plan.candidates) {
    const {issues}=executionRequirements(candidate,!!plan.files.length,plan.draft.require_approval);
    for(const issue of issues) if(!plan.blockers.includes(issue)) return false;
  }
  return true;
}

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new WorkbenchError('invalid_workbench_response');
  }
  return value as Record<string, unknown>;
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value)) throw new WorkbenchError('invalid_workbench_response');
  return value;
}


function parseTarget(value: unknown): Target {
  const target = object(value);
  if (!isHarness(target.harness)
    || (target.handoff_mode !== undefined && target.handoff_mode !== 'managed' && target.handoff_mode !== 'fresh'
      && target.handoff_mode !== 'reserved' && target.handoff_mode !== 'unavailable') || typeof target.name !== 'string' || !target.name.trim()
    || target.name.length > 128 || /[\p{Cc}\p{Cf}]/u.test(target.name)
    || (target.can_submit !== undefined && typeof target.can_submit !== 'boolean')
    || (target.has_previous_sessions !== undefined && typeof target.has_previous_sessions !== 'boolean')
    || (target.can_stop !== undefined && typeof target.can_stop !== 'boolean')
    || (target.can_upload !== undefined && typeof target.can_upload !== 'boolean')) {
    throw new WorkbenchError('invalid_workbench_response');
  }
  return {
    id: identifier(target.id),
    name: target.name,
    harness: target.harness,
    hasPreviousSessions: target.has_previous_sessions === true,
    ...(target.handoff_mode === undefined ? {} : { handoffMode: target.handoff_mode }),
    ...(target.can_submit === undefined ? {} : { canSubmit: target.can_submit }),
    ...(target.can_stop === undefined ? {} : { canStop: target.can_stop }),
    ...(target.can_upload === undefined ? {} : { canUpload: target.can_upload }),
    organization_id: identifier(target.organization_id),
    project_id: identifier(target.project_id),
    session_id: identifier(target.session_id),
    configuration_revision_id: identifier(target.configuration_revision_id),
    deployment_revision_id: identifier(target.deployment_revision_id),
    input_snapshot_id: identifier(target.input_snapshot_id),
    budget_policy_id: identifier(target.budget_policy_id),
  };
}

const directoryLimit = 20;

function directoryQuery(cursor: unknown): URLSearchParams {
  const query = new URLSearchParams({ limit: String(directoryLimit) });
  if (cursor !== undefined) {
    if (typeof cursor !== 'string' || !uuid.test(cursor)) throw new WorkbenchError('invalid_workbench_input');
    query.set('cursor', cursor);
  }
  return query;
}

function directoryCursor(after: unknown, ids: string[], value: unknown): string | null {
  const next = value === null ? null : identifier(value);
  if (next !== null && next !== ids.at(-1)) throw new WorkbenchError('invalid_workbench_response');
  let previous = typeof after === 'string' ? after.toLowerCase() : '';
  for (const id of ids) {
    const normalized = id.toLowerCase();
    if (normalized <= previous) throw new WorkbenchError('invalid_workbench_response');
    previous = normalized;
  }
  return next;
}

function configurationNumber(value: unknown, minimum: number, maximum = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new WorkbenchError('invalid_workbench_response');
  }
  return value;
}

function configurationText(value: unknown, pattern: RegExp): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw new WorkbenchError('invalid_workbench_response');
  return value;
}

function skillPins(values: unknown[]) {
  const skills = values.map(value => {
    const s = object(value);
    if (Object.keys(s).length !== 3) throw new WorkbenchError('invalid_workbench_response');
    return { name: configurationText(s.name, /^[a-z][a-z0-9-]{0,62}$/u),
      version: configurationText(s.version, /^[0-9]{1,6}[.][0-9]{1,6}[.][0-9]{1,6}$/u),
      sha256: configurationText(s.sha256, /^[a-f0-9]{64}$/u) };
  });
  if (new Set(skills.map(s => s.name)).size !== skills.length) throw new WorkbenchError('invalid_workbench_response');
  return skills;
}

function secretRequest(change:unknown) {
  if (change===undefined) return;
  const command=object(change);
  if (Object.keys(command).length!==2 || typeof command.key!=='string' || !uuid.test(command.key)
    || typeof command.revision!=='string' || !/^[a-f0-9]{64}$/u.test(command.revision))
    throw new WorkbenchError('invalid_workbench_input');
  return {method:'POST',headers:{'idempotency-key':command.key,'content-type':'application/json'},
    body:JSON.stringify({expected_revision:command.revision})};
}

function secretInfo(row:Record<string,unknown>,ref:string,write:boolean,fields:6|9) {
  if (Object.keys(row).length!==fields || row.secret_ref!==ref || typeof row.revoked!=='boolean' || (write && !row.revoked))
    throw new WorkbenchError('invalid_workbench_response');
  const options=configurationNumber(row.options,0),templates=configurationNumber(row.templates,0);
  const deployments=configurationNumber(row.deployments,0,options);
  if ((row.revoked && (options || templates)) || !!deployments!==!!options)
    throw new WorkbenchError('invalid_workbench_response');
  return {secret_ref:ref,revoked:row.revoked,deployments,options,templates,
    revision:configurationText(row.revision,/^[a-f0-9]{64}$/u)};
}

function mcpInstallation(value: unknown): McpInstallation {
  const row = object(value);
  const verified_at = usageTime(row.verified_at);
  const revoked_at = row.revoked_at === null ? null : usageTime(row.revoked_at);
  const scopes = row.oauth_scopes;
  if (scopes !== undefined && (!Array.isArray(scopes) || !scopes.length || scopes.length > 16 ||
    new Set(scopes).size !== scopes.length || !scopes.every(s => typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,95}$/u.test(s))))
    throw new WorkbenchError('invalid_workbench_response');
  if (Object.keys(row).length !== (scopes ? 14 : 13) || !verified_at || revoked_at === undefined || row.protocol !== '2025-11-25'
    || !Array.isArray(row.skills) || row.skills.length > 8 || !Array.isArray(row.tools) || !row.tools.length || row.tools.length > 32)
    throw new WorkbenchError('invalid_workbench_response');
  const hash = (input: unknown) => configurationText(input, /^[0-9a-f]{64}$/u);
  const tools = row.tools.map(item => {
    const pin = object(item);
    if (Object.keys(pin).length !== 2) throw new WorkbenchError('invalid_workbench_response');
    return { name: configurationText(pin.name, /^[A-Za-z0-9_.-]{1,128}$/u), sha256: hash(pin.sha256) };
  });
  if (new Set(tools.map(t => t.name)).size !== tools.length) throw new WorkbenchError('invalid_workbench_response');
  return {
    installation_id: identifier(row.installation_id), endpoint_ref: identifier(row.endpoint_ref),
    secret_ref: identifier(row.secret_ref), secret_version: configurationNumber(row.secret_version, 1),
    name: configurationText(row.name, /^[a-zA-Z0-9_@][a-zA-Z0-9_@./-]{0,95}$/u),
    version: configurationText(row.version, /^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,63}$/u),
    protocol: row.protocol, manifest_sha256: hash(row.manifest_sha256), route_sha256: hash(row.route_sha256),
    tools, skills: skillPins(row.skills), verified_at, revoked_at, ...(scopes ? { oauth_scopes: scopes } : {}),
  };
}

function configurationSettings(option: Record<string,unknown>): RunConfigurationSummary {
  let policy: DeploymentConfigurationOption['tool_policy'];
  if (option.tool_policy !== undefined) {
    const t = object(option.tool_policy);
    if (Object.keys(t).length !== 3 || typeof t.read_inputs !== 'boolean' || typeof t.clarify !== 'boolean'
      || (t.write_output !== 'disabled' && t.write_output !== 'approval')) throw new WorkbenchError('invalid_workbench_response');
    policy = { read_inputs:t.read_inputs, write_output:t.write_output, clarify:t.clarify };
  }
  const mcp = option.mcp;
  if (mcp !== undefined && (!policy || !validMcpPins(mcp))) throw new WorkbenchError('invalid_workbench_response');
  const memory = option.memory_policy;
  if (memory !== undefined && (!policy || (memory !== 'disabled' && memory !== 'workspace')))
    throw new WorkbenchError('invalid_workbench_response');
  let skills: DeploymentConfigurationOption['skills'];
  if (option.skills !== undefined) {
    if (!policy || !Array.isArray(option.skills) || !option.skills.length || option.skills.length > 8)
      throw new WorkbenchError('invalid_workbench_response');
    skills = skillPins(option.skills);
  }
  const model = configurationText(option.model, /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/u);
  if (model.includes('://')) throw new WorkbenchError('invalid_workbench_response');
  return {
    ...(mcp ? {mcp} : {}), ...(memory ? {memory_policy:memory} : {}),
    ...(policy ? {tool_policy:policy} : {}), ...(skills ? {skills} : {}),
    model,
  };
}

function configurationOption(value: unknown): DeploymentConfigurationOption {
  const option = object(value);
  const limits = object(option.limits);
  return {
    ...configurationSettings(option),
    option_id: identifier(option.option_id),
    execution_target_id: identifier(option.execution_target_id),
    harness_release_id: identifier(option.harness_release_id),
    adapter_release_id: identifier(option.adapter_release_id),
    image_digest: configurationText(option.image_digest, /^sha256:[a-f0-9]{64}$/u),
    endpoint_ref: identifier(option.endpoint_ref),
    secret_ref: identifier(option.secret_ref),
    budget_policy_id: identifier(option.budget_policy_id),
    limits: {
      vcpus: configurationNumber(limits.vcpus, 1, 128),
      memory_mib: configurationNumber(limits.memory_mib, 256, 1_048_576),
      disk_mib: configurationNumber(limits.disk_mib, 1024, 10_485_760),
      wall_time_seconds: configurationNumber(limits.wall_time_seconds, 1, 604_800),
      max_output_bytes: configurationNumber(limits.max_output_bytes, 1, 1_099_511_627_776),
    },
  };
}

function publication(published: Record<string,unknown>) {
  return {
    configuration_revision_id: identifier(published.configuration_revision_id),
    deployment_revision_id: identifier(published.deployment_revision_id),
    configuration_sha256: configurationText(published.configuration_sha256, /^[a-f0-9]{64}$/u),
    option: configurationOption(published.option),
  };
}

function modelCheck(value: unknown, option: string | undefined, revision: number): ModelCheck {
  const row = object(value);
  const status = MODEL_CHECK_STATES.find(item => item === row.status);
  const started_at = usageTime(row.started_at);
  const valid_until = row.valid_until === null ? null : usageTime(row.valid_until);
  if (!option || row.option_id !== option || row.revision !== revision || !status || !started_at || valid_until === undefined
    || (status === 'passed' && !valid_until) || (valid_until && (Date.parse(valid_until) <= Date.parse(started_at)
      || (status !== 'passed' && status !== 'expired')))) throw new WorkbenchError('invalid_workbench_response');
  return { id: identifier(row.id), option_id: option, revision, status, started_at, valid_until };
}

function parseConfiguration(raw: Record<string, unknown>, deploymentId: string): DeploymentConfiguration {
  const binding = raw.binding_status;
  if (raw.deployment_id !== deploymentId || (binding !== 'unpublished' && binding !== 'awaiting_binding' && binding !== 'ready')
    || (binding === 'unpublished') !== (raw.published === null)) throw new WorkbenchError('invalid_workbench_response');
  const published = raw.published === null ? null : object(raw.published);
  const draft = raw.draft === null ? null : configurationOption(raw.draft);
  const revision = configurationNumber(raw.revision, 0);
  return {
    deployment_id: deploymentId, revision, binding_status: binding, draft,
    ...(raw.model_check === undefined ? {} : { model_check: modelCheck(raw.model_check, draft?.option_id, revision) }),
    published: published && publication(published),
  };
}

function parsePreparation(value: unknown): DeploymentPreparation {
  const row = object(value);
  const state = PREPARATION_STATES.find(item => item === row.state);
  const diagnostic = row.diagnostic_code === null ? null : PREPARATION_DIAGNOSTICS.find(item => item === row.diagnostic_code);
  if (!state || diagnostic === undefined) throw new WorkbenchError('invalid_workbench_response');
  return {
    preparation_id: identifier(row.preparation_id), principal_id: identifier(row.principal_id),
    deployment_revision_id: identifier(row.deployment_revision_id), runtime_instance_id: identifier(row.runtime_instance_id),
    revision: configurationNumber(row.revision, 1), state, diagnostic_code: diagnostic,
  };
}

function refusalMessage(reason: unknown): string {
  if (reason === 'native_session_unavailable') return '原生会话已不可用，未执行本次指令。可从历史运行创建独立分支。';
  if (reason === 'native_session_binding_changed') return '原生会话绑定已变更，未执行本次指令。可从历史运行创建独立分支。';
  throw new WorkbenchError('invalid_workbench_response');
}

function parseBranchRef(value: unknown): BranchRef {
  const row = object(value);
  const reservedFresh = row.reserved_fresh === true;
  const source = row.source_harness, target = row.target_harness;
  if ((row.reserved_fresh !== undefined && typeof row.reserved_fresh !== 'boolean')
    || (source !== undefined && !isHarness(source)) || (target !== undefined && !isHarness(target))
    || (reservedFresh && (!source || !target || source === target || row.preparation !== null))) {
    throw new WorkbenchError('invalid_workbench_response');
  }
  if (typeof row.created_at !== 'string' || row.created_at.length > 40 || !Number.isFinite(Date.parse(row.created_at))) {
    throw new WorkbenchError('invalid_workbench_response');
  }
  return {
    sessionId: identifier(row.session_id), sourceRunId: identifier(row.source_run_id),
    sourceSessionId: identifier(row.source_session_id), sourceDeploymentId: identifier(row.source_deployment_id),
    createdAt: row.created_at, reservedFresh, preparation: reservedFresh ? null : parsePreparation(row.preparation),
    ...(source ? { sourceHarness: source } : {}), ...(target ? { targetHarness: target } : {}),
  };
}

function branchFiles(snapshot: Record<string, unknown>): BranchFile[] {
  identifier(snapshot.id);
  if (!Array.isArray(snapshot.files) || snapshot.files.length > maxFiles) throw new WorkbenchError('invalid_workbench_response');
  const files = snapshot.files.map(value => {
    const file = object(value);
    if (!validFileLabel(file.filename)) throw new WorkbenchError('invalid_workbench_response');
    return { id: identifier(file.file_object_id), name: file.filename, sizeBytes: configurationNumber(file.size_bytes, 0, maxFileBytes) };
  });
  if (new Set(files.map(file => file.id)).size !== files.length) throw new WorkbenchError('invalid_workbench_response');
  return files;
}

function connectionFlag(row:Record<string, unknown>): Pick<DeploymentAdmission,'connectionPending'> {
  if (row.connection_pending === undefined) return {};
  if (row.connection_pending !== true || row.mode !== 'draining') throw new WorkbenchError('invalid_workbench_response');
  return {connectionPending:true};
}

function parseAdmission(raw: Record<string, unknown>, deploymentId: string): DeploymentAdmission {
  const { mode, revision } = raw;
  if (raw.deployment_id !== deploymentId || (mode !== 'accepting' && mode !== 'draining') || typeof raw.can_manage !== 'boolean'
    || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) throw new WorkbenchError('invalid_workbench_response');
  return { id: deploymentId, mode, revision, canManage: raw.can_manage, ...connectionFlag(raw) };
}

// A live run can advance after sampling. A terminal result cannot change,
// and a newly issued Attempt belongs to a newer report.
function matchesTrialRun(report:ExperimentReport,ordinal:number,run:HarnessRun,raw:Record<string,unknown>) {
  const trial=report.progress.items[ordinal-1]!;
  const expected=trial.attempt_id??trial.retry?.attempt_id??report.items[ordinal-1]!.first_attempt_id;
  const observed=run.identity?.attemptId??raw.active_attempt_id;
  return (observed==null||observed===expected)&&
    (!['succeeded','failed','cancelled'].includes(trial.state)||run.state===trial.state);
}

function nativeIdentifier(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024 || [...value].length > 512 || /[\p{Cc}\p{Cf}]/u.test(value)) {
    throw new WorkbenchError('invalid_workbench_response');
  }
  return value;
}

function runIdentity(raw: Record<string, unknown>, value: unknown): NonNullable<HarnessRun['identity']> {
  const identity: NonNullable<HarnessRun['identity']> = {
    sessionId: identifier(raw.session_id), workspaceId: identifier(raw.workspace_id), inputSnapshotId: identifier(raw.input_snapshot_id),
  };
  if (raw.active_attempt_id != null) identity.attemptId = identifier(raw.active_attempt_id);
  if (raw.native_session != null) {
    const entry = object(raw.native_session);
    const recovery = entry.recovery_kind;
    if (entry.workspace_id !== identity.workspaceId || (recovery !== 'new' && recovery !== 'native_resume'
      && recovery !== 'checkpoint_resume' && recovery !== 'connection_replay')) throw new WorkbenchError('invalid_workbench_response');
    identity.native = {
      sessionId: nativeIdentifier(entry.native_id), harnessReleaseId: identifier(entry.harness_release_id),
      runtimeInstanceId: identifier(entry.runtime_instance_id), generation: configurationNumber(entry.instance_generation, 1), recovery,
    };
  }
  if (value !== undefined) {
    const execution = object(value);
    if (identity.attemptId && identity.attemptId !== execution.attempt_id) throw new WorkbenchError('invalid_workbench_response');
    identity.attemptId = identifier(execution.attempt_id);
    if (execution.native_run_id !== undefined) {
      if (!identity.native) throw new WorkbenchError('invalid_workbench_response');
      identity.nativeRunId = nativeIdentifier(execution.native_run_id);
    }
  }
  return identity;
}

function toolStart(payload: Record<string, unknown>) {
  const callId = nativeIdentifier(payload.tool_call_id), name = nativeIdentifier(payload.tool_name);
  if ([...callId].length > 256 || [...name].length > 128) throw new WorkbenchError('invalid_workbench_response');
  return { callId, name };
}

function childUpdate(payload: Record<string, unknown>): ChildUpdate {
  const id = nativeIdentifier(payload.subtask_id);
  const states = ['started','completed','failed','timeout','cancelled','unknown'] as const;
  const status = states.find(state => state === payload.status);
  if (!status || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(id)) throw new WorkbenchError('invalid_workbench_response');
  return { id, status };
}

function toolSummary(value: unknown): HarnessToolResult {
  const item = object(value);
  const outcomes = ['succeeded', 'failed', 'denied', 'cancelled'] as const;
  const outcome = outcomes.find(value => value === item.outcome);
  if (typeof item.tool_call_id !== 'string' || !item.tool_call_id.length || [...item.tool_call_id].length > 256 || !outcome
    || typeof item.elapsed_ms !== 'number' || !Number.isSafeInteger(item.elapsed_ms) || item.elapsed_ms < 0 || item.elapsed_ms > 604800000) {
    throw new WorkbenchError('invalid_workbench_response');
  }
  return { callId: item.tool_call_id.replace(/[\p{Cc}\p{Cf}]/gu, '�'), outcome, elapsedMs: item.elapsed_ms };
}

function nativeLog(value:unknown, entry:RunEvent): NonNullable<RunEvent['nativeLog']> {
  const log = object(value);
  const {run_id,event} = log;
  if (typeof run_id !== 'string' || !/^run_[0-9a-f]{32}$/u.test(run_id) || typeof event !== 'string') {
    throw new WorkbenchError('invalid_workbench_response');
  }
  const base = {run_id,event,seq:configurationNumber(log.seq,0,32767)};
  if (event === 'message.delta' && entry.type === 'text.preview_delta') return base;
  if (event === 'tool.started' && entry.start && log.tool_call_id === entry.start.callId && log.tool === entry.start.name) {
    return {...base,tool_call_id:entry.start.callId,tool:entry.start.name};
  }
  if (event === 'tool.completed' && entry.tool && log.tool_call_id === entry.tool.callId
    && typeof log.error === 'boolean' && entry.tool.outcome === (log.error ? 'failed' : 'succeeded')
    && typeof log.duration === 'number' && log.duration >= 0 && log.duration <= 604800
    && Math.round(log.duration*1000) === entry.tool.elapsedMs) {
    const tool = log.tool;
    if (tool !== undefined && (typeof tool !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/u.test(tool))) {
      throw new WorkbenchError('invalid_workbench_response');
    }
    return {...base,tool_call_id:entry.tool.callId,duration:log.duration,error:log.error,...(tool && {tool})};
  }
  if (entry.child && log.subagent_id === entry.child.id) {
    if (event === 'subagent.start' && entry.child.status === 'started') return {...base,subagent_id:entry.child.id};
    const status = log.status;
    if (event === 'subagent.complete' && entry.child.status !== 'started'
      && (status === undefined || typeof status === 'string')
      && (status === 'error' ? 'failed' : status ?? 'unknown') === entry.child.status) {
      return {...base,subagent_id:entry.child.id,...(status && {status})};
    }
  }
  throw new WorkbenchError('invalid_workbench_response');
}

// Project only fields approved for desktop diagnostics. A stored envelope can
// also contain text, lease bindings, tool arguments or private object pointers.
function journalEntry(value: unknown, target: Target, runId: string, seq: number): RunEvent {
  const envelope = object(value);
  const persistedAt = envelope.persisted_at;
  const platform = envelope.platform !== undefined;
  if (envelope.run_id !== runId || envelope.seq !== seq || platform === (envelope.source !== undefined)
    || typeof persistedAt !== 'string' || persistedAt.length > 40 || !Number.isFinite(Date.parse(persistedAt))) {
    throw new WorkbenchError('invalid_workbench_response');
  }
  const data = object(platform ? envelope.platform : envelope.source);
  const type = data.type;
  if (typeof type !== 'string' || !/^[a-z][a-z0-9._]{0,63}$/u.test(type)) throw new WorkbenchError('invalid_workbench_response');
  const entry: RunEvent = { id: identifier(envelope.event_id), seq, persistedAt, type };
  const payload = object(data.payload);
  if (platform) {
    const state = HARNESS_RUN_STATES.find(candidate => candidate === payload.state);
    if (type !== 'run.status_changed' || !state) throw new WorkbenchError('invalid_workbench_response');
    entry.state = state;
    return entry;
  }
  const scope = object(data.scope);
  if (scope.organization_id !== target.organization_id || scope.project_id !== target.project_id
    || data.run_id !== runId || type === 'run.status_changed') throw new WorkbenchError('invalid_workbench_response');
  entry.source = { attemptId: identifier(data.attempt_id), runtimeInstanceId: identifier(data.runtime_instance_id),
    streamId: identifier(data.stream_id), seq: configurationNumber(data.source_seq, 1) };
  if (type === 'tool.completed') entry.tool = toolSummary(payload);
  if (type === 'tool.started') entry.start = toolStart(payload);
  if (type === 'subtask.updated') entry.child = childUpdate(payload);
  if (type === 'text.delta' || type === 'text.preview_delta') {
    if (typeof payload.text !== 'string') throw new WorkbenchError('invalid_workbench_response');
    entry.characters = deltaLength(payload.text);
  }
  if (envelope.native_log !== undefined) entry.nativeLog = nativeLog(envelope.native_log,entry);
  return entry;
}

function activityState(value: unknown): NonNullable<HarnessRun['activityState']> {
  if (value === 'closed' || value === 'limited' || value === 'truncated' || value === 'unavailable') return value;
  throw new WorkbenchError('invalid_workbench_response');
}

function restoreActivity(run: HarnessRun, value: unknown) {
  const item = object(value);
  if (!['succeeded','failed','cancelled'].includes(run.state) || !Array.isArray(item.tools) || item.tools.length > maxVisibleTools
    || typeof item.pruned !== 'boolean' || typeof item.has_earlier !== 'boolean'
    || (item.has_earlier && item.tools.length !== maxVisibleTools)) throw new WorkbenchError('invalid_workbench_response');
  if (item.state !== undefined) run.activityState = activityState(item.state);
  if (item.pruned) run.eventsPruned = true;
  if (item.has_earlier) run.hasEarlierTools = true;
  if (item.tools.length) run.tools = item.tools.map(toolSummary);
}

function usageTime(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/u.test(value)
    || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 19) !== value.slice(0, 19)) {
    throw new WorkbenchError('invalid_workbench_response');
  }
  return value;
}

// Exact scaled integers only. Per-million prices with six decimals and
// per-second prices with nine decimals both produce 12-place currency units.
function scaled(value: string, places: number): bigint {
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole + fraction.padEnd(places, '0'));
}

function matchesSum(total:string|null,a:string|null,b:string|null) {
  if(a===null&&b===null) return total===null;
  return total!==null && scaled(total,24)===scaled(a??'0',24)+scaled(b??'0',24);
}

function estimate(cost: Record<string, unknown>, units: bigint): RateEstimate {
  const amount = configurationText(cost.amount, /^(?:0|[1-9][0-9]{0,23})(?:\.[0-9]{1,12})?$/u);
  if (cost.precision !== 'estimated' || cost.source !== 'operator_rate_card' || scaled(amount, 12) !== units) {
    throw new WorkbenchError('invalid_workbench_response');
  }
  return { precision: cost.precision, source: cost.source, priceVersion: identifier(cost.price_version),
    currency: configurationText(cost.currency, /^[A-Z]{3}$/u), amount };
}

function environmentCost(value: unknown, durationMs?: number): HarnessEnvironmentUsage['cost'] {
  const cost = object(value);
  if (cost.precision === 'unknown' && Object.keys(cost).length === 1) return 'unknown';
  if (durationMs === undefined || Object.keys(cost).length !== 6) throw new WorkbenchError('invalid_workbench_response');
  const environmentPerSecond = configurationText(cost.environment_per_second, /^(?:0|[1-9][0-9]{0,8})(?:\.[0-9]{1,9})?$/u);
  return { ...estimate(cost, BigInt(durationMs) * scaled(environmentPerSecond, 9)), environmentPerSecond };
}

function modelCost(value: unknown, measurement: HarnessUsageRecord['measurement'], model: unknown): HarnessUsageRecord['cost'] {
  const cost = object(value);
  if (cost.precision === 'unknown' && Object.keys(cost).length === 1) return 'unknown';
  if (!model || measurement.source === 'unavailable' || Object.keys(cost).length !== 7) {
    throw new WorkbenchError('invalid_workbench_response');
  }
  const { input, output, total } = measurement.tokens;
  if (input === undefined || output === undefined || (total !== undefined && total !== input + output)) {
    throw new WorkbenchError('invalid_workbench_response');
  }
  const format = /^(?:0|[1-9][0-9]{0,8})(?:\.[0-9]{1,6})?$/u;
  const inputPerMillion = configurationText(cost.input_per_million, format);
  const outputPerMillion = configurationText(cost.output_per_million, format);
  const units = BigInt(input) * scaled(inputPerMillion, 6) + BigInt(output) * scaled(outputPerMillion, 6);
  return { ...estimate(cost, units), inputPerMillion, outputPerMillion };
}

const money = (v: unknown) => configurationText(v, /^(?:0|[1-9][0-9]{0,44})(?:\.[0-9]{1,12})?$/u);

function runSpend(value: unknown): NonNullable<HarnessUsagePage['spend']> {
  const raw = object(value);
  const currency = configurationText(raw.currency, /^[A-Z]{3}$/u);
  const originalHold = money(raw.original_hold);
  if (!scaled(originalHold, 12)) throw new WorkbenchError('invalid_workbench_response');
  const { state } = raw;
  if (state === 'reserved' || state === 'awaiting_bill' || state === 'released') {
    if (Object.keys(raw).length !== 3) throw new WorkbenchError('invalid_workbench_response');
    return { state, originalHold, currency };
  }
  const settledAt = usageTime(raw.settled_at);
  const totalAmount = money(raw.total_amount), modelAmount = money(raw.model_amount), environmentAmount = money(raw.environment_amount);
  if (state !== 'settled' || raw.source !== 'operator_reconciliation' || !settledAt || Object.keys(raw).length !== 8 ||
    scaled(totalAmount, 12) !== scaled(modelAmount, 12) + scaled(environmentAmount, 12)) {
    throw new WorkbenchError('invalid_workbench_response');
  }
  return { state, originalHold, currency, totalAmount, modelAmount, environmentAmount, settledAt };
}

function consistentUsageLimits(raw:UsageLimits) {
  const units=(amount:string)=>scaled(amount,12);
  const m=raw.project.money;
  for(const fund of [m,raw.organization?.money]) {
    if(fund && units(fund.amount_limit)-units(fund.held)-units(fund.settled)!==units(fund.available)) return false;
  }
  if(!m) return true;
  // Preserve explicitly reported account drift. Only reject contradictions within the snapshot.
  const pending=BigInt(m.awaiting_bills)-BigInt(m.count_delta);
  const heldDelta=units(m.held)-units(m.reserved)-units(m.pending_hold);
  const settledDelta=units(m.settled)-units(m.billed);
  const drift=heldDelta!==0n||settledDelta!==0n||BigInt(m.count_delta)!==0n;
  const runCharges=units(m.model)+units(m.environment);
  const total=runCharges+units(m.storage??'0')+units(m.grading);
  return pending>=0n&&(pending>0n)===(units(m.pending_hold)>0n)&&
    m.alerts.includes('pending_bills')===(pending>0n)&&m.alerts.includes('over_limit')===(units(m.available)<0n)&&
    m.alerts.includes('unpriced_activity')===(BigInt(m.unpriced_runs)+BigInt(m.unpriced_grades)>0n)&&
    heldDelta===units(m.held_delta)&&settledDelta===units(m.settled_delta)&&m.alerts.includes('account_mismatch')===drift&&
    BigInt(m.corrected_count)<=BigInt(m.settled_count)&&(m.settled_count!=='0'||(units(m.billed)===0n&&m.storage===null))&&
    units(m.retry_included)<=runCharges&&(total===units(m.billed)||m.alerts.includes('charge_mismatch'));
}

function projectSpend(value: unknown, admittedRuns: number): NonNullable<ProjectRunBudget['spend']> {
  const raw = object(value);
  const currency = configurationText(raw.currency, /^[A-Z]{3}$/u);
  const amountLimit = money(raw.amount_limit), perRunHold = money(raw.per_run_hold);
  const held = money(raw.held), settled = money(raw.settled);
  // One native bill plus at most one objective grade and one Judge per admitted Run.
  const awaitingBills = configurationNumber(raw.awaiting_bills, 0, Math.min(2_147_483_647, 3 * admittedRuns));
  const single = scaled(perRunHold, 12);
  if (single === 0n || single > scaled(amountLimit, 12) || (awaitingBills && scaled(held, 12) === 0n)) {
    throw new WorkbenchError('invalid_workbench_response');
  }
  const free = scaled(amountLimit, 12) - scaled(held, 12) - scaled(settled, 12);
  const digits = (free > 0n ? free : 0n).toString().padStart(13, '0');
  const fraction = digits.slice(-12).replace(/0+$/u, '');
  const remaining = digits.slice(0, -12) + (fraction ? '.' + fraction : '');
  return { currency, amountLimit, perRunHold, held, settled, awaitingBills, remaining, exhausted: free < single };
}

function gatewayBudget(value: unknown): GatewayBudget {
  const raw = object(value);
  const maxRequests = configurationNumber(raw.max_requests, 1, 10_000);
  const maxOutputTokens = configurationNumber(raw.max_output_tokens, 1, 1_000_000_000);
  const maxRequestTokens = configurationNumber(raw.max_request_tokens, 1, Math.min(1_048_576, maxOutputTokens));
  const authorizedRequests = configurationNumber(raw.authorized_requests, 0, maxRequests);
  const reservedOutputTokens = configurationNumber(raw.reserved_output_tokens, authorizedRequests,
    Math.min(maxOutputTokens, authorizedRequests * maxRequestTokens));
  const confirmedResponses = configurationNumber(raw.confirmed_responses, 0, authorizedRequests);
  const lastDenial = raw.last_denial;
  let execution: GatewayBudget['execution'];
  if (['max_tool_steps', 'authorized_tool_steps', 'max_input_tokens', 'reserved_input_tokens'].some(k => Object.hasOwn(raw, k))) {
    const maxToolSteps = configurationNumber(raw.max_tool_steps, 1, 10_000);
    const maxInputTokens = configurationNumber(raw.max_input_tokens, 1, 1_000_000_000);
    const authorizedToolSteps = configurationNumber(raw.authorized_tool_steps, 0, maxToolSteps);
    const reservedInputTokens = configurationNumber(raw.reserved_input_tokens, authorizedRequests, authorizedRequests ? maxInputTokens : 0);
    execution = { maxToolSteps, maxInputTokens, authorizedToolSteps, reservedInputTokens };
  }
  if (lastDenial !== undefined && lastDenial !== 'request_limit' && lastDenial !== 'output_limit'
      && !(execution && (lastDenial === 'input_limit' || (lastDenial === 'step_limit' && execution.authorizedToolSteps === execution.maxToolSteps)))) {
    throw new WorkbenchError('invalid_workbench_response');
  }
  return { maxRequests, maxRequestTokens, maxOutputTokens, authorizedRequests, reservedOutputTokens, confirmedResponses,
    ...(execution && { execution }), ...(lastDenial && { lastDenial }) };
}

function environmentUsage(value: unknown): HarnessEnvironmentUsage {
  const raw = object(value);
  const allocatedAt = usageTime(raw.allocated_at);
  const releasedAt = usageTime(raw.released_at);
  const limits = raw.limits === undefined ? undefined : object(raw.limits);
  const durationMs = raw.duration_ms === undefined ? undefined : configurationNumber(raw.duration_ms, 0);
  if (raw.category !== 'environment' || raw.source !== 'platform_allocation'
    || (durationMs === undefined ? raw.precision !== 'unknown' :
      raw.precision !== 'actual' || !allocatedAt || !releasedAt || Date.parse(releasedAt) - Date.parse(allocatedAt) !== durationMs)) {
    throw new WorkbenchError('invalid_workbench_response');
  }
  return { id: identifier(raw.usage_id), attemptId: identifier(raw.attempt_id), source: raw.source, cost: environmentCost(raw.cost, durationMs),
    ...(allocatedAt && { allocatedAt }), ...(releasedAt && { releasedAt }), ...(durationMs !== undefined && { durationMs }),
    ...(limits && { limits: {
      vcpus: configurationNumber(limits.vcpus, 1, 128),
      memory_mib: configurationNumber(limits.memory_mib, 256, 1_048_576),
      disk_mib: configurationNumber(limits.disk_mib, 1024, 10_485_760),
    } }) };
}

const usageHarness: Record<Exclude<HarnessUsageRecord['measurement']['source'], 'unavailable'>, HarnessDeployment['harness']> = {
  hermes_admission_usage: 'hermes',
  openclaw_history_usage: 'openclaw',
  opencode_message_usage: 'opencode',
  octop_service_usage: 'octop',
};

function usageRecord(value: unknown): HarnessUsageRecord {
  const raw = object(value);
  if (raw.category !== 'model'
    || typeof raw.source_id !== 'string' || !/^run_[0-9a-f]{32}$/u.test(raw.source_id)
    || typeof raw.recorded_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/u.test(raw.recorded_at)
    || !Number.isFinite(Date.parse(raw.recorded_at))
    || (raw.model !== undefined && (typeof raw.model !== 'string' || !raw.model.trim() || [...raw.model].length > 200))) {
    throw new WorkbenchError('invalid_workbench_response');
  }
  let measurement: HarnessUsageRecord['measurement'];
  if (raw.source === 'unavailable' && raw.precision === 'unknown' && raw.tokens === undefined) {
    measurement = { source: raw.source };
  } else if ((raw.source === 'hermes_admission_usage' || raw.source === 'openclaw_history_usage' || raw.source === 'opencode_message_usage' || raw.source === 'octop_service_usage') && raw.precision === 'actual') {
    const fields = Object.entries(object(raw.tokens));
    if (!fields.length) throw new WorkbenchError('invalid_workbench_response');
    const tokens: { input?: number; output?: number; total?: number } = {};
    for (const [field, count] of fields) {
      if ((field !== 'input' && field !== 'output' && field !== 'total') || typeof count !== 'number'
        || !Number.isSafeInteger(count) || count < 0) throw new WorkbenchError('invalid_workbench_response');
      tokens[field] = count;
    }
    if (tokens.total !== undefined && (tokens.total < (tokens.input ?? 0) || tokens.total < (tokens.output ?? 0)))
      throw new WorkbenchError('invalid_workbench_response');
    if (raw.source === 'octop_service_usage' && (raw.model === undefined || !tokens.input || !tokens.output
      || tokens.total !== tokens.input + tokens.output)) throw new WorkbenchError('invalid_workbench_response');
    measurement = { source: raw.source, tokens };
  } else throw new WorkbenchError('invalid_workbench_response');
  return { id: identifier(raw.usage_id), attemptId: identifier(raw.attempt_id), nativeRunId: raw.source_id,
    cost: modelCost(raw.cost, measurement, raw.model),
    recordedAt: raw.recorded_at, ...(typeof raw.model === 'string' ? { model: raw.model.replace(/[\p{Cc}\p{Cf}]/gu, '�') } : {}), measurement };
}

async function jsonResponse(response: Response, maximum=maxResponseBytes): Promise<Record<string, unknown>> {
  if (!/^application\/json(?:\s*;|$)/iu.test(response.headers.get('content-type') ?? '') || !response.body) {
    await response.body?.cancel();
    throw new WorkbenchError('invalid_workbench_response');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let json = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maximum) {
        await reader.cancel();
        throw new WorkbenchError('invalid_workbench_response');
      }
      json += decoder.decode(value, { stream: true });
    }
    return object(JSON.parse(json + decoder.decode()));
  } catch (error) {
    if (error instanceof TypeError || error instanceof SyntaxError) throw new WorkbenchError('invalid_workbench_response');
    throw error;
  } finally {
    reader.releaseLock();
  }
}

function readableInput(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length <= limit && !!value.trim()
    && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value.replace(/[\r\n\t]/gu, ''));
}

function parseQuestion(raw: unknown) {
  const row = object(raw);
  const request = object(row.request);
  const scope = object(request.scope);
  const lease = object(request.binding);
  const delivery = row.delivery;
  const expiresAt = usageTime(request.expires_at);
  if (!expiresAt || typeof row.takeover !== 'boolean' || !Array.isArray(request.questions) || request.questions.length !== 1
    || (delivery !== 'waiting' && delivery !== 'received' && delivery !== 'accepted'
      && delivery !== 'unconfirmed' && delivery !== 'invalidated')
    || (delivery === 'waiting') !== (request.state === 'pending')) throw new WorkbenchError('invalid_workbench_response');
  const question = object(request.questions[0]);
  const choices = question.choices;
  if (!readableInput(question.prompt, 4096) || (question.kind === 'text'
    ? choices !== undefined || question.multiple !== undefined
    : question.kind !== 'select' || !Array.isArray(choices) || choices.length < 2 || choices.length > 4
      || !choices.every(v => readableInput(v, 256)) || new Set(choices).size !== choices.length
      || (question.multiple !== undefined && typeof question.multiple !== 'boolean'))) {
    throw new WorkbenchError('invalid_workbench_response');
  }
  const item: WorkQuestion = {
    id: identifier(request.id), questionId: identifier(question.id), projectId: identifier(scope.project_id),
    attemptId: identifier(request.attempt_id), runId: identifier(request.run_id), expiresAt, delivery,
    prompt: question.prompt, choices: Array.isArray(choices) ? choices : [], multiple: question.multiple === true,
    takeover: row.takeover,
  };
  if (row.responded_by !== undefined) {
    const when = usageTime(row.responded_at);
    if (!when || delivery === 'waiting') throw new WorkbenchError('invalid_workbench_response');
    item.respondedBy = identifier(row.responded_by);
    item.respondedAt = when;
  } else if (delivery !== 'waiting' && delivery !== 'invalidated') throw new WorkbenchError('invalid_workbench_response');
  const path = '/v1/organizations/' + identifier(scope.organization_id) + '/projects/' + item.projectId + '/input-requests/' + item.id + '/responses';
  return { item, path, organizationId:identifier(scope.organization_id), revision: configurationNumber(request.revision, 1),
    binding: { platform_epoch: identifier(lease.platform_epoch), lease_generation: configurationNumber(lease.lease_generation, 1) } };
}

function parseApproval(raw: unknown) {
  const row = object(raw);
  const request = object(row.request);
  const scope = object(request.scope);
  const lease = object(request.binding);
  const delivery = row.delivery;
  const expiresAt = usageTime(request.expires_at);
  if (request.tool_name !== 'harniqo_write_output' || typeof request.action_summary !== 'string'
    || !request.action_summary.trim() || request.action_summary.length > 2048 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(request.action_summary)
    || typeof request.parameters_sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(request.parameters_sha256) || !expiresAt
    || (delivery !== 'waiting' && delivery !== 'received' && delivery !== 'unconfirmed'
      && delivery !== 'accepted' && delivery !== 'invalidated')
    || (delivery === 'waiting') !== (request.state === 'pending')) throw new WorkbenchError('invalid_workbench_response');
  const item: ToolApproval = {
    id: identifier(request.id), projectId: identifier(scope.project_id), attemptId: identifier(request.attempt_id),
    runId: identifier(request.run_id), runtimeId: identifier(request.runtime_instance_id), expiresAt, delivery,
    summary: request.action_summary, digest: request.parameters_sha256,
  };
  if (row.decision !== undefined) {
    const when = usageTime(row.decided_at);
    if (!when || delivery === 'waiting' || (row.decision !== 'allow' && row.decision !== 'deny')) {
      throw new WorkbenchError('invalid_workbench_response');
    }
    item.decision = row.decision;
    item.decidedBy = identifier(row.decided_by);
    item.decidedAt = when;
  } else if (delivery !== 'waiting' && delivery !== 'invalidated') throw new WorkbenchError('invalid_workbench_response');
  const path = '/v1/organizations/' + identifier(scope.organization_id) + '/projects/' + item.projectId + '/approvals/' + item.id + '/responses';
  return { item, path, organizationId:identifier(scope.organization_id), revision: configurationNumber(request.revision, 1),
    binding: { platform_epoch: identifier(lease.platform_epoch), lease_generation: configurationNumber(lease.lease_generation, 1) } };
}

function projectPath(target: Pick<Target,'organization_id'|'project_id'>): string {
  return `/v1/organizations/${target.organization_id}/projects/${target.project_id}`;
}

function sessionPath(target: Target): string {
  return `${projectPath(target)}/sessions/${target.session_id}`;
}

type TaskRecord = {item: WorkTask; target: Target};
const unsupportedNativeMessage = '当前部署不支持本次请求的原生操作。平台正在核对执行状态，请勿重复下发。';
const taskAlerts = {
  waiting_input: '等待回答', waiting_approval: '等待审批', failed: '执行失败',
  reconciling: '状态待确认', succeeded: '执行结束', cancelled: '已取消',
};

function parseTask(value: unknown): TaskRecord {
  const raw = object(value);
  const target = parseTarget(raw.target);
  const state = HARNESS_RUN_STATES.find(candidate => candidate === raw.state);
  const { prompt_preview: promptPreview, unread } = raw;
  const acceptedAt = usageTime(raw.accepted_at);
  if (!state || !acceptedAt || typeof promptPreview !== 'string' || !promptPreview || [...promptPreview].length > 200
    || typeof unread !== 'boolean' || target.canSubmit !== false) throw new WorkbenchError('invalid_workbench_response');
  const item: WorkTask = { id: identifier(raw.id), sessionId: target.session_id, projectId: target.project_id,
    deploymentId: target.id, deploymentName: target.name, harness:target.harness, revision: configurationNumber(raw.revision,1),
    state, acceptedAt, promptPreview, unread };
  if (raw.shared_by !== undefined) item.sharedBy = identifier(raw.shared_by);
  if (target.canStop !== undefined) item.mayStop = target.canStop;
  if (raw.preparation_id !== undefined && !item.sharedBy) item.preparationId = identifier(raw.preparation_id);
  return { item, target };
}

function parseAlert(value: unknown) {
  const row = object(value);
  const { state } = row;
  if (typeof state !== 'string' || !Object.hasOwn(taskAlerts,state)) throw new WorkbenchError('invalid_workbench_response');
  const run = identifier(row.run_id);
  const project = identifier(row.project_id);
  return {
    project, run, key: identifier(row.event_id)+'/'+configurationNumber(row.revision,1),
    waiting: state === 'waiting_input' || state === 'waiting_approval',
    body: '项目 '+project.slice(0,8)+' · 任务 '+run.slice(0,8)+' · '+taskAlerts[state as keyof typeof taskAlerts],
  };
}

type ReviewedExperiment={manifest:ExperimentManifest;sha256:string;project:string;retry:boolean;currency:string|null;eligible:boolean[];
    tasks:ExperimentManifest['tasks'];candidates:ExperimentManifest['candidates'];policy:string;width:number;repetitions:number;
    trialIds:string[];progress?:ExperimentProgress;opened?:{ordinal:number;digest:string;revision:number;lastRequest?:string}};

export class DesktopWorkbench {
  private readonly signal = new AbortController();
  private exportableReports=new Map<string,ExperimentReport>();
  private reviewedExperiments=new Map<string,ReviewedExperiment>();
  private reviewedExperiment(plan:ExperimentManifest):ReviewedExperiment {
    return {manifest:plan,sha256:plan.sha256,project:projectPath(plan.dataset),trialIds:[],
      tasks:plan.tasks,candidates:plan.candidates,policy:plan.budget.budget_policy_id,width:plan.candidates.length*plan.draft.repetitions,repetitions:plan.draft.repetitions,
      currency:plan.budget.spend?.currency??null,retry:plan.draft.retry_undispatched===true,eligible:plan.trials.map(t=>!t.issues.length)};
  }
  private rememberExperiment(plan:ExperimentManifest) {
    const previous=this.reviewedExperiments.get(plan.draft.experiment_id);
    const next=this.reviewedExperiment(plan);
    if(previous?.sha256===next.sha256) next.trialIds=previous.trialIds;
    this.reviewedExperiments.set(plan.draft.experiment_id,next);
  }
  private experimentPreview:{manifest?:ExperimentManifest;key:string;targets?:Target[]}|'changed'|undefined;
  private evaluationScopes=new Map<string,EvaluationProject>();
  private datasetDraft:{preview:DatasetPreview;dataset:DatasetImport;key:string}|undefined;
  private comparisonScopes=new Map<string,Pick<Target,'organization_id'|'project_id'>>();
  private openedComparisons=new Map<string,{saved:Comparison;summary:ComparisonExport;progress?:ComparisonProgress;missingTicket?:string;ackRerun?:()=>void;canReview?:boolean;canPublish?:boolean;copy?:ComparisonPlan}>();
  private comparisonPreview:{targets:Target[];plan?:ComparisonPlan;origin?:Extract<ComparisonOrigin,{kind:'preset'}>}|undefined;
  private presetPage=new Map<string,ComparisonPreset[]>();
  private comparisonInputs:Submission|undefined;
  private targets = new Map<string, Target>();
  private selectable = new Set<string>();
  private project: string | undefined;

  // This directory includes read-only members and projects without a deployment.
  // It never replaces the reviewed permissions held by the experiment editor.
  listWorkbenchProjects(cursor: unknown) {
    return this.result(async () => {
      const query = directoryQuery(cursor);
      await this.negotiate();
      const data = await this.request('/v1/workbench/evaluation-projects?' + query, 200);
      this.signal.signal.throwIfAborted();
      if (!validEvaluationProjects(data) || data.items.length > directoryLimit ||
        new Set(data.items.map(item => item.organization_id)).size > 1) throw new WorkbenchError('invalid_workbench_response');
      const nextCursor = directoryCursor(cursor, data.items.map(item => item.project_id), data.next_cursor);
      const projects = data.items.map(item => item.organization_id + '/' + item.project_id);
      if (!cursor) this.selectable.clear();
      else if (projects.length && !this.selectable.has(data.items[0]!.organization_id + '/' + cursor))
        throw new WorkbenchError('invalid_workbench_response');
      for (const project of projects) this.selectable.add(project);
      return { projects, nextCursor };
    });
  }

  switchProject(scope: unknown): DesktopWorkbench | undefined {
    if (this.signal.signal.aborted || typeof scope !== 'string' || !this.selectable.has(scope)) return;
    if (this.project === scope) return this;
    // A fresh context fences late HTTP responses, notifications, files and command receipts.
    const next = new DesktopWorkbench(this.origin, this.accessToken, this.expiry, this.transport,
      this.build, this.notifications, this.login, this.cursorOwner);
    next.site = this.site;
    next.negotiatedUntil = this.negotiatedUntil;
    next.project = scope;
    next.selectable = new Set(this.selectable);
    this.close();
    return next;
  }

  private directoryPath(path: string) {
    if (!this.project) return path;
    return path + (path.includes('?') ? '&' : '?') + 'project_id=' + this.project.split('/')[1];
  }

  private checkProject(row: {organization_id:string; project_id:string}) {
    if (this.project && this.project !== row.organization_id + '/' + row.project_id)
      throw new WorkbenchError('invalid_workbench_response');
  }
  private readonly branches = new Map<string, { target: Target; ref: BranchRef; transferId?: string; handoffSource?: string }>();
  private readonly follows = new Map<string, Follow>();
  // A terminal reader no longer needs a stream, but its detail, files and
  // usage still depend on the scoped location until the renderer leaves.
  private readonly terminalReaders = new Map<string, string>();
  private approvals = new Map<string, ReturnType<typeof parseApproval>>();
  private questions = new Map<string, ReturnType<typeof parseQuestion>>();
  private directoryRead = 0;
  private taskRead = 0;
  private taskCache: {path:string;tag:string;data:Record<string,unknown>} | undefined;
  private taskRecords: TaskRecord[] = [];
  private readonly notified = new Set<string>();
  private noticeKeys: string[] = [];
  private questionRead = 0;
  private approvalRead = 0;
  private readonly responding = new Set<string>();
  private readonly managedTargets = new Map<string, string>();
  private readonly changingAdmission = new Set<string>();
  private readonly runs = new Map<string, RunLocation>();
  private readonly submissions = new Map<string, Submission>();
  private readonly acceptedSubmissions = new Map<string, { command: Submission; run: HarnessRun }>();
  private readonly stops = new Map<string, StopCommand>();
  private readonly origin: string | undefined;
  private negotiatedUntil = 0;
  private site: string | undefined;
  private negotiating: Promise<void> | undefined;
  private projectRead = 0;
  private deploymentRead = 0;
  private readonly dispositionPreviews=new Map<string,{key:string;impact:DispositionImpact}>();
  private readonly retentionPreviews=new Map<string,{key:string;body:RetentionChange}>();
  private projectScopes = new Map<string, string>();
  private managementPage: { projectId: string; scope: string; ids: Set<string>; grants: Map<string, string> } | undefined;
  private readonly files = new FrozenFileStore();
  private picking: { target: Target; controller: AbortController } | undefined;
  private selectionScope: string | undefined;
  private downloading = false;
  private readonly diagnostics=new Map<string,{preview:DiagnosticPreview;binding:string;revision:number;expires:number;
    prunedThrough:number;historyRemoved:boolean}>();

  constructor(
    origin: string | undefined,
    private accessToken: string,
    private expiry: number,
    private readonly transport: typeof fetch,
    private readonly build: { sourceCommit: string; appVersion: string },
    private readonly notifications?: {available(): boolean; show(body: string, projectId:string, runId:string): void; close(): void},
    private readonly login?: import('./login-session').DesktopLogin,
    private readonly cursorOwner?: CursorOwner,
  ) {
    this.origin = httpsApiOrigin(origin);
  }

  close(): void {
    this.dispositionPreviews.clear();
    this.retentionPreviews.clear();
    this.signal.abort();
    for (const key of this.follows.keys()) this.unfollow(key);
    this.files.close();
    this.accessToken = '';
    this.openedComparisons.clear();
    this.experimentPreview=undefined;
    this.reviewedExperiments.clear();
    this.exportableReports.clear();
    this.evaluationScopes.clear();
    this.datasetDraft=undefined;
    this.comparisonScopes.clear();
    this.presetPage.clear();
    this.comparisonPreview=undefined;
    this.comparisonInputs=undefined;
    this.selectable.clear();
    this.targets.clear();
    this.branches.clear();
    this.discardTasks();
    this.notified.clear();
    this.questions.clear();
    this.approvals.clear();
    this.managedTargets.clear();
    this.projectScopes.clear();
    this.managementPage = undefined;
    this.diagnostics.clear();
    this.runs.clear();
    this.terminalReaders.clear();
    this.submissions.clear();
    this.acceptedSubmissions.clear();
    this.stops.clear();
  }

  private async refreshLogin() {
    if (!this.login || this.signal.signal.aborted) return;
    const session = await this.login.current();
    if (!session || this.signal.signal.aborted) throw new WorkbenchError('sign_in_required');
    this.accessToken = session.accessToken;
    this.expiry = session.expiresAt;
  }

  private async response(path: string, expectedStatus: number, init?: RequestInit, signal?: AbortSignal, timeout = 8000,
    beforeSend?: () => void): Promise<Response> {
    if (!this.origin) throw new WorkbenchError('api_origin_required');
    if (this.login) await this.refreshLogin();
    if (this.expiry <= Date.now()) throw new WorkbenchError('sign_in_required');
    this.signal.signal.throwIfAborted();
    // Metadata after a rejected handshake is diagnostic only. It cannot grant a session.
    if (path !== '/v1/handshakes' && !(path === '/v1/meta' && !init)) {
      // Recheck writes even in an established session. Do not resend a failed mutation.
      await this.negotiate(Boolean(init?.method && init.method !== 'GET'));
      this.signal.signal.throwIfAborted();
      signal?.throwIfAborted();
      if (this.expiry <= Date.now()) throw new WorkbenchError('sign_in_required');
    }
    const token = this.accessToken;
    beforeSend?.();
    const response = await this.transport(new URL(path, this.origin), {
      ...init,
      headers: { accept: 'application/json', ...init?.headers, authorization: `Bearer ${token}` },
      signal: AbortSignal.any([this.signal.signal, AbortSignal.timeout(timeout), ...(signal ? [signal] : [])]),
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
    });
    if (response.status === expectedStatus || (response.status === 304 && path.startsWith('/v1/workbench/tasks?')
      && new Headers(init?.headers).has('if-none-match'))) return response;
    if ((response.status === 410 || response.status === 404) && path.includes('/input-requests/')) {
      await response.body?.cancel();
      throw new WorkbenchError('input_expired');
    }
    if (response.status === 410 && path.includes('/approvals/')) {
      await response.body?.cancel();
      throw new WorkbenchError('approval_expired');
    }
    if (response.status === 410 && /\/(?:events|stream)$/u.test(new URL(path, this.origin).pathname)) {
      const problem = await jsonResponse(response);
      if (problem.code === 'CURSOR_EXPIRED' && problem.retry_class === 'after_reconciliation') {
        throw new WorkbenchError('cursor_expired');
      }
      throw new WorkbenchError('business_unavailable');
    }
    if (response.status === 410 && /\/uploads(?:\/|$)/.test(path)) {
      const problem = await jsonResponse(response);
      if (problem.code === 'UPLOAD_EXPIRED') throw new WorkbenchError('upload_expired');
      throw new WorkbenchError('business_unavailable');
    }
    if (response.status === 404 && (path.startsWith('/v1/workbench/deployment-projects?') || /^\/v1\/organizations\/[^/]+\/projects\/[^/]+\/deployments\?/u.test(path))) {
      await response.body?.cancel();
      throw new WorkbenchError('management_unavailable');
    }
    const preparationRoute = /\/deployments\/[^/]+\/(?:preparations|preparation-members|first-preparations)(?:[/?]|$)/u.test(path);
    if (response.status === 404 && preparationRoute) {
      await response.body?.cancel();
      throw new WorkbenchError('preparation_unavailable');
    }
    if (response.status === 404 && /\/configuration(?:$|\/)/u.test(path)) {
      await response.body?.cancel();
      throw new WorkbenchError('configuration_unavailable');
    }
    if (response.status === 404 && path.endsWith('/admission')) {
      await response.body?.cancel();
      throw new WorkbenchError('admission_unavailable');
    }
    if (response.status === 404 && (path.endsWith('/run-submissions:lookup') || path.endsWith('/rerun-receipt'))) {
      const problem = await jsonResponse(response);
      if (problem.code === 'NOT_FOUND') throw new WorkbenchError('receipt_not_found');
      throw new WorkbenchError('business_unavailable');
    }
    if (response.status === 503 && path.endsWith('/content') && (init?.method ?? 'GET') === 'GET') {
      await response.body?.cancel();
      throw new WorkbenchError('download_unavailable');
    }
    if (response.status === 404 && /\/artifacts(?:\/|$)/u.test(path)) {
      // The file service may be absent. A typed denial from a registered route
      // instead means the caller must discard the previously listed record.
      const problem = await jsonResponse(response).catch(() => undefined);
      throw new WorkbenchError(problem?.code === 'NOT_FOUND' ? 'history_not_found' : 'files_unavailable');
    }
    if (response.status === 404 && /\/(uploads|input-snapshots)(?:\/|$)/.test(path)) {
      await response.body?.cancel();
      throw new WorkbenchError('files_unavailable');
    }
    // A resumed read has the same visibility rules as the original request.
    if (response.status === 404 && (expectedStatus === 200 || expectedStatus === 206)) {
      const problem = await jsonResponse(response);
      if (problem.code === 'NOT_FOUND') throw new WorkbenchError('history_not_found');
      throw new WorkbenchError('business_unavailable');
    }
    if ([400, 409, 422, 429].includes(response.status)) {
      const problem = await jsonResponse(response);
      if ((path.endsWith('/disposition')||path.endsWith('/export')) && ['REVISION_CONFLICT','IDEMPOTENCY_CONFLICT'].includes(String(problem.code)))
        throw new WorkbenchError('disposition_changed');
      if (path==='/v1/workbench/team' && ['REVISION_CONFLICT','IDEMPOTENCY_CONFLICT'].includes(String(problem.code)))
        throw new WorkbenchError('team_changed');
      if (problem.code === 'REVISION_CONFLICT' && path.endsWith('/stop')) throw new WorkbenchError('stop_revision_changed');
      if (problem.code === 'REVISION_CONFLICT' && path.endsWith('/retention')) throw new WorkbenchError('retention_changed');
      if (problem.code === 'REVISION_CONFLICT' && path.endsWith('/usage-limits')) throw new WorkbenchError('limits_changed');
      if (problem.code === 'REVISION_CONFLICT' && path.endsWith('/runs')) throw new WorkbenchError('handoff_changed');
      if (problem.code === 'REVISION_CONFLICT' && (path.endsWith('/read') || path.endsWith('/rerun'))) throw new WorkbenchError('task_changed');
      if (problem.code === 'REVISION_CONFLICT' && path.endsWith('/deployments')) throw new WorkbenchError('deployment_name_taken');
      if ((path.endsWith('/experiments') || path.endsWith('/experiments/preview') || (path.includes('/experiments/') && (path.endsWith('/execution')||path.endsWith('/reviews')))) && problem.code==='REVISION_CONFLICT') throw new WorkbenchError('experiment_changed');
      if (path.endsWith('/datasets') && problem.code==='REVISION_CONFLICT') throw new WorkbenchError('dataset_changed');
      if (path.includes('/comparisons') && problem.code==='CONFIGURATION_UNAVAILABLE') throw new WorkbenchError('comparison_unconfigured');
      if ((path.includes('/comparisons')||path.endsWith('/comparison-presets')) && problem.code==='REVISION_CONFLICT') throw new WorkbenchError('comparison_changed');
      if (problem.code === 'IDEMPOTENCY_CONFLICT') throw new WorkbenchError('idempotency_conflict');
      if (response.status === 409 && preparationRoute) {
        if (problem.code === 'REVISION_CONFLICT') throw new WorkbenchError('preparation_conflict');
        if (problem.code === 'CONFIGURATION_UNAVAILABLE') throw new WorkbenchError('configuration_option_unavailable');
      }
      if (problem.code==='REVISION_CONFLICT' && (path.includes('/model-secrets/') || path.endsWith('/credential'))) throw new WorkbenchError('configuration_revision_changed');
      if (response.status === 409 && /\/configuration\//u.test(path)) {
        if (problem.code === 'MODEL_CHECK_REQUIRED') throw new WorkbenchError('model_check_required');
        if (problem.code === 'REVISION_CONFLICT') throw new WorkbenchError('configuration_revision_changed');
        if (problem.code === 'CONFIGURATION_UNAVAILABLE') throw new WorkbenchError('configuration_option_unavailable');
      }
      if (response.status === 409 && path.endsWith('/admission') && problem.code === 'REVISION_CONFLICT') throw new WorkbenchError('admission_revision_changed');
      if (response.status === 409 && path.endsWith('/admission') && problem.code === 'CONFIGURATION_UNAVAILABLE') throw new WorkbenchError('configuration_option_unavailable');
      if (response.status === 409 && problem.code === 'PLATFORM_DRAINING') throw new WorkbenchError('platform_draining');
      if (response.status === 409 && problem.code === 'DEPLOYMENT_DRAINING') throw new WorkbenchError('deployment_draining');
      if (path.endsWith('/branches') && problem.code === 'CAPABILITY_UNSUPPORTED') throw new WorkbenchError('branch_unsupported');
      if (problem.code==='CAPABILITY_UNSUPPORTED') throw new WorkbenchError('capability_unsupported');
      if (path.endsWith('/branches') && ['CONFIGURATION_UNAVAILABLE', 'REVISION_CONFLICT'].includes(String(problem.code))) {
        throw new WorkbenchError('deployment_changed');
      }
      if (problem.code === 'VERSION_INCOMPATIBLE') {
        this.negotiatedUntil = 0;
        throw new WorkbenchError('version_incompatible');
      }
      if (response.status === 429 && problem.code === 'QUOTA_EXCEEDED'
        && response.headers.get('x-harniqo-limit-scope') === 'organization-requests') {
        throw new WorkbenchError('organization_rate_limited');
      }
      if (problem.code === 'QUOTA_EXCEEDED') throw new WorkbenchError(
        (path.endsWith('/uploads') || path.includes('/uploads/')) ? 'upload_quota_exceeded' : 'quota_exceeded');
      if (problem.code === 'BUDGET_EXCEEDED') throw new WorkbenchError('budget_exceeded');
      if (problem.code === 'UPLOAD_EXPIRED') throw new WorkbenchError('upload_expired');
      if (problem.code === 'INTEGRITY_MISMATCH') throw new WorkbenchError('upload_integrity_failed');
      if (problem.code === 'VALIDATION_FAILED' && response.status === 400 && this.project
        && !init?.method && path === this.directoryPath(deploymentDirectory)) {
        throw new WorkbenchError('project_filter_unavailable');
      }
      if (problem.code === 'VALIDATION_FAILED') throw new WorkbenchError('invalid_workbench_input');
      throw new WorkbenchError('business_unavailable');
    }
    await response.body?.cancel();
    if (response.status === 401) {
      await this.login?.rejected(token);
      throw new WorkbenchError('sign_in_required');
    }
    if (response.status === 403) throw new WorkbenchError('access_denied');
    if (response.status === 404 && expectedStatus === 202) throw new WorkbenchError('deployment_changed');
    throw new WorkbenchError('business_unavailable');
  }

  private async request(path: string, expectedStatus: number, init?: RequestInit, signal?: AbortSignal, timeout = 8000) {
    return jsonResponse(await this.response(path, expectedStatus, init, signal, timeout));
  }

  private async result<T>(operation: () => Promise<T>): Promise<WorkspaceResult<T>> {
    if (this.login) {
      try { await this.refreshLogin(); }
      catch { this.close(); return { ok: false, error: 'sign_in_required' }; }
    }
    if (this.signal.signal.aborted || this.expiry <= Date.now()) {
      this.close();
      return { ok: false, error: 'sign_in_required' };
    }
    try {
      const result = await operation();
      this.signal.signal.throwIfAborted();
      return { ok: true, ...result };
    } catch (error) {
      if (!this.signal.signal.aborted && error instanceof DesktopUpgradeRequired) {
        return { ok: false, error: error.message, version: error.version };
      }
      if (!this.signal.signal.aborted && error instanceof DuplicateFileName) {
        return { ok: false, error: error.message, duplicateName: error.duplicateName };
      }
      return {
        ok: false,
        error: this.signal.signal.aborted ? 'sign_in_required'
          : error instanceof WorkbenchError || error instanceof FileInputError ? error.message : 'business_unavailable',
      };
    }
  }

  private incompatible(metadata: unknown): WorkbenchError {
    if (supportedPlatform(metadata)) {
      const minimum = metadata.minimum_component_versions.desktop;
      const sameSite = !this.site || this.site === metadata.platform_id + '/' + metadata.platform_epoch;
      if (sameSite && acceptsComponent(metadata,'desktop',minimum,[contractVersion])
        && !acceptsComponent(metadata,'desktop',this.build.appVersion,[contractVersion])) {
        return new DesktopUpgradeRequired({ current: this.build.appVersion, minimum, platform: metadata.software_version });
      }
    }
    return new WorkbenchError('version_incompatible');
  }

  private async negotiate(refresh = false) {
    if (!refresh && this.negotiatedUntil > Date.now()) return;
    // A mutation needs an observation started after it was requested. A
    // handshake already in flight may predate a rollout or epoch change.
    if (refresh && this.negotiating) await this.negotiating;
    this.negotiatedUntil = 0;
    this.negotiating ??= (async () => {
      const platform = await this.request('/v1/handshakes', 200, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          component: 'desktop', build_id: this.build.sourceCommit, software_version: this.build.appVersion,
          supported_contract_versions: [contractVersion],
        }),
      }).catch(async error => {
        if (!(error instanceof WorkbenchError) || error.message !== 'version_incompatible') throw error;
        const metadata = await this.request('/v1/meta', 200, undefined, undefined, 3000).catch(() => undefined);
        throw this.incompatible(metadata);
      });
      if (!supportedPlatform(platform) || !acceptsComponent(platform,'desktop',this.build.appVersion,[contractVersion])) {
        throw this.incompatible(platform);
      }
      const site = platform.platform_id + '/' + platform.platform_epoch;
      if (this.site && this.site !== site) throw new WorkbenchError('platform_changed');
      this.site = site;
      this.negotiatedUntil = Date.now() + 30_000;
    })().finally(() => { this.negotiating = undefined; });
    await this.negotiating;
  }

  private cursor(target: Target) {
    if (!this.cursorOwner) return;
    if (!this.origin || !this.site) throw new WorkbenchError('platform_changed');
    return submissionCursor(this.cursorOwner, this.origin, this.site, target);
  }

  private rerunCursor(source:Comparison) {
    if(!this.cursorOwner) return;
    if(!this.origin || !this.site) throw new WorkbenchError('platform_changed');
    return comparisonRerunCursor(this.cursorOwner,this.origin,this.site,source);
  }

  private recoveryStatus(target: Target) {
    try {
      const record = this.cursor(target)?.read();
      return record ? { pendingTicket: record.ticket } : {};
    } catch {
      return { recoveryUnavailable: true as const };
    }
  }

  list() {
    const ticket = ++this.directoryRead;
    return this.result(async () => {
      await this.negotiate();
      let legacy = false;
      let body: Record<string, unknown>;
      try {
        body = await this.request(this.directoryPath(deploymentDirectory), 200);
      } catch (error) {
        // Early 0.1 servers reject project_id. Only the authenticated, read-only
        // deployment directory has an equivalent bounded response without it.
        if (!(error instanceof WorkbenchError) || error.message !== 'project_filter_unavailable'
          || !this.project || !this.selectable.has(this.project)) throw error;
        await this.negotiate(true);
        body = await this.request(deploymentDirectory, 200);
        legacy = true;
      }
      if (!Array.isArray(body.deployments) || body.deployments.length > maxDeployments) {
        throw new WorkbenchError('invalid_workbench_response');
      }
      this.signal.signal.throwIfAborted();
      // Admission refreshes and project selection both reload this directory.
      // A delayed response must not restore a previous session or its grants.
      if (ticket !== this.directoryRead) throw new WorkbenchError('deployment_changed');
      const rows = body.deployments.map(parseTarget);
      const org = this.project?.split('/')[0] ?? rows[0]?.organization_id;
      if (new Set(rows.map(row => row.id)).size !== rows.length || rows.some(row => row.organization_id !== org)) {
        throw new WorkbenchError('invalid_workbench_response');
      }
      const targets = legacy ? rows.filter(row => org + '/' + row.project_id === this.project) : rows;
      for (const target of targets) this.checkProject(target);
      const indexed = new Map(targets.map(target => [target.id, target]));
      // Once a candidate changes, returning to its original state cannot
      // revive an earlier confirmation or an outstanding preview request.
      const changed=(t:Target)=>!isDeepStrictEqual(indexed.get(t.id),t);
      if (this.picking && changed(this.picking.target)) this.picking.controller.abort(new WorkbenchError('deployment_changed'));
      if (this.comparisonPreview?.targets.some(changed)) this.comparisonPreview=undefined;
      const review=this.experimentPreview;
      if (review!=='changed' && review?.targets?.some(changed)) this.experimentPreview='changed';
      this.targets = indexed;
      for (const [session, { target }] of this.branches) {
        const root = indexed.get(target.id);
        if (!root || projectPath(root) !== projectPath(target)) this.branches.delete(session);
      }
      for (const [id, scope] of this.managedTargets) {
        const current = indexed.get(id);
        if (!current || projectPath(current) !== scope) this.managedTargets.delete(id);
      }
      return { ...(legacy ? { legacyDirectory: true as const } : {}), deployments: targets.map(({ id, name, harness, handoffMode, canSubmit, canStop, canUpload, session_id, project_id }) => ({
        ...this.recoveryStatus(indexed.get(id)!), organizationId: indexed.get(id)!.organization_id,
        id, name, harness, sessionId: session_id, projectId: project_id, ...(handoffMode ? { handoffMode } : {}), ...(canSubmit === undefined ? {} : { canSubmit }),
        ...(canStop === undefined ? {} : { canStop }), ...(canUpload === undefined ? {} : { canUpload }),
      })) };
    });
  }

  managementProjects(cursor: unknown) {
    return this.result(async () => {
      const query = directoryQuery(cursor);
      const ticket = ++this.projectRead;
      this.deploymentRead++;
      this.projectScopes.clear();
      this.managementPage = undefined;
      await this.negotiate();
      const raw = await this.request(this.directoryPath(`/v1/workbench/deployment-projects?${query}`), 200);
      if (!Array.isArray(raw.projects) || raw.projects.length > directoryLimit) throw new WorkbenchError('invalid_workbench_response');
      const scopes = new Map<string, string>();
      let organization: string | undefined;
      const projects = raw.projects.map(value => {
        const row = object(value);
        const project = identifier(row.project_id);
        const org = identifier(row.organization_id);
        if (row.can_manage !== true || (organization !== undefined && organization !== org)) throw new WorkbenchError('invalid_workbench_response');
        this.checkProject({organization_id:org,project_id:project});
        organization = org;
        scopes.set(project, `/v1/organizations/${org}/projects/${project}`);
        return project;
      });
      const nextCursor = directoryCursor(cursor, projects, raw.next_cursor);
      if (ticket !== this.projectRead) throw new WorkbenchError('deployment_changed');
      this.signal.signal.throwIfAborted();
      this.projectScopes = scopes;
      return { projects, nextCursor };
    });
  }

  mcpSecret(projectId:unknown,target:unknown,change?:unknown) {
    return this.result(async ()=>{
      const binding=object(target);
      const {installation_id,secret_ref,secret_version}=binding;
      if (typeof projectId!=='string' || !uuid.test(projectId) || Object.keys(binding).length!==3 ||
        typeof installation_id!=='string' || !uuid.test(installation_id) || typeof secret_ref!=='string' || !uuid.test(secret_ref) ||
        typeof secret_version!=='number' || !Number.isSafeInteger(secret_version) || secret_version<1)
        throw new WorkbenchError('invalid_workbench_input');
      const scope=this.projectScopes.get(projectId);
      if (!scope) throw new WorkbenchError('access_denied');
      const ticket=this.projectRead;
      const row=object(await this.request(scope+'/mcp-installations/'+installation_id+'/credential',200,secretRequest(change)));
      if (ticket!==this.projectRead || this.projectScopes.get(projectId)!==scope) throw new WorkbenchError('deployment_changed');
      this.signal.signal.throwIfAborted();
      const info=secretInfo(row,secret_ref,change!==undefined,9);
      const installations=configurationNumber(row.installations,0),grants=configurationNumber(row.grants,0);
      if (row.secret_version!==secret_version || (info.revoked && (installations || grants)))
        throw new WorkbenchError('invalid_workbench_response');
      return {secret:{...info,secret_version,installations,grants}};
    });
  }

  mcpInstallations(projectId: unknown, cursor: unknown) {
    return this.result(async () => {
      const query = directoryQuery(cursor);
      if (typeof projectId !== 'string' || !uuid.test(projectId)) throw new WorkbenchError('invalid_workbench_input');
      const scope = this.projectScopes.get(projectId);
      if (!scope) throw new WorkbenchError('access_denied');
      const ticket = this.projectRead;
      const raw = await this.request(`${scope}/mcp-installations?${query}`, 200);
      if (ticket !== this.projectRead || this.projectScopes.get(projectId) !== scope) throw new WorkbenchError('deployment_changed');
      this.signal.signal.throwIfAborted();
      if (!Array.isArray(raw.installations) || raw.installations.length > directoryLimit)
        throw new WorkbenchError('invalid_workbench_response');
      const installations = raw.installations.map(mcpInstallation);
      return { installations, nextCursor: directoryCursor(cursor, installations.map(row => row.installation_id), raw.next_cursor) };
    });
  }

  projectDeployments(projectId: unknown, cursor: unknown) {
    return this.result(async () => {
      const query = directoryQuery(cursor);
      if (typeof projectId !== 'string' || !uuid.test(projectId)) throw new WorkbenchError('invalid_workbench_input');
      const scope = this.projectScopes.get(projectId);
      if (!scope) throw new WorkbenchError('access_denied');
      const ticket = ++this.deploymentRead;
      this.managementPage = undefined;
      try {
        const raw = await this.request(`${scope}/deployments?${query}`, 200);
        if (!Array.isArray(raw.deployments) || raw.deployments.length > directoryLimit) throw new WorkbenchError('invalid_workbench_response');
        const deployments: ManagedDeployment[] = raw.deployments.map(value => {
          const row = object(value);
          if (typeof row.name !== 'string' || !row.name.trim() || [...row.name].length > 128 || /[\p{Cc}\p{Cf}]/u.test(row.name)
            || (row.mode !== 'accepting' && row.mode !== 'draining') || typeof row.revision !== 'number'
            || !Number.isSafeInteger(row.revision) || row.revision < 1) throw new WorkbenchError('invalid_workbench_response');
          return { id: identifier(row.deployment_id), name: row.name, mode: row.mode, revision: row.revision, ...connectionFlag(row) };
        });
        const ids = deployments.map(row => row.id);
        const nextCursor = directoryCursor(cursor, ids, raw.next_cursor);
        if (ticket !== this.deploymentRead || this.projectScopes.get(projectId) !== scope) throw new WorkbenchError('deployment_changed');
        this.signal.signal.throwIfAborted();
        this.managementPage = { projectId, scope, ids: new Set(ids), grants: new Map() };
        return { deployments, nextCursor };
      } catch (error) {
        if (ticket === this.deploymentRead && error instanceof WorkbenchError && error.message === 'access_denied') this.projectScopes.delete(projectId);
        throw error;
      }
    });
  }

  createProjectDeployment(projectId: unknown, name: unknown, key: unknown) {
    return this.result(async () => {
      if (typeof projectId!=='string' || !uuid.test(projectId) || typeof key!=='string' || !uuid.test(key)
        || typeof name!=='string' || !name || name.trim()!==name || [...name].length>128 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(name))
        throw new WorkbenchError('invalid_workbench_input');
      const page=this.managementPage;
      if (!page || page.projectId!==projectId || page.scope!==this.projectScopes.get(projectId))
        throw new WorkbenchError('access_denied');
      const raw=await this.request(page.scope+'/deployments',200,{
        method:'POST',headers:{'idempotency-key':key,'content-type':'application/json'},body:JSON.stringify({name}),
      });
      const id=identifier(raw.deployment_id);
      if (raw.name!==name) throw new WorkbenchError('invalid_workbench_response');
      this.signal.signal.throwIfAborted();
      if (this.managementPage!==page || page.scope!==this.projectScopes.get(projectId)) throw new WorkbenchError('deployment_changed');
      page.ids.add(id);
      return {deployment:{id,name}};
    });
  }

  private admissionContext(id: string, projectId: unknown) {
    if (projectId !== undefined) {
      if (typeof projectId !== 'string' || !uuid.test(projectId)) throw new WorkbenchError('invalid_workbench_input');
      const page = this.managementPage;
      if (page?.projectId !== projectId || !page.ids.has(id) || page.scope !== this.projectScopes.get(projectId)) {
        throw new WorkbenchError('access_denied');
      }
      return { scope: page.scope, grants: page.grants };
    }
    const target = this.targets.get(id);
    if (!target) throw new WorkbenchError('deployment_changed');
    return { scope: projectPath(target), grants: this.managedTargets };
  }

  private revokeAdmission(deploymentId: string, grants: Map<string, string>, projectId: unknown) {
    grants.delete(deploymentId);
    if (typeof projectId === 'string' && this.managementPage?.grants === grants) {
      this.deploymentRead++;
      this.managementPage = undefined;
      this.projectScopes.delete(projectId);
    }
  }

  private withManagedDeployment<T>(projectId: unknown, deploymentId: unknown,
    operation: (path: string, id: string, scope:string) => Promise<T>): Promise<WorkspaceResult<T>> {
    return this.result(async () => {
      if (typeof projectId !== 'string' || !uuid.test(projectId) || typeof deploymentId !== 'string' || !uuid.test(deploymentId)) {
        throw new WorkbenchError('invalid_workbench_input');
      }
      const { scope, grants } = this.admissionContext(deploymentId, projectId);
      try {
        const result = await operation(`${scope}/deployments/${deploymentId}`, deploymentId, scope);
        const current = this.admissionContext(deploymentId, projectId);
        if (current.grants !== grants || current.scope !== scope) throw new WorkbenchError('deployment_changed');
        return result;
      } catch (error) {
        if (error instanceof WorkbenchError && error.message === 'access_denied') this.revokeAdmission(deploymentId, grants, projectId);
        throw error;
      }
    });
  }

  deploymentRollout(projectId: unknown, deploymentId: unknown, command?: unknown, key?: unknown) {
    return this.withManagedDeployment(projectId, deploymentId, async (path, id) => {
      if (command !== undefined || key !== undefined) {
        if (!validRolloutCommand(command) || typeof key !== 'string' || !uuid.test(key)) {
          throw new WorkbenchError('invalid_workbench_input');
        }
      }
      const raw = await this.request(path + '/configuration/rollouts', 200, typeof key === 'string' ? {
        method: 'POST', headers: { 'idempotency-key': key, 'content-type': 'application/json' }, body: JSON.stringify(command),
      } : undefined);
      if (!validRolloutStatus(raw) || raw.deployment_id !== id) throw new WorkbenchError('invalid_workbench_response');
      if (validRolloutCommand(command)) {
        const job = raw.job;
        if (!job) throw new WorkbenchError('invalid_workbench_response');
        const matches = command.action === 'start' ? job.option_id === command.option_id && job.state === 'draining'
          : command.action === 'recover' ? job.recovery_of === command.job_id && job.state === 'draining'
            && job.source_revision_id === command.target_revision_id && job.rollback_revision_id === command.source_revision_id
          : job.id === command.job_id;
        if (!matches) throw new WorkbenchError('invalid_workbench_response');
      }
      return { rollout: raw };
    });
  }

  deploymentLifecycle(projectId: unknown, deploymentId: unknown) {
    return this.withManagedDeployment(projectId, deploymentId, async (path, id) => {
      const lifecycle = await this.request(path + '/lifecycle?include_connection=true', 200).catch(error=>{
        // Older control planes reject the opt-in flag. Keep existing deployment
        // management readable there. Never retry a mutation in a different form.
        if (error instanceof WorkbenchError && error.message==='invalid_workbench_input') return this.request(path+'/lifecycle',200);
        throw error;
      });
      if (!validDeploymentLifecycle(lifecycle) || lifecycle.deployment_id !== id) throw new WorkbenchError('invalid_workbench_response');
      return { lifecycle };
    });
  }

  readConfiguration(projectId: unknown, deploymentId: unknown) {
    return this.withManagedDeployment(projectId, deploymentId, async (path, id) => ({
      configuration: parseConfiguration(await this.request(path + '/configuration', 200), id),
    }));
  }

  configurationOptions(projectId: unknown, deploymentId: unknown, cursor?: unknown) {
    return this.withManagedDeployment(projectId, deploymentId, async path => {
      const query = directoryQuery(cursor);
      const raw = await this.request(`${path}/configuration/options?${query}`, 200);
      if (!Array.isArray(raw.options) || raw.options.length > directoryLimit) throw new WorkbenchError('invalid_workbench_response');
      const options = raw.options.map(configurationOption);
      return { options, nextCursor: directoryCursor(cursor, options.map(option => option.option_id), raw.next_cursor) };
    });
  }

  configurationHistory(projectId: unknown, deploymentId: unknown, cursor?: unknown) {
    return this.withManagedDeployment(projectId, deploymentId, async (path, id) => {
      const raw = await this.request(`${path}/configuration/revisions?${directoryQuery(cursor)}`, 200);
      if (raw.deployment_id !== id || !Array.isArray(raw.revisions) || raw.revisions.length > directoryLimit) {
        throw new WorkbenchError('invalid_workbench_response');
      }
      const time = (value: unknown) => {
        const iso = usageTime(value);
        if (!iso) throw new WorkbenchError('invalid_workbench_response');
        return iso;
      };
      const revisions = raw.revisions.map(value => {
        const row = object(value);
        const retired = row.retirement === null ? null : object(row.retirement);
        return { ...publication(row), published_by: identifier(row.published_by), published_at: time(row.published_at),
          retirement: retired && { principal_id: identifier(retired.principal_id), recorded_at: time(retired.recorded_at) } };
      });
      // Pages are ordered by publication time. UUID order alone cannot establish continuity.
      const ids = revisions.map(item => item.deployment_revision_id);
      const nextCursor = raw.next_cursor === null ? null : identifier(raw.next_cursor);
      if (new Set(ids).size !== ids.length || ids.some(value => value === cursor)
        || (nextCursor && nextCursor !== ids.at(-1))) throw new WorkbenchError('invalid_workbench_response');
      return { revisions, nextCursor };
    });
  }

  modelSecret(projectId:unknown,deploymentId:unknown,ref:unknown,change?:unknown) {
    return this.withManagedDeployment(projectId,deploymentId,async (_path,_id,scope)=>{
      if (typeof ref!=='string' || !uuid.test(ref)) throw new WorkbenchError('invalid_workbench_input');
      const row=object(await this.request(scope+'/model-secrets/'+ref,200,secretRequest(change)));
      return {secret:secretInfo(row,ref,change!==undefined,6)};
    });
  }

  requestModelCheck(projectId: unknown, deploymentId: unknown, option: unknown, revision: unknown, key: unknown) {
    return this.withManagedDeployment(projectId, deploymentId, async path => {
      if (typeof option !== 'string' || !uuid.test(option) || typeof revision !== 'number' || !Number.isSafeInteger(revision)
        || revision < 1 || typeof key !== 'string' || !uuid.test(key)) throw new WorkbenchError('invalid_workbench_input');
      const raw = await this.request(path + '/configuration/checks', 200, {
        method: 'POST', headers: { 'idempotency-key': key, 'content-type': 'application/json' },
        body: JSON.stringify({option_id:option,expected_revision:revision}),
      });
      return {check:modelCheck(raw, option, revision)};
    });
  }

  retireConfiguration(projectId: unknown, deploymentId: unknown, option: unknown, revision: unknown, key: unknown) {
    return this.withManagedDeployment(projectId, deploymentId, (path, id) => {
      if (typeof option !== 'string' || !uuid.test(option)) throw new WorkbenchError('invalid_workbench_input');
      return this.writeConfiguration(path + '/configuration/retirements', id, revision, key, option, true);
    });
  }

  private async writeConfiguration(path: string, deploymentId: string, revision: unknown, key: unknown, option?: string, retire = false) {
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0 || typeof key !== 'string' || !uuid.test(key)) {
      throw new WorkbenchError('invalid_workbench_input');
    }
    const raw = await this.request(path, 200, {
      method: option && !retire ? 'PUT' : 'POST', headers: { 'idempotency-key': key, 'content-type': 'application/json' },
      body: JSON.stringify(option ? { option_id: option, expected_revision: revision } : { expected_revision: revision }),
    });
    const configuration = parseConfiguration(raw, deploymentId);
    if (configuration.revision < revision || (retire
      ? configuration.revision !== revision + 1 || !configuration.published || configuration.published.option.option_id === option || configuration.draft?.option_id === option
      : option ? configuration.draft?.option_id !== option : !configuration.published)) {
      throw new WorkbenchError('invalid_workbench_response');
    }
    return { configuration };
  }

  saveConfigurationDraft(projectId: unknown, deploymentId: unknown, option: unknown, revision: unknown, key: unknown) {
    return this.withManagedDeployment(projectId, deploymentId, (path, id) => {
      if (typeof option !== 'string' || !uuid.test(option)) throw new WorkbenchError('invalid_workbench_input');
      return this.writeConfiguration(path + '/configuration/draft', id, revision, key, option);
    });
  }

  publishConfiguration(projectId: unknown, deploymentId: unknown, revision: unknown, key: unknown) {
    return this.withManagedDeployment(projectId, deploymentId, (path, id) => this.writeConfiguration(path + '/configuration/revisions', id, revision, key));
  }

  preparationMembers(projectId: unknown, deploymentId: unknown, cursor?: unknown, first: unknown=false) {
    return this.withManagedDeployment(projectId, deploymentId, async path => {
      if (typeof first !== 'boolean') throw new WorkbenchError('invalid_workbench_input');
      const raw = await this.request(`${path}/${first ? 'first-preparations' : 'preparation-members'}?${directoryQuery(cursor)}`, 200);
      if (!Array.isArray(raw.members) || raw.members.length > directoryLimit) throw new WorkbenchError('invalid_workbench_response');
      const members = raw.members.map(value => identifier(object(value).principal_id));
      return { members, nextCursor: directoryCursor(cursor, members, raw.next_cursor) };
    });
  }

  preparations(projectId: unknown, deploymentId: unknown, cursor?: unknown) {
    return this.withManagedDeployment(projectId, deploymentId, async path => {
      const raw = await this.request(`${path}/preparations?${directoryQuery(cursor)}`, 200);
      if (!Array.isArray(raw.preparations) || raw.preparations.length > directoryLimit) throw new WorkbenchError('invalid_workbench_response');
      const preparations = raw.preparations.map(parsePreparation);
      return { preparations, nextCursor: directoryCursor(cursor, preparations.map(row => row.preparation_id), raw.next_cursor) };
    });
  }

  // A task can reveal its own managed workspace. That does not grant directory,
  // configuration, preparation creation or retry access to the deployment.
  private withTaskPreparation<T>(projectId: unknown, deploymentId: unknown, preparationId: unknown,
    operation: (path: string) => Promise<T>) {
    const task = () => this.taskRecords.find(({item}) => typeof preparationId === 'string' && item.preparationId === preparationId
      && item.projectId === projectId && item.deploymentId === deploymentId);
    const record = task();
    if (!record) return this.withManagedDeployment(projectId,deploymentId,operation);
    return this.result(async () => {
      const result = await operation(projectPath(record.target)+'/deployments/'+record.target.id);
      if (task()?.item.id !== record.item.id) throw new WorkbenchError('deployment_changed');
      return result;
    });
  }

  readPreparation(projectId: unknown, deploymentId: unknown, preparationId: unknown) {
    return this.withTaskPreparation(projectId, deploymentId, preparationId, async path => {
      if (typeof preparationId !== 'string' || !uuid.test(preparationId)) throw new WorkbenchError('invalid_workbench_input');
      const preparation = parsePreparation(await this.request(`${path}/preparations/${preparationId}`, 200));
      if (preparation.preparation_id !== preparationId) throw new WorkbenchError('invalid_workbench_response');
      return { preparation };
    });
  }

  startPreparation(projectId: unknown, deploymentId: unknown, principalId: unknown, revisionId: unknown, key: unknown, first: unknown=false) {
    return this.withManagedDeployment(projectId, deploymentId, async path => {
      if (typeof principalId !== 'string' || !uuid.test(principalId) || typeof revisionId !== 'string' || !uuid.test(revisionId)
        || typeof key !== 'string' || !uuid.test(key)) throw new WorkbenchError('invalid_workbench_input');
      if (typeof first !== 'boolean') throw new WorkbenchError('invalid_workbench_input');
      const preparation = parsePreparation(await this.request(path + (first ? '/first-preparations' : '/preparations'), 200, {
        method: 'POST', headers: { 'idempotency-key': key, 'content-type': 'application/json' },
        body: JSON.stringify({ principal_id: principalId, deployment_revision_id: revisionId }),
      }));
      if (preparation.principal_id !== principalId || preparation.deployment_revision_id !== revisionId) {
        throw new WorkbenchError('invalid_workbench_response');
      }
      return { preparation };
    });
  }

  changePreparation(projectId: unknown, deploymentId: unknown, preparationId: unknown, action: unknown, revision: unknown, key: unknown) {
    return this.withTaskPreparation(projectId, deploymentId, action === 'cleanup' ? preparationId : undefined, async path => {
      if (typeof preparationId !== 'string' || !uuid.test(preparationId) || (action !== 'retry' && action !== 'cleanup')
        || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 || typeof key !== 'string' || !uuid.test(key)) {
        throw new WorkbenchError('invalid_workbench_input');
      }
      const preparation = parsePreparation(await this.request(`${path}/preparations/${preparationId}/${action}`, 200, {
        method: 'POST', headers: { 'idempotency-key': key, 'content-type': 'application/json' },
        body: JSON.stringify({ expected_revision: revision }),
      }));
      if (preparation.preparation_id !== preparationId || preparation.revision < revision) throw new WorkbenchError('invalid_workbench_response');
      return { preparation };
    });
  }

  readAdmission(deploymentId: unknown, projectId?: unknown) {
    return this.result(async () => {
      if (typeof deploymentId !== 'string' || !uuid.test(deploymentId)) throw new WorkbenchError('invalid_workbench_input');
      const { scope, grants } = this.admissionContext(deploymentId, projectId);
      try {
        const admission = parseAdmission(await this.request(`${scope}/deployments/${deploymentId}/admission`, 200), deploymentId);
        const current = this.admissionContext(deploymentId, projectId);
        if (current.scope !== scope || current.grants !== grants) throw new WorkbenchError('deployment_changed');
        if (projectId !== undefined && !admission.canManage) throw new WorkbenchError('access_denied');
        if (admission.canManage) grants.set(deploymentId, scope);
        else grants.delete(deploymentId);
        return { admission };
      } catch (error) {
        if (error instanceof WorkbenchError && error.message === 'access_denied') this.revokeAdmission(deploymentId, grants, projectId);
        else grants.delete(deploymentId);
        throw error;
      }
    });
  }

  setAdmission(deploymentId: unknown, mode: unknown, revision: unknown, key: unknown, projectId?: unknown, connectReleaseId?:unknown) {
    return this.result(async () => {
      if (connectReleaseId!==undefined && (mode!=='accepting' || projectId===undefined ||
        typeof connectReleaseId!=='string' || !uuid.test(connectReleaseId))) throw new WorkbenchError('invalid_workbench_input');
      if (typeof deploymentId !== 'string' || !uuid.test(deploymentId) || (mode !== 'accepting' && mode !== 'draining')
        || typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 || typeof key !== 'string' || !uuid.test(key)) {
        throw new WorkbenchError('invalid_workbench_input');
      }
      const { scope, grants } = this.admissionContext(deploymentId, projectId);
      if (grants.get(deploymentId) !== scope) throw new WorkbenchError('access_denied');
      if (this.changingAdmission.has(deploymentId)) throw new WorkbenchError('admission_busy');
      this.changingAdmission.add(deploymentId);
      try {
        const raw = await this.request(`${scope}/deployments/${deploymentId}/admission`, 200, {
          method: 'PUT', headers: { 'content-type': 'application/json', 'idempotency-key': key },
          body: JSON.stringify({ mode, expected_revision: revision,connect_release_id:connectReleaseId }),
        });
        const admission = parseAdmission(raw, deploymentId);
        if (admission.mode !== mode || admission.revision < revision || (connectReleaseId && admission.revision!==revision+1))
          throw new WorkbenchError('invalid_workbench_response');
        const current = this.admissionContext(deploymentId, projectId);
        if (current.scope !== scope || current.grants !== grants) throw new WorkbenchError('deployment_changed');
        if (!admission.canManage) this.revokeAdmission(deploymentId, grants, projectId);
        return { admission };
      } catch (error) {
        if (error instanceof WorkbenchError && error.message === 'access_denied') this.revokeAdmission(deploymentId, grants, projectId);
        throw error;
      } finally {
        this.changingAdmission.delete(deploymentId);
      }
    });
  }

  private rememberRun(id: string, target: Target, deploymentRevisionId: string, receiptKey?: string): void {
    const previous = this.runs.get(id);
    const location = previous && sessionPath(previous.target) === sessionPath(target)
      && previous.target.id === target.id && previous.deploymentRevisionId === deploymentRevisionId
      ? previous : { target, deploymentRevisionId };
    if (receiptKey) location.receiptKey = receiptKey;
    this.runs.delete(id);
    this.runs.set(id, location);
    if (this.runs.size > maxRuns) {
      const active = new Set([...this.follows.values()].map(follow => follow.runId));
      for (const id of this.terminalReaders.values()) active.add(id);
      const oldest = [...this.runs.keys()].find(runId => !active.has(runId));
      if (oldest) this.runs.delete(oldest);
    }
  }

  private resolveSession(id: unknown, expected?: unknown): Target {
    const root = typeof id === 'string' ? this.targets.get(id) : undefined;
    if (!root) throw new WorkbenchError('deployment_changed');
    if (expected === undefined || root.session_id === expected) return root;
    const branch = typeof expected === 'string' ? this.branches.get(expected)?.target : undefined;
    if (!branch || branch.id !== id || projectPath(branch) !== projectPath(root)) throw new WorkbenchError('deployment_changed');
    return branch;
  }

  runtimeReleases(cursor:unknown) {
    return this.result(async()=>{
      await this.negotiate();
      const raw=await this.request('/v1/workbench/harness-releases?'+directoryQuery(cursor),200);
      if (!validRuntimePage(raw) || raw.releases.length>directoryLimit) throw new WorkbenchError('invalid_workbench_response');
      const nextCursor=directoryCursor(cursor,raw.releases.map(row=>row.id),raw.next_cursor);
      return {releases:raw.releases,schema:raw.configuration_schema_json,nextCursor};
    });
  }

  private consenting=false;
  changeMcpAuthorization(deployment:unknown,session:unknown,installation:unknown,grant:unknown,
    browse:(url:string,service:string,scopes:string[],signal:AbortSignal)=>Promise<void>) {
    return this.result(async()=>{
      if(this.consenting || typeof session!=='string' || typeof installation!=='string' ||
        (grant!==null && typeof grant!=='string')) throw new WorkbenchError('invalid_workbench_input');
      this.consenting=true;
      try {
        const target=this.resolveSession(deployment,session);
        const state=await this.sessionCapabilities(deployment,session);
        if(!state.ok) throw new WorkbenchError(state.error);
        const pin=state.capabilities.mcp?.find(p=>p.installation_id===installation);
        const auth=state.capabilities.mcp_authorizations?.find(a=>a.installation_id===installation);
        if(!pin || !auth || auth.grant_id!==grant ||
          (grant===null && !canAuthorizeMcp(state.capabilities)))
          throw new WorkbenchError('deployment_changed');
        const command=async(fields:object)=>{
          const current=this.resolveSession(deployment,session);
          if(current.deployment_revision_id!==target.deployment_revision_id || sessionPath(current)!==sessionPath(target))
            throw new WorkbenchError('deployment_changed');
          const raw=await this.request(sessionPath(target)+'/mcp-authorizations',200,{
            method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({
              ...fields,installation_id:installation,manifest_sha256:pin.manifest_sha256,deployment_revision_id:target.deployment_revision_id}),
          },undefined,25000);
          if(!validMcpConsentResult(raw)) throw new WorkbenchError('invalid_workbench_response');
          return raw;
        };
        if(grant!==null){
          const reply=await command({action:'revoke',grant_id:grant});
          if(reply.status==='prepared' || reply.status==='authorized' || reply.grant_id!==grant)
            throw new WorkbenchError('invalid_workbench_response');
          return {status:reply.status};
        }
        if(target.canSubmit===false) throw new WorkbenchError('access_denied');
        const verifier=oauth.generateRandomCodeVerifier();
        const challenge=await oauth.calculatePKCECodeChallenge(verifier);
        const plan=await command({action:'prepare',challenge});
        if(plan.status!=='prepared' || plan.scopes.join(' ')!==auth.scopes.join(' '))
          throw new WorkbenchError('invalid_workbench_response');
        const url=new URL(plan.authorization_endpoint);
        if(url.href!==plan.authorization_endpoint || new URL(plan.resource).href!==plan.resource)
          throw new WorkbenchError('invalid_workbench_response');
        url.search=new URLSearchParams({response_type:'code',client_id:plan.client_id,resource:plan.resource,
          scope:plan.scopes.join(' '),code_challenge:challenge,code_challenge_method:'S256'}).toString();
        const signal=AbortSignal.any([this.signal.signal,AbortSignal.timeout(160000)]);
        const callback=await browserAuthorization({issuer:url.origin},{client_id:plan.client_id},url,
          href=>browse(href,pin.name+' · '+new URL(plan.resource).origin,plan.scopes,signal),signal,
          '/oauth/mcp/'+installation).catch(()=>{throw new WorkbenchError('mcp_consent_cancelled');});
        const reply=await command({action:'complete',ticket:plan.ticket,code:callback.parameters.get('code'),
          verifier,port:Number(new URL(callback.redirectUri).port)});
        if(reply.status!=='authorized' || reply.grant_id!==plan.ticket) throw new WorkbenchError('invalid_workbench_response');
        return {status:reply.status};
      } finally {this.consenting=false;}
    });
  }

  sessionCapabilities(deploymentId:unknown,sessionId:unknown) {
    return this.result(async()=>{
      if (typeof sessionId!=='string') throw new WorkbenchError('invalid_workbench_input');
      const target=this.resolveSession(deploymentId,sessionId);
      const raw=await this.request(sessionPath(target)+'/capabilities',200);
      if (!validSessionCapabilities(raw) || raw.deployment_revision_id!==target.deployment_revision_id
        || (raw.release && raw.release.harness!==target.harness)) throw new WorkbenchError('invalid_workbench_response');
      return {capabilities:raw};
    });
  }

  private dismissTaskNotice() {
    this.noticeKeys = [];
    try { this.notifications?.close(); } catch { /* The window can already be closed. */ }
  }

  private discardTasks() {
    // A page requested before revocation must not restore records or show a notice.
    this.taskRead++;
    this.taskCache = undefined;
    this.taskRecords = [];
    this.dismissTaskNotice();
  }

  private async taskResult<T>(id: unknown, operation: () => Promise<T>) {
    const result = await this.result(operation);
    if (!result.ok && ['access_denied','history_not_found','sign_in_required'].includes(result.error)
      && this.taskRecords.some(record => record.item.id === id)) this.discardTasks();
    return result;
  }

  async listTasks(filter: unknown, text: unknown, cursor?: unknown): Promise<WorkspaceResult<TaskPage>> {
    const ticket = ++this.taskRead;
    const result = await this.result(async () => {
      if (!TASK_FILTERS.some(f => f === filter) || typeof filter !== 'string' || typeof text !== 'string'
        || text.length > 128 || /[\p{Cc}\p{Cs}]/u.test(text)
        || (cursor !== undefined && (typeof cursor !== 'string' || !historyCursor.test(cursor)))) {
        throw new WorkbenchError('invalid_workbench_input');
      }
      await this.negotiate();
      const query = new URLSearchParams({filter,limit:String(directoryLimit)});
      if (cursor) query.set('cursor',cursor);
      const path = this.directoryPath(text.trim() ? '/v1/workbench/tasks/search' : '/v1/workbench/tasks?'+query);
      const cached = !text.trim() && this.taskCache?.path === path ? this.taskCache : undefined;
      const response = await this.response(path,200,text.trim() ? {
        method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({filter,text:text.trim(),limit:directoryLimit,cursor}),
      } : cached ? {headers:{'if-none-match':cached.tag}} : {});
      const data = response.status === 304 && cached ? cached.data : await jsonResponse(response);
      if (!Array.isArray(data.items) || data.items.length > directoryLimit || !Array.isArray(data.alerts)
        || data.alerts.length > 20) throw new WorkbenchError('invalid_workbench_response');
      const nextCursor = data.next_cursor ?? null;
      const records = data.items.map(parseTask);
      for (const record of records) this.checkProject(record.target);
      const unreadCount = configurationNumber(data.unread_count,0);
      if ((nextCursor !== null && (typeof nextCursor !== 'string' || !historyCursor.test(nextCursor)
        || nextCursor === cursor || records.length !== directoryLimit))
        || new Set(records.map(r=>r.item.id)).size !== records.length
        || new Set(records.map(r=>r.target.organization_id)).size > 1) throw new WorkbenchError('invalid_workbench_response');
      const alerts = data.alerts.map(parseAlert);
      if (this.project && alerts.some(alert => alert.project !== this.project!.split('/')[1]))
        throw new WorkbenchError('invalid_workbench_response');
      if (ticket !== this.taskRead || this.signal.signal.aborted) throw new WorkbenchError('task_changed');
      const tag = response.headers.get('etag');
      this.taskCache = !text.trim() && tag && /^"[a-f0-9]{64}"$/u.test(tag) ? {path,tag,data} : undefined;
      this.taskRecords = records;
      for (const {item,target} of records) this.rememberRun(item.id,target,target.deployment_revision_id);
      // A successful poll may return an empty page after a grant is removed.
      if (this.noticeKeys.some(key => !alerts.some(a => a.key === key))) this.dismissTaskNotice();
      const fresh = alerts.filter(a => !this.notified.has(a.key));
      for (const alert of fresh) this.notified.add(alert.key);
      while (this.notified.size > 256) this.notified.delete(this.notified.values().next().value!);
      let notificationsAvailable = false;
      try {
        notificationsAvailable = !!this.notifications?.available();
        const first = fresh.find(a => a.waiting) ?? fresh[0];
        if (first && notificationsAvailable) {
          this.notifications!.show(first.body + (fresh.length>1 ? ' · 另有 '+(fresh.length-1)+' 项更新' : ''), first.project, first.run);
          this.noticeKeys = fresh.map(alert => alert.key);
        }
      } catch { notificationsAvailable = false; }
      return {items:records.map(r=>r.item),nextCursor,unreadCount,notificationsAvailable};
    });
    if (!result.ok && ticket === this.taskRead && result.error !== 'business_unavailable') {
      this.discardTasks();
    }
    return result;
  }

  markTaskRead(id: unknown, revision: unknown) {
    return this.taskResult(id, async () => {
      const record = this.taskRecords.find(r => r.item.id === id && r.item.revision === revision);
      if (!record) throw new WorkbenchError('task_changed');
      const receipt = await this.request(projectPath(record.target)+'/runs/'+record.item.id+'/read',200,{
        method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({revision}),
      });
      if (receipt.run_id !== id || receipt.revision !== revision) throw new WorkbenchError('invalid_workbench_response');
      this.taskCache = undefined;
      return {revision:record.item.revision};
    });
  }

  private async sendInteraction(kind: 'approval' | 'question', entry: ReturnType<typeof parseApproval> | ReturnType<typeof parseQuestion>,
    init: RequestInit) {
    if (this.responding.has(entry.path)) throw new WorkbenchError(kind === 'approval' ? 'approval_expired' : 'input_expired');
    this.responding.add(entry.path);
    try {
      const receipt = await this.request(entry.path, 202, init);
      if (receipt.interaction_id !== entry.item.id || receipt.run_id !== entry.item.runId || receipt.decision_status !== 'accepted'
        || !usageTime(receipt.accepted_at)) throw new WorkbenchError('invalid_workbench_response');
      const commandId = identifier(receipt.command_id);
      if (kind === 'question') this.questions.delete(entry.item.id);
      return { commandId };
    } catch (error) {
      if (error instanceof WorkbenchError) {
        const inbox = kind === 'approval' ? this.approvals : this.questions;
        if (error.message === 'access_denied') {
          for (const [id, cached] of inbox) {
            if (cached.item.projectId === entry.item.projectId) inbox.delete(id);
          }
        } else if (error.message === 'sign_in_required') inbox.clear();
        else if (error.message === 'input_expired') this.questions.delete(entry.item.id);
      }
      throw error;
    } finally {
      // A poll started before or during the POST can still contain the old waiting action.
      if (kind === 'approval') this.approvalRead++;
      else this.questionRead++;
      this.responding.delete(entry.path);
    }
  }

  private async readInbox(kind: 'input-requests' | 'approvals', cursor: unknown, read: number) {
    try {
      await this.negotiate();
      return await this.request(this.directoryPath('/v1/workbench/' + kind + '?' + directoryQuery(cursor)), 200);
    } catch (error) {
      if (error instanceof WorkbenchError && ['access_denied', 'sign_in_required'].includes(error.message)) {
        if (kind === 'approvals' && read === this.approvalRead) this.approvals.clear();
        if (kind === 'input-requests' && read === this.questionRead) this.questions.clear();
      }
      throw error;
    }
  }

  listQuestions(cursor: unknown) {
    return this.result(async () => {
      const read = ++this.questionRead;
      const data = await this.readInbox('input-requests', cursor, read);
      if (!Array.isArray(data.items) || data.items.length > directoryLimit) throw new WorkbenchError('invalid_workbench_response');
      const page = new Map<string, ReturnType<typeof parseQuestion>>();
      const items = data.items.map(raw => {
        const entry = parseQuestion(raw);
        if (entry.item.delivery === 'waiting' && this.responding.has(entry.path)) throw new WorkbenchError('input_expired');
        this.checkProject({organization_id:entry.organizationId,project_id:entry.item.projectId});
        page.set(entry.item.id, entry);
        return entry.item;
      });
      const nextCursor = directoryCursor(cursor, items.map(a => a.id), data.next_cursor ?? null);
      if (read !== this.questionRead || this.signal.signal.aborted) throw new WorkbenchError('input_expired');
      this.questions = page;
      return { items, nextCursor };
    });
  }

  answerQuestion(id: unknown, questionId: unknown, answer: unknown, reason: unknown, key: unknown) {
    return this.result(async () => {
      const entry = typeof id === 'string' ? this.questions.get(id) : undefined;
      if (!entry || entry.item.delivery !== 'waiting' || entry.item.questionId !== questionId
        || Date.parse(entry.item.expiresAt) <= Date.now()) throw new WorkbenchError('input_expired');
      const { choices, multiple, takeover } = entry.item;
      const valid = !choices.length ? readableInput(answer, 8192) : multiple
        ? Array.isArray(answer) && answer.length > 0 && answer.length <= choices.length
          && new Set(answer).size === answer.length && answer.every(v => choices.includes(v))
        : typeof answer === 'string' && choices.includes(answer);
      if (!valid || (takeover ? !readableInput(reason, 512) : reason !== '')) throw new WorkbenchError('invalid_input');
      return this.sendInteraction('question', entry, {
        method: 'POST', headers: { 'idempotency-key': identifier(key), 'content-type': 'application/json' },
        body: JSON.stringify({ attempt_id: entry.item.attemptId, binding: entry.binding,
          expected_request_revision: entry.revision, answers: [{ question_id: questionId, value: answer }],
          ...(takeover ? { takeover_reason: reason } : {}) }),
      });
    });
  }

  listApprovals(cursor: unknown) {
    return this.result(async () => {
      const read = ++this.approvalRead;
      const data = await this.readInbox('approvals', cursor, read);
      if (!Array.isArray(data.items) || data.items.length > directoryLimit) throw new WorkbenchError('invalid_workbench_response');
      const page = new Map<string, ReturnType<typeof parseApproval>>();
      const items = data.items.map(raw => {
        const entry = parseApproval(raw);
        if (entry.item.delivery === 'waiting' && this.responding.has(entry.path)) throw new WorkbenchError('approval_expired');
        this.checkProject({organization_id:entry.organizationId,project_id:entry.item.projectId});
        page.set(entry.item.id, entry);
        return entry.item;
      });
      const nextCursor = directoryCursor(cursor, items.map(a => a.id), data.next_cursor ?? null);
      if (read !== this.approvalRead || this.signal.signal.aborted) throw new WorkbenchError('approval_expired');
      this.approvals = page;
      return { items, nextCursor };
    });
  }

  respondApproval(id: unknown, digest: unknown, decision: unknown) {
    return this.result(async () => {
      const entry = typeof id === 'string' ? this.approvals.get(id) : undefined;
      if (!entry || entry.item.delivery !== 'waiting' || entry.item.digest !== digest
        || Date.parse(entry.item.expiresAt) <= Date.now() || (decision !== 'allow' && decision !== 'deny')) {
        throw new WorkbenchError('approval_expired');
      }
      this.approvals.delete(entry.item.id);
      const body = { attempt_id: entry.item.attemptId, binding: entry.binding,
        expected_request_revision: entry.revision, parameters_sha256: digest, decision };
      // Only an explicit click on a freshly listed request can retry. The server
      // scopes replay to the authenticated actor and checks the full response.
      const key = manifestHash([entry.path, entry.item.runId, entry.item.runtimeId, body]);
      return this.sendInteraction('approval', entry, {
        method: 'POST', headers: { 'idempotency-key': key, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    });
  }

  private checkBranchSource(root: Target, ref: BranchRef) {
    const source = this.runs.get(ref.sourceRunId)?.target;
    if (ref.sessionId === ref.sourceSessionId || (ref.targetHarness && ref.targetHarness !== root.harness)
      || (source && (projectPath(source) !== projectPath(root) || source.id !== ref.sourceDeploymentId
        || source.session_id !== ref.sourceSessionId || (ref.sourceHarness && ref.sourceHarness !== source.harness)))) {
      throw new WorkbenchError('invalid_workbench_response');
    }
  }

  listBranches(id: unknown, cursor: unknown) {
    return this.result(async () => {
      const root = this.resolveSession(id);
      const data = await this.request(`${projectPath(root)}/deployments/${root.id}/branches?${directoryQuery(cursor)}`, 200);
      if (!Array.isArray(data.branches) || data.branches.length > directoryLimit) throw new WorkbenchError('invalid_workbench_response');
      const branches = data.branches.map(parseBranchRef);
      for (const ref of branches) this.checkBranchSource(root, ref);
      return { branches, nextCursor: directoryCursor(cursor, branches.map(b => b.sessionId), data.next_cursor) };
    });
  }

  branchInputs(runId: unknown) {
    return this.result(async () => {
      const run = typeof runId === 'string' ? this.runs.get(runId) : undefined;
      if (!run) throw new WorkbenchError('history_not_found');
      const snapshot = await this.request(`${projectPath(run.target)}/runs/${runId}/branch-inputs`, 200);
      return { files: branchFiles(snapshot) };
    });
  }

  createBranch(input: unknown, key: unknown) {
    return this.result(async () => {
      const request = object(input);
      const { deploymentId, rootSessionId, runId, includePrompt, summary, fileIds, reserveFresh } = request;
      if (reserveFresh !== undefined && reserveFresh !== true) throw new WorkbenchError('invalid_workbench_input');
      if (typeof key !== 'string' || !idempotencyKey.test(key) || typeof runId !== 'string' || typeof includePrompt !== 'boolean'
        || typeof summary !== 'string' || summary.length > 8192 || /[\0\p{Cs}]/u.test(summary)
        || !Array.isArray(fileIds) || fileIds.length > maxFiles || new Set(fileIds).size !== fileIds.length
        || fileIds.some(id => typeof id !== 'string' || !uuid.test(id))) throw new WorkbenchError('invalid_workbench_input');
      const root = this.resolveSession(deploymentId);
      const source = this.runs.get(runId);
      if (root.session_id !== rootSessionId || !source || projectPath(source.target) !== projectPath(root)) {
        throw new WorkbenchError('deployment_changed');
      }
      if (reserveFresh ? (source.target.harness === root.harness || !['fresh','reserved'].includes(root.handoffMode ?? ''))
        : (root.handoffMode && root.handoffMode !== 'managed')) throw new WorkbenchError('handoff_changed');
      const data = await this.request(sessionPath(root) + '/branches', 200, {
        method: 'POST', headers: { 'idempotency-key': key, 'content-type': 'application/json' },
        body: JSON.stringify({ source_run_id: runId, include_prompt: includePrompt, summary, file_ids: fileIds, ...(reserveFresh ? { reserve_fresh: true } : {}) }),
      });
      const sessionId = identifier(data.session_id);
      if ((sessionId === root.session_id) !== !!reserveFresh || (data.reserved_fresh ?? false) !== !!reserveFresh
        || sessionId === source.target.session_id) throw new WorkbenchError('invalid_workbench_response');
      return { sessionId };
    });
  }

  readBranch(id: unknown, sessionId: unknown) {
    return this.result(async () => {
      const root = this.resolveSession(id);
      if (typeof sessionId !== 'string' || !uuid.test(sessionId)) throw new WorkbenchError('invalid_workbench_input');
      const data = await this.request(`${projectPath(root)}/sessions/${sessionId}/branch`, 200);
      const ref = parseBranchRef(data.branch);
      const target = parseTarget(data.target);
      this.checkBranchSource(root, ref);
      if (ref.sessionId !== sessionId || target.session_id !== sessionId
        || target.id !== id || projectPath(target) !== projectPath(root) || target.hasPreviousSessions
        || ref.reservedFresh !== (sessionId === root.session_id) || root.harness !== target.harness
        || (ref.preparation?.deployment_revision_id ?? root.deployment_revision_id) !== target.deployment_revision_id || typeof target.canSubmit !== 'boolean'
        || typeof data.summary !== 'string' || data.summary.length > 16384 || typeof data.has_runs !== 'boolean'
        || (data.source_prompt !== null && (typeof data.source_prompt !== 'string' || data.source_prompt.length > 32768))) {
        throw new WorkbenchError('invalid_workbench_response');
      }
      const transfer = data.transfer === null ? undefined : object(data.transfer);
      if (ref.preparation) target.canSubmit = target.canSubmit && ref.preparation.state === 'ready';
      const branch: SessionBranch = {
        ...ref, workspaceId: identifier(data.workspace_id), summary: data.summary, sourcePrompt: data.source_prompt,
        hasRuns: data.has_runs, files: transfer ? branchFiles(transfer) : [],
        target: { id: target.id, sessionId, projectId: target.project_id, name: target.name, harness: target.harness,
          canSubmit: target.canSubmit, canUpload: target.canUpload === true, canStop: target.canStop === true },
      };
      this.signal.signal.throwIfAborted();
      if (projectPath(this.resolveSession(id)) !== projectPath(root)) throw new WorkbenchError('deployment_changed');
      // Refresh may change readiness and permissions, never the origin or selected snapshot.
      const previous = this.branches.get(sessionId);
      const transferId = transfer ? identifier(transfer.id) : undefined;
      if (previous && (previous.target.id !== target.id || previous.ref.sourceRunId !== ref.sourceRunId
        || previous.ref.sourceSessionId !== ref.sourceSessionId || previous.ref.sourceDeploymentId !== ref.sourceDeploymentId
        || previous.transferId !== transferId)) throw new WorkbenchError('invalid_workbench_response');
      this.branches.delete(sessionId);
      this.branches.set(sessionId, { target, ref, ...(ref.reservedFresh && !branch.hasRuns ? { handoffSource: ref.sourceRunId } : {}),
        ...(transferId ? { transferId } : {}) });
      if (this.branches.size > maxRuns) this.branches.delete(this.branches.keys().next().value!);
      return { branch };
    });
  }

  history(deploymentId: unknown, cursor: unknown, expectedSession?: unknown): Promise<WorkspaceResult<HarnessRunHistoryPage>> {
    return this.result(async () => {
      if (typeof deploymentId !== 'string' || !uuid.test(deploymentId)
        || (cursor !== undefined && (typeof cursor !== 'string' || !historyCursor.test(cursor)))) {
        throw new WorkbenchError('invalid_workbench_input');
      }
      const target = this.resolveSession(deploymentId, expectedSession);
      const query = new URLSearchParams({ limit: String(historyPageSize) });
      if (cursor !== undefined) query.set('cursor', cursor);
      if (target.hasPreviousSessions) query.set('include_deployment_history', 'true');
      const body = await this.request(`${sessionPath(target)}/runs?${query}`, 200);
      const nextCursor = body.next_cursor;
      if (!Array.isArray(body.runs) || body.runs.length > historyPageSize
        || (nextCursor !== null && (typeof nextCursor !== 'string' || !historyCursor.test(nextCursor)
          || nextCursor === cursor || body.runs.length !== historyPageSize))) {
        throw new WorkbenchError('invalid_workbench_response');
      }
      const records = body.runs.map(value => {
        const record = object(value);
        const id = identifier(record.id);
        const revision = identifier(record.deployment_revision_id);
        const state = HARNESS_RUN_STATES.find(candidate => candidate === record.state);
        const { accepted_at: acceptedAt, prompt_preview: promptPreview } = record;
        if (!state || typeof acceptedAt !== 'string' || acceptedAt.length > 40 || !Number.isFinite(Date.parse(acceptedAt))
          || typeof promptPreview !== 'string' || promptPreview.length > 400 || [...promptPreview].length > 200) {
          throw new WorkbenchError('invalid_workbench_response');
        }
        const sessionId = target.hasPreviousSessions ? identifier(record.session_id) : target.session_id;
        return { item: { id, state, acceptedAt, promptPreview, sessionId }, revision, sessionId };
      });
      if (new Set(records.map(({ item }) => item.id)).size !== records.length) {
        throw new WorkbenchError('invalid_workbench_response');
      }
      this.signal.signal.throwIfAborted();
      for (const { item, revision, sessionId } of records) {
        this.rememberRun(item.id, { ...target, session_id: sessionId }, revision);
      }
      return { runs: records.map(({ item }) => item), nextCursor };
    });
  }

  chooseFiles(deploymentId: unknown, picker: () => Promise<string[]>) {
    return this.result(async () => {
      if (typeof deploymentId !== 'string' || !uuid.test(deploymentId)) throw new WorkbenchError('invalid_workbench_input');
      const target = this.targets.get(deploymentId);
      if (!target?.canUpload || target.canSubmit === false) throw new WorkbenchError('files_unavailable');
      if (this.picking || [...this.submissions.values()].some(command => command.uploads.length)) throw new WorkbenchError('file_selection_busy');
      const scope = target.id + projectPath(target);
      if (this.selectionScope !== scope) { this.files.clear(); this.selectionScope = scope; }
      const controller = new AbortController();
      const signal = AbortSignal.any([this.signal.signal, controller.signal]);
      this.picking = { target, controller };
      try {
        const paths = await picker();
        signal.throwIfAborted();
        return { files: await this.files.add(paths, scope, signal) };
      } catch (error) {
        // Preserve the reason after the file store rolls back this batch.
        signal.throwIfAborted();
        throw error;
      } finally { this.picking = undefined; }
    });
  }

  removeFile(handle: unknown) {
    return this.result(async () => {
      if (typeof handle !== 'string' || !uuid.test(handle)) throw new WorkbenchError('invalid_workbench_input');
      if (this.picking || [...this.submissions.values()].some(command => command.handles.includes(handle))) throw new WorkbenchError('file_selection_busy');
      this.files.remove(handle);
      return { files: this.files.list() };
    });
  }

  clearFiles() {
    return this.result(async () => {
      if (this.picking || [...this.submissions.values()].some(command => command.uploads.length)) throw new WorkbenchError('file_selection_busy');
      this.files.clear();
      return { files: this.files.list() };
    });
  }

  // Keep frozen paths and server upload tokens inside the main process.
  readUpload(key: unknown): Promise<WorkspaceResult<{ progress: HarnessUploadProgress }>> {
    return this.result(async () => {
      const command = typeof key === 'string' && idempotencyKey.test(key) ? this.submissions.get(key) : undefined;
      if (!command?.uploads.length) throw new WorkbenchError('file_selection_changed');
      const pending = command.uploads.find(upload => !upload.fileId);
      const stage = command.attempted ? 'submit' : !pending ? 'snapshot' : !pending.prepared ? 'prepare'
        : pending.transferred ? 'verify' : 'transfer';
      return { progress: { stage, verified: command.uploads.filter(item => item.fileId).length,
        total: command.uploads.length, canEdit: !command.sending && !command.attempted } };
    });
  }

  editUpload(key: unknown) {
    return this.result(async () => {
      if (typeof key !== 'string' || !idempotencyKey.test(key)) throw new WorkbenchError('invalid_workbench_input');
      const command = this.submissions.get(key);
      // Never free a key once the Run POST might have reached the service.
      if (!command?.uploads.length || command.sending || command.attempted || this.acceptedSubmissions.has(key)) {
        throw new WorkbenchError('file_selection_busy');
      }
      this.submissions.delete(key);
      return { files: this.files.list() };
    });
  }

  private async prepareInputs(command: Submission): Promise<void> {
    const path = projectPath(command.target);
    for (const upload of command.uploads) {
      const { file } = upload;
      if (!upload.prepared) {
        const prepared = await this.request(`${path}/uploads`, 201, {
          method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': upload.key },
          body: JSON.stringify({ purpose: 'input', filename: file.name, media_type: file.mediaType, sha256: file.sha256, size_bytes: file.sizeBytes }),
        });
        const id = identifier(prepared.upload_id);
        if (prepared.upload_path !== `/v1/transfer/uploads/${id}/content`
          || typeof prepared.expires_at !== 'string' || !Number.isFinite(Date.parse(prepared.expires_at))
          || typeof prepared.maximum_size_bytes !== 'number' || !Number.isSafeInteger(prepared.maximum_size_bytes)
          || prepared.maximum_size_bytes < file.sizeBytes) throw new WorkbenchError('invalid_workbench_response');
        upload.prepared = { id, path: prepared.upload_path as string };
      }
      if (!upload.transferred) {
        const source = createReadStream(file.path, { highWaterMark: 64 * 1024 });
        try {
          const init: RequestInit & { duplex: 'half' } = { method: 'PUT',
            headers: { 'content-type': 'application/octet-stream', 'content-length': String(file.sizeBytes) },
            body: Readable.toWeb(source) as ReadableStream<Uint8Array>, duplex: 'half' };
          const response = await this.response(upload.prepared.path, 204, init, undefined, 120_000);
          await response.body?.cancel();
          upload.transferred = true;
        } finally { source.destroy(); }
      }
      if (!upload.fileId) {
        const completed = await this.request(`${path}/uploads/${upload.prepared.id}/complete`, 200, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sha256: file.sha256, size_bytes: file.sizeBytes }),
        }, undefined, 120_000);
        const stored = object(completed.file);
        if (completed.upload_id !== upload.prepared.id || completed.state !== 'ready'
          || stored.sha256 !== file.sha256 || stored.size_bytes !== file.sizeBytes || stored.media_type !== file.mediaType
          || typeof completed.verified_at !== 'string' || !Number.isFinite(Date.parse(completed.verified_at))) {
          throw new WorkbenchError('invalid_workbench_response');
        }
        upload.fileId = identifier(stored.file_object_id);
      }
    }
    const snapshot = await this.request(`${path}/input-snapshots`, 201, {
      method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': command.snapshotKey },
      body: JSON.stringify({ upload_ids: command.uploads.map(upload => upload.prepared!.id) }),
    });
    if (!Array.isArray(snapshot.files) || snapshot.files.length !== command.uploads.length) throw new WorkbenchError('invalid_workbench_response');
    const seen = new Set<string>();
    for (const value of snapshot.files) {
      const stored = object(value);
      const id = identifier(stored.file_object_id);
      const expected = command.uploads.find(upload => upload.fileId === id)?.file;
      if (!expected || seen.has(id) || stored.filename !== expected.name || stored.sha256 !== expected.sha256
        || stored.size_bytes !== expected.sizeBytes || stored.media_type !== expected.mediaType) throw new WorkbenchError('invalid_workbench_response');
      seen.add(id);
    }
    command.snapshotId = identifier(snapshot.id);
  }

  private async trialTrace(plan:ExperimentManifest,report:ExperimentReport,ordinal:number) {
    const row=report.items[ordinal-1]!,status=report.progress.items[ordinal-1]!;
    const runId=status.run_id!,location=this.runs.get(runId);
    const pin=plan.candidates[row.candidate-1]?.pin;
    if(!location||!pin||projectPath(location.target)!==projectPath(plan.dataset)||
      location.target.session_id!==status.session_id||location.target.id!==pin.deployment_id||
      location.deploymentRevisionId!==pin.deployment_revision_id) throw new WorkbenchError('invalid_workbench_input');
    const path=projectPath(plan.dataset)+'/runs/'+runId;
    const snapshot=await this.request(path,200);
    const run=this.snapshotRun(runId,location,snapshot);
    const raw=object(snapshot.run);
    const bad=()=>new WorkbenchError('invalid_workbench_response');
    if(!matchesTrialRun(report,ordinal,run,raw)||run.state!==status.state||raw.configuration_revision_id!==pin.configuration_revision_id||
      (raw.configuration_sha256!==undefined && raw.configuration_sha256!==pin.configuration_sha256)) throw bad();
    const last=configurationNumber(snapshot.last_seq,0);
    const pruned=configurationNumber(snapshot.events_pruned_through??0,0,last);
    if(last-pruned>250000) throw new FileInputError('file_limit_exceeded');
    const events=[],project=traceProjection();
    const seen=new Set<string>();
    for(let after=pruned;after<last;) {
      const limit=Math.min(16,last-after);
      const page=await jsonResponse(await this.response(path+'/events?after='+after+'&limit='+limit,200),8*1024*1024);
      if(page.run_id!==runId||!Array.isArray(page.events)||page.events.length!==limit||
        page.next_after!==after+limit||page.has_more!==(after+limit<last)) throw bad();
      for(const raw of page.events) {
        const event=journalEntry(raw,location.target,runId,++after);
        if(seen.has(event.id)||(event.source && event.source.attemptId!==
          (status.attempt_id??status.retry?.attempt_id??row.first_attempt_id))) throw bad();
        seen.add(event.id);
        events.push(project(event));
      }
    }
    const trace={format:'harniqo.trace.v1',manifest_sha256:plan.sha256,experiment_id:plan.draft.experiment_id,
      trial_id:row.trial_id,ordinal,run_id:runId,first_attempt_id:row.first_attempt_id,attempt_id:status.attempt_id,
      pruned_through:pruned,last_seq:last,state:run.state,events};
    try {reconcileTrace(row,status,trace,report.reliability?.find(s=>s.ordinal===ordinal));} catch {throw bad();}
    return trace;
  }

  private async checkTrialInput(scope:EvaluationProject,task:ExperimentManifest['tasks'][number],
    run:HarnessRun):Promise<TrialExecution['inputCheck']> {
    if(run.historyRemoved) return 'removed';
    if(run.prompt===undefined) throw new WorkbenchError('trial_input_mismatch');
    if(!task.files) {
      if(manifestHash([run.prompt,[]])!==task.input_sha256) throw new WorkbenchError('trial_input_mismatch');
      return 'matched';
    }
    const snapshot=await this.readInputSnapshot(projectPath(scope),run.id).catch(error=>{
      if(error instanceof WorkbenchError&&error.message==='history_not_found') throw new WorkbenchError('trial_input_unavailable');
      throw error;
    });
    // Match the dataset digest in submission order. Storage IDs are unique to
    // each copy and must never be substituted for the frozen content hashes.
    const files=snapshot.files.map(({name:filename,sizeBytes:size_bytes,sha256})=>({filename,size_bytes,sha256}));
    if(snapshot.id!==run.identity?.inputSnapshotId||files.length!==task.files||
       manifestHash([run.prompt,files])!==task.input_sha256) throw new WorkbenchError('trial_input_mismatch');
    return {files};
  }

  private async readGrade(scope:EvaluationProject,plan:ReviewedExperiment,
    trial:ExperimentProgress['items'][number]|undefined,ordinal:number,verificationId:string) {
    const invalid=()=>new WorkbenchError('invalid_workbench_input');
    const bad=()=>new WorkbenchError('invalid_workbench_response');
    const id=plan.manifest.draft.experiment_id;
    const path=projectPath(scope)+'/experiments';
    if(!trial?.verification || trial.ordinal!==ordinal || trial.state!=='succeeded') throw invalid();
    const secondary=trial.judge?.id===verificationId;
    const grade=secondary?trial.judge:trial.verification;
    if(!grade||grade.id!==verificationId||['pending','running'].includes(grade.state)) throw invalid();
    const index=ordinal-1;
    const task=plan.tasks[Math.floor(index/plan.width)]!;
    const pin=secondary?task.judge:task;
    if(!pin) throw invalid();
    const archive=await this.request(path+'/'+id+'/evidence/'+verificationId,200);
    if(this.evaluationScopes.get(scope.project_id)!==scope||this.reviewedExperiments.get(id)!==plan ||
      !validVerificationArchive(archive)||createHash('sha256').update(archive.document).digest('hex')!==archive.sha256) throw bad();
    const e=verificationDocument(archive.document);
    if(!e||(plan.trialIds[index]&&e.trial_id!==plan.trialIds[index])||
      e.experiment_id!==id||e.manifest_sha256!==plan.sha256||e.organization_id!==scope.organization_id||
      e.project_id!==scope.project_id||e.ordinal!==ordinal||e.task!==task.position||
      e.candidate!==Math.floor((index%plan.width)/plan.repetitions)+1||e.repetition!==index%plan.repetitions+1||
      e.agent_attempt_id!==trial.attempt_id||e.run_id!==trial.run_id||!isDeepStrictEqual(e.verification,grade)||
      e.input_sha256!==task.input_sha256||e.verifier!==(secondary?'judge':task.verifier)||
      e.verifier_revision_id!==pin.version_id||e.rule_sha256!==pin.verifier_sha256||e.program_sha256!==pin.version_sha256||
      (e.judge && (e.judge.profile_id!==task.judge?.profile_id||e.judge.model!==task.judge.model||e.judge.criteria!==task.judge.criteria)))
      throw bad();
    plan.trialIds[index]=e.trial_id;
    return {archive,evidence:e};
  }

  // The renderer supplies a reviewed digest, never a list of arbitrary roots.
  // Live leases are deliberately separate from saved plan hashes and exports.
  private async workspaceAvailability(scope:Pick<Target,'organization_id'|'project_id'>,epoch:string,
    pins:WorkspaceAvailabilityRequest['candidates'],experiment?:ExperimentManifest) {
    this.checkProject(scope);
    const candidates=pins.map(({session_id,release_id,deployment_revision_id,configuration_revision_id,configuration_sha256})=>
      ({session_id,release_id,deployment_revision_id,configuration_revision_id,configuration_sha256}));
    if(!candidates.length || new Set(candidates.map(c=>c.session_id)).size!==candidates.length)
      throw new WorkbenchError('invalid_workbench_input');
    const availability=await this.request(projectPath(scope)+'/execution-workspaces/preview',200,{
      method:'POST',headers:{'content-type':'application/json','idempotency-key':randomUUID()},
      body:JSON.stringify({platform_epoch:epoch,candidates,dataset_id:experiment?.dataset.id})});
    this.checkProject(scope);
    if(!validWorkspaceAvailability(availability)||availability.organization_id!==scope.organization_id ||
      availability.project_id!==scope.project_id || availability.platform_epoch!==epoch ||
      availability.items.length!==candidates.length ||
      availability.items.some((item,i)=>item.session_id!==candidates[i]!.session_id ||
        (item.mode==='dedicated' && item.files_ready>item.ready)))
      throw new WorkbenchError('invalid_workbench_response');
    if(availability.grading) {
      const {dataset_id,versions}=availability.grading;
      const expected=new Set(experiment?.tasks.flatMap(t=>[t.version_id,t.judge?.version_id]));
      if(dataset_id!==experiment?.dataset.id || versions.some(v=>!expected.has(v.version_id)) ||
         new Set(versions.map(v=>v.version_id)).size!==versions.length)
        throw new WorkbenchError('invalid_workbench_response');
    }
    return {availability};
  }

  experiment(value:unknown,picker?:(name:string,directory?:boolean)=>Promise<string|undefined>):Promise<WorkspaceResult<ExperimentResult>> {
    return this.result<ExperimentResult>(async()=>{
      const invalid=()=>new WorkbenchError('invalid_workbench_input');
      const bad=()=>new WorkbenchError('invalid_workbench_response');
      const request=object(value);
      const scope=typeof request.projectId==='string'?this.evaluationScopes.get(request.projectId):undefined;
      if(!scope) throw invalid();
      const path=projectPath(scope)+'/experiments';
      if(request.action==='availability') {
        const id=request.id;
        if(typeof id!=='string'||typeof request.sha256!=='string') throw invalid();
        const resolve=()=>{
          const preview=this.experimentPreview;
          const draft=preview && preview!=='changed' ? preview.manifest : undefined;
          return draft?.sha256===request.sha256?draft:this.reviewedExperiments.get(id)?.manifest;
        };
        const plan=resolve();
        if(!plan || plan.sha256!==request.sha256 || plan.draft.experiment_id!==request.id ||
          projectPath(plan.dataset)!==projectPath(scope)) throw invalid();
        const result=await this.workspaceAvailability(scope,plan.platform_epoch,plan.candidates.flatMap(c=>c.pin?[c.pin]:[]),plan);
        if(this.evaluationScopes.get(scope.project_id)!==scope||resolve()!==plan) throw invalid();
        return result;
      }
      const matches=(m:ExperimentManifest,preview=false)=>{
        const {sha256,...body}=m;
        if(manifestHash(body)!==sha256) return false;
        // Older saved plans may predate grading reservations. New priced
        // experiments need a grade price or an explicit admission blocker.
        try {reconcilePlanBudget(m);} catch {return false;}
        const {draft,dataset,candidates,tasks,trials}=m;
        if(preview) {
          if(!m.eligible&&!m.blockers.includes('no_eligible')) return false;
          if(experimentBudgetGaps(m).some(gap=>!m.blockers.includes(gap.blocker))) return false;
          const unpriced=(draft.max_spend!==null&&!m.budget.spend)||
            (m.eligible&&m.budget.spend&&!m.budget.spend.per_verification_hold);
          if(unpriced&&!m.blockers.includes('unpriced_budget')) return false;
          if(candidates.some(c=>c.pin && (c.pin.stage==='incompatible'||(draft.purpose==='baseline'&&c.pin.stage!=='stable'))
            && !c.issues.includes('release'))) return false;
        }
        const width=candidates.length*draft.repetitions;
        if(!dataset.confidential && new Set(tasks.map(t=>t.id)).size!==tasks.length) return false;
        return (!draft.injections||validFaultTargets(draft,trials))&&projectPath(dataset)===projectPath(scope) && draft.dataset_id===dataset.id && tasks.length===dataset.task_count
          && tasks.every((t,i)=>t.position===i+1 && dataset.confidential===(t.id===null))
          && candidates.length===draft.session_ids.length && new Set(candidates.map(c=>c.deployment_id)).size===candidates.length
          && candidates.every((c,i)=>c.session_id===draft.session_ids[i] && (c.pin?
            c.pin.deployment_id===c.deployment_id && c.pin.session_id===c.session_id:c.issues.length>0))
          && trials.length===tasks.length*width
          && trials.every((t,i)=>t.ordinal===i+1 && t.task===Math.floor(i/width)+1
            && t.candidate===Math.floor((i%width)/draft.repetitions)+1 && t.repetition===i%draft.repetitions+1
            && candidates[t.candidate-1]!.issues.every(issue=>t.issues.includes(issue))
            // A repeated trial has the same frozen task and candidate.
            && (t.repetition===1
              ? !preview || trialCapabilityIssues(tasks[t.task-1]!,candidates[t.candidate-1]!,draft.require_approval)
                  .every(issue=>t.issues.includes(issue))
              : isDeepStrictEqual(t.issues,trials[i-1]!.issues)));
      };
      if(request.action==='list') {
        const page=await this.request(path+'?'+directoryQuery(request.cursor??undefined),200);
        if(!validExperimentPage(page)||page.items.some(i=>i.eligible>i.planned)||
          (page.next_cursor!==null&&page.next_cursor!==page.items.at(-1)?.id)) throw bad();
        return {page};
      }
      let reference:ReviewedExperiment|undefined;
      if(request.action==='read'||request.action==='reference') {
        if(typeof request.id!=='string'||!uuid.test(request.id)) throw invalid();
        const experiment=await this.request(path+'/'+request.id,200);
        if(!validExperiment(experiment)||!matches(experiment.manifest)||experiment.manifest.draft.experiment_id!==request.id) throw bad();
        if(this.evaluationScopes.get(scope.project_id)!==scope) throw invalid();
        if(request.action==='read') {
          // A directory read can be retried after an outage. Check the selected
          // snapshot before replacing any previously reviewed plan.
          if(request.sha256!==undefined && request.sha256!==experiment.manifest.sha256)
            throw new WorkbenchError('experiment_changed');
          this.rememberExperiment(experiment.manifest);
          return {experiment};
        }
        const current=typeof request.currentId==='string'?this.reviewedExperiments.get(request.currentId):undefined;
        if(!current||current.project!==projectPath(scope)||request.currentId===request.id||
          experiment.manifest.sha256!==request.sha256||
          (current.manifest.draft.purpose==='reliability')!==(experiment.manifest.draft.purpose==='reliability')) throw invalid();
        reference=this.reviewedExperiment(experiment.manifest);
      }
      const costsOnly=request.action==='candidateCosts';
      if(reference||costsOnly||request.action==='exportExperiment'||request.action==='exportTrace'||request.action==='trialRun'||request.action==='report'||request.action==='progress'||request.action==='control'||request.action==='usage'||request.action==='reviews'||
        request.action==='review'||request.action==='evidence'||request.action==='exportEvidence') {
        if(typeof request.id!=='string'||!uuid.test(request.id)) throw invalid();
        const plan=reference??this.reviewedExperiments.get(request.id);
        if(!plan||plan.project!==projectPath(scope)) throw invalid();
        if(costsOnly||request.action==='exportExperiment'||request.action==='exportTrace') {
          const snapshot=this.exportableReports.get(request.id);
          const id=request.id;
          if(!snapshot||snapshot.progress.experiment_id!==id||snapshot.usage.as_of!==request.asOf||
            snapshot.progress.sha256!==plan.sha256||request.sha256!==plan.sha256) throw invalid();
          const audit=costsOnly||(request.action==='exportExperiment'&&request.ledger===true);
          if(audit&&!['finished','cancelled'].includes(snapshot.progress.state)) throw invalid();
          const together=request.action==='exportExperiment'&&request.withEvidence===true;
          if(together&&(!audit||!snapshot.progress.items.some(t=>t.verification))) throw invalid();
          const ordinal=request.action==='exportTrace'?configurationNumber(request.ordinal,1,snapshot.items.length):undefined;
          const trial=ordinal?snapshot.progress.items[ordinal-1]:undefined;
          if(ordinal && (!trial?.run_id||request.runId!==trial.run_id||!['succeeded','failed','cancelled'].includes(trial.state))) throw invalid();
          if(this.downloading) throw new WorkbenchError('file_selection_busy');
          this.downloading=true;
          try {
            let destination:string|undefined;
            if(!costsOnly) {
              if(!picker) throw invalid();
              destination=await picker(ordinal?'harniqo-trace-'+id+'-'+ordinal+'.json':(audit?'harniqo-audit-':'harniqo-experiment-')+id+'.json',together);
              if(!destination) return {exported:false};
              if(!together&&!/\.json$/i.test(destination)) throw new FileInputError('invalid_file_name');
            }
            const current=()=>this.exportableReports.get(id)===snapshot&&this.reviewedExperiments.get(id)===plan&&
              this.evaluationScopes.get(scope.project_id)===scope;
            if(!current()) throw invalid();
            const ledger:ExperimentReport['usage'][]=[];
            const totals=({as_of,items,grading:{items:charges,...grading},...rest}:ExperimentReport['usage'])=>({...rest,grading});
            const matchesFirstPage=(page:ExperimentReport['usage'])=>isDeepStrictEqual(page.items,snapshot.usage.items)&&
              isDeepStrictEqual(page.grading.items,snapshot.usage.grading.items);
            if(audit) {
              for(let after=0;after<snapshot.items.length;after+=30) {
                const result=await this.experiment({action:'usage',id,projectId:scope.project_id,after});
                if(!result.ok) throw new WorkbenchError(result.error);
                if(!('usage' in result)||!current()) throw bad();
                const page=result.usage;
                if(page.report_removed) {
                  this.exportableReports.delete(id);
                  throw new WorkbenchError('history_not_found');
                }
                if(!isDeepStrictEqual(totals(page),totals(snapshot.usage))||(!after&&!matchesFirstPage(page)))
                  throw new WorkbenchError('cursor_expired');
                ledger.push(page);
              }
            }
            const file=ordinal?await this.trialTrace(plan.manifest,snapshot,ordinal):exchangeDocument(plan.manifest,snapshot,audit?ledger:undefined);
            if(!(ordinal?validTrialTrace(file):validExperimentExchange(file))) throw bad();
            let costs;
            if(audit) {
              try {costs=reconcileLedger(file);}
              catch {throw invalid();}
            }
            const reauthorize=async()=>{
              // Reauthorize after the dialog, pagination and any archive reads.
              // Never mix newer billing data into the visible snapshot.
              const after=ordinal?ordinal-1:0;
              const auth=await this.request(path+'/'+id+'/usage?after='+after,200);
              if(validExperimentUsage(auth)&&auth.report_removed) {
                this.exportableReports.delete(id);
                throw new WorkbenchError('history_not_found');
              }
              if(!current()||!validExperimentUsage(auth)||auth.experiment_id!==id||auth.sha256!==plan.sha256||
                auth.planned!==snapshot.items.length||auth.items[0]?.ordinal!==after+1||
                (trial && auth.items[0].run_id!==trial.run_id)) throw bad();
              if(audit&&(!isDeepStrictEqual(totals(auth),totals(snapshot.usage))||!matchesFirstPage(auth)))
                throw new WorkbenchError('cursor_expired');
            };
            if(together&&destination) {
              const report=Buffer.from(JSON.stringify(file)+'\n');
              if(report.length>maxFileBytes) throw new FileInputError('file_limit_exceeded');
              const archives=new Map<string,{document:string;sha256:string}>();
              let size=0;
              for(const item of snapshot.progress.items) {
                for(const grade of [item.verification,item.judge]) {
                  if(!grade) continue;
                  if(!current()) throw new WorkbenchError('cursor_expired');
                  const {archive}=await this.readGrade(scope,plan,item,item.ordinal,grade.id);
                  if(archives.has(grade.id)) throw bad();
                  size+=Buffer.byteLength(archive.document);
                  if(size>maxFileBytes) throw new FileInputError('file_limit_exceeded');
                  archives.set(grade.id,archive);
                }
              }
              if(!current()) throw new WorkbenchError('cursor_expired');
              const folder=await saveAuditFolder(destination,id,report,archives,this.signal.signal,reauthorize);
              return {exported:true,folder,archives:archives.size};
            }
            await reauthorize();
            if(costsOnly&&costs) return {costs};
            if(!destination) throw invalid();
            const bytes=Buffer.from(JSON.stringify(file)+'\n');
            if(bytes.length>maxFileBytes) throw new FileInputError('file_limit_exceeded');
            await saveVerifiedDownload(destination,{sha256:createHash('sha256').update(bytes).digest('hex'),sizeBytes:bytes.length},
              async()=>new Response(bytes),this.signal.signal);
            return {exported:true};
          } finally {this.downloading=false;}
        }
        if(request.action==='trialRun') {
          const {runId,ordinal,id}=request;
          if(typeof ordinal!=='number'||!Number.isInteger(ordinal)||typeof runId!=='string'||!uuid.test(runId)) throw invalid();
          const sampled=this.exportableReports.get(id);
          if(!sampled||sampled.usage.as_of!==request.reportAsOf||sampled.progress.sha256!==plan.sha256)
            throw new WorkbenchError('cursor_expired');
          const trial=sampled.progress.items[ordinal-1];
          const pin=plan.candidates[Math.floor(((ordinal-1)%plan.width)/plan.repetitions)]?.pin;
          if(!pin || !isHarness(pin.harness) || !trial?.session_id || trial.run_id!==runId) throw invalid();
          const task=plan.tasks[Math.floor((ordinal-1)/plan.width)]!;
          // Shared reports grant accounting access even when the confidential
          // dataset's attachments are available only to maintainers.
          const restricted=task.files>0&&task.id===null&&!scope.can_publish;
          const url=projectPath(scope)+'/runs/'+runId;
          const snapshot=await this.request(restricted?url:url+'?include_prompt=true',200);
          const raw=object(snapshot.run);
          // Legacy dedicated targets expose their revision but can omit the managed configuration hash.
          if(raw.configuration_revision_id!==pin.configuration_revision_id ||
            (raw.configuration_sha256!==undefined && raw.configuration_sha256!==pin.configuration_sha256))
            throw bad();
          const target:Target={organization_id:scope.organization_id,project_id:scope.project_id,
            session_id:trial.session_id,id:pin.deployment_id,name:pin.name,harness:pin.harness,
            configuration_revision_id:pin.configuration_revision_id,deployment_revision_id:pin.deployment_revision_id,
            input_snapshot_id:identifier(raw.input_snapshot_id),budget_policy_id:plan.policy,canSubmit:false,canStop:false};
          const location={target,deploymentRevisionId:pin.deployment_revision_id};
          const run=this.snapshotRun(runId,location,snapshot);
          if(!matchesTrialRun(sampled,ordinal,run,raw)) throw new WorkbenchError('cursor_expired');
          const current=()=>{
            if(this.evaluationScopes.get(scope.project_id)!==scope) throw bad();
            if(this.exportableReports.get(id)!==sampled||this.reviewedExperiments.get(id)!==plan)
              throw new WorkbenchError('cursor_expired');
          };
          const inputCheck:TrialExecution['inputCheck']=restricted&&!run.historyRemoved?'restricted':await this.checkTrialInput(scope,task,run);
          current();
          const checkedGrades:TrialExecution['checkedGrades']=[];
          if(run.state==='succeeded'&&!run.historyRemoved&&!restricted) {
            const last=configurationNumber(snapshot.last_seq,1);
            const reply=await this.readReply(url,runId,last,run.revision!,location);
            // Bind the reconstructed event stream to the exact bytes graded for
            // this attempt. Only read archives for the requested report row.
            const digest=createHash('sha256').update(reply.text).digest('hex');
            for(const role of ['verification','judge'] as const) {
              const grade=trial[role];
              if(!grade||grade.state==='pending'||grade.state==='running') continue;
              if(role==='verification'&&!sampled.items[ordinal-1]!.archived) continue;
              const {evidence}=await this.readGrade(scope,plan,trial,ordinal,grade.id);
              if(evidence.output_sha256!==digest) throw new WorkbenchError(role+'_reply_mismatch');
              checkedGrades.push(role);
            }
            run.revision=reply.revision;
            run.reply=reply.text;
            current();
          }
          this.rememberRun(runId,target,pin.deployment_revision_id);
          const visible=inputCheck==='restricted'?{id:run.id,deploymentId:run.deploymentId,state:run.state,revision:run.revision!}:run;
          return {run:visible,inputCheck,checkedGrades};
        }
        if(request.action==='evidence'||request.action==='exportEvidence') {
          const {ordinal,verificationId}=request;
          if(typeof ordinal!=='number'||!Number.isInteger(ordinal)||typeof verificationId!=='string'||!uuid.test(verificationId)) throw invalid();
          const read=()=>this.readGrade(scope,plan,plan.progress?.items[ordinal-1],ordinal,verificationId);
          if(request.action==='evidence') {
            const {archive,evidence}=await read();
            return {evidence,sha256:archive.sha256};
          }
          if(!picker||typeof request.sha256!=='string'||!/^[0-9a-f]{64}$/.test(request.sha256)) throw invalid();
          if(this.downloading) throw new WorkbenchError('file_selection_busy');
          this.downloading=true;
          try {
            const destination=await picker('harniqo-verification-'+verificationId+'.json');
            if(!destination) return {exported:false};
            if(!/\.json$/i.test(destination)) throw new FileInputError('invalid_file_name');
            // Reauthorize and verify the exact previewed bytes after the native dialog returns.
            const {archive}=await read();
            if(archive.sha256!==request.sha256) throw bad();
            const bytes=Buffer.from(archive.document);
            await saveVerifiedDownload(destination,{sha256:archive.sha256,sizeBytes:bytes.length},
              async()=>new Response(bytes),this.signal.signal);
            return {exported:true};
          } finally {this.downloading=false;}
        }
        if(request.action==='reviews'||request.action==='review') {
          if(!scope.can_publish||!plan.progress?.can_review) throw new WorkbenchError('access_denied');
          const url=path+'/'+request.id+'/reviews';
          if(request.action==='review') {
            const {body,key}=request;
            const opened=plan.opened;
            if(!opened||typeof key!=='string'||!idempotencyKey.test(key)||!validTrialReviewDraft(body)
              ||body.ordinal!==opened.ordinal||body.evidence_sha256!==opened.digest||body.reason.trim()!==body.reason) throw invalid();
            // Only replay the exact previous request if IPC lost an accepted receipt.
            // The server still authorizes the replay and checks the idempotency key.
            const fingerprint=manifestHash([key,body]);
            if(body.revision!==opened.revision && fingerprint!==opened.lastRequest) throw invalid();
            const review=await this.request(url,200,{method:'POST',headers:{'content-type':'application/json','idempotency-key':key},
              body:JSON.stringify(body)});
            if(this.evaluationScopes.get(scope.project_id)!==scope||!validTrialReview(review)||review.ordinal!==body.ordinal
              ||review.revision!==body.revision+1||review.reason!==body.reason||review.decision!==body.decision
              ||review.evidence_sha256!==body.evidence_sha256) throw bad();
            if(this.reviewedExperiments.get(request.id)!==plan||plan.opened!==opened||!plan.progress?.can_review)
              throw new WorkbenchError('experiment_changed');
            plan.opened={ordinal:opened.ordinal,digest:opened.digest,revision:review.revision,lastRequest:fingerprint};
            return {review};
          }
          const {ordinal,before}=request;
          if(typeof ordinal!=='number'||!Number.isInteger(ordinal)||
            (before!==null && (typeof before!=='number'||!Number.isInteger(before)||before<1))) throw invalid();
          const trial=plan.progress.items[ordinal-1];
          if(!trial?.verification||[trial.verification,trial.judge].some(v=>v?.state==='pending'||v?.state==='running')) throw invalid();
          const opened=plan.opened;
          const reviews=await this.request(url+'?ordinal='+ordinal+(before===null?'':'&before='+before),200);
          if(!validTrialReviewPage(reviews)||this.evaluationScopes.get(scope.project_id)!==scope) throw bad();
          if(this.reviewedExperiments.get(request.id)!==plan||plan.opened!==opened||!plan.progress?.can_review)
            throw new WorkbenchError('experiment_changed');
          const {evidence:e,evidence_sha256:digest,records,revision,next_before}=reviews;
          if(opened?.ordinal===ordinal&&revision<opened.revision) throw new WorkbenchError('experiment_changed');
          const latest=before===null?revision:before-1;
          const hash=manifestHash(e);
          if((plan.trialIds[ordinal-1]&&e.trial_id!==plan.trialIds[ordinal-1])||e.experiment_id!==request.id||
            e.sha256!==plan.sha256||e.ordinal!==ordinal||e.agent_attempt_id!==trial.attempt_id
            ||e.run_id!==trial.run_id||!isDeepStrictEqual(e.verification,trial.verification)||!isDeepStrictEqual(e.judge,trial.judge)
            ||createHash('sha256').update(e.output).digest('hex')!==e.output_sha256||hash!==digest||latest>revision
            ||records.length!==Math.min(latest,10)||next_before!==(latest>10?latest-9:null)
            ||records.some((r,i)=>r.revision!==latest-i||r.ordinal!==ordinal||r.evidence_sha256!==digest)) throw bad();
          plan.trialIds[ordinal-1]=e.trial_id;
          if(before===null) plan.opened={ordinal,digest,revision};
          return {reviews};
        }
        let report:ExperimentReport|undefined;
        if(reference||request.action==='report') {
          const data=await jsonResponse(await this.response(path+'/'+request.id+'/report',200,undefined,undefined,25000),8*1024*1024);
          if(!validExperimentReport(data)) throw bad();
          report=data;
        }
        if(request.action==='usage'||report) {
          const after=report?0:request.after;
          if(typeof after!=='number'||!Number.isInteger(after)||after<0||after>=plan.eligible.length) throw invalid();
          const page=report?.usage??await this.request(path+'/'+request.id+'/usage?after='+after,200);
          if(!validExperimentUsage(page)||page.experiment_id!==request.id||page.sha256!==plan.sha256
            ||page.planned!==plan.eligible.length||page.currency!==plan.currency||page.items.length!==Math.min(30,page.planned-after)
            ||page.admitted>plan.eligible.filter(Boolean).length||this.evaluationScopes.get(scope.project_id)!==scope) throw bad();
          try {reconcileUsagePage(plan.manifest,page);} catch {throw bad();}
          const {billing:b,usage:u}=page;
          if(b.reserved+b.awaiting_bill+b.released+b.settled+b.unpriced!==page.admitted||b.corrected>b.settled
            ||(b.amount!==null)!==(b.settled>0)||(b.held!==null)!==(b.reserved+b.awaiting_bill>0)
            ||(b.pending_hold!==null)!==(b.awaiting_bill>0)||(!page.currency && b.unpriced!==page.admitted)
            ||u.retries>page.admitted||(!plan.retry&&u.retries>0)||u.attempts>page.admitted+u.retries||u.retries*2>u.attempts
            ||Math.max(u.inputs_known,u.outputs_known,u.tokens_known,u.duration_known)>u.attempts) throw bad();
          const ids=new Set<string>();
          for(const [i,t] of page.items.entries()) {
            if(t.ordinal!==after+i+1 || (t.run_id===null)!==(t.billing==='no_run') || (t.run_id&&!plan.eligible[after+i])
              ||(!t.run_id&&t.attempts.length)) throw bad();
            if(!validAttemptUsage(t.attempts)) throw bad();
            for(const a of t.attempts) {
              if((!plan.retry&&a.retry)||ids.has(a.attempt_id)) throw bad();
              ids.add(a.attempt_id);
            }
          }
          const g=page.grading;
          if(g.corrected>g.settled || g.reserved+g.awaiting_bill+g.released+g.unpriced+g.settled>page.admitted*2
            || (g.held!==null)!==(g.reserved+g.awaiting_bill>0) || (g.amount!==null)!==(g.settled>0)
            || (!page.currency && g.reserved+g.awaiting_bill+g.released+g.settled>0)
            || (g.settled>0 && (g.model===null || g.environment===null))
            || !matchesSum(b.amount,b.model,b.environment) || !matchesSum(g.amount,g.model,g.environment) || !matchesSum(g.combined_amount,b.amount,g.amount)
            || !matchesSum(g.combined_held,b.held,g.held)) throw bad();
          const grades=new Set<string>();
          for(const charge of g.items) {
            const trial=page.items[charge.ordinal-after-1];
            const task=plan.tasks[Math.floor((charge.ordinal-1)/plan.width)];
            const key=charge.ordinal+'-'+charge.judge;
            if(!trial?.run_id || (charge.billing!=='unpriced' && !page.currency) || grades.has(key) || (charge.judge?!task?.judge:task?.verifier==='judge')
              || (charge.verification_id && ids.has(charge.verification_id))
              || (charge.input_tokens===null)!==(charge.output_tokens===null)) throw bad();
            grades.add(key);
            if(charge.verification_id) ids.add(charge.verification_id);
          }
          if(!report) {
            // The usage panel can read newer bills independently. A report
            // drill-down must still describe the selected execution and grades.
            if(request.reportAsOf!==undefined) {
              const snapshot=this.exportableReports.get(request.id);
              if(page.report_removed) {
                this.exportableReports.delete(request.id);
                throw new WorkbenchError('history_not_found');
              }
              if(!snapshot || snapshot.usage.as_of!==request.reportAsOf || snapshot.progress.sha256!==plan.sha256 ||
                this.reviewedExperiments.get(request.id)!==plan) throw new WorkbenchError('cursor_expired');
              try {
                reconcileTrial(plan.manifest,snapshot.items[after]!,snapshot.progress.items[after]!,page.items[0]!,
                  page.grading.items.filter(f=>f.ordinal===after+1));
              } catch {throw new WorkbenchError('cursor_expired');}
            }
            return {usage:page};
          }
        }
        const url=path+'/'+request.id+'/execution';
        // Up to 4096 Trials with retry identities and per-check evidence.
        const readProgress=async(init?:RequestInit)=>jsonResponse(await this.response(url,200,init),4*1024*1024);
        let progress:unknown;
        if(request.action==='control') {
          if(!scope.can_submit) throw new WorkbenchError('access_denied');
          const command=request.command;
          if(!validExperimentCommand(command)||command.sha256!==plan.sha256) throw invalid();
          const key=['experiment',request.id,command.revision,command.action].join(':');
          progress=await readProgress({method:'POST',headers:{'content-type':'application/json','idempotency-key':key},
            body:JSON.stringify(command)});
        } else progress=report?.progress??await readProgress();
        if(!validExperimentProgress(progress)||progress.experiment_id!==request.id||progress.sha256!==plan.sha256
          ||progress.items.length!==plan.eligible.length||progress.items.some((t,i)=>t.ordinal!==i+1 ||
            !matchesLiveGrading(plan.tasks[Math.floor(i/plan.width)]!,t,report?.items[i]) ||
            (t.judge && (!t.verification || t.judge.id===t.verification.id || t.judge.id===t.attempt_id)) ||
            (t.verification && (t.state!=='succeeded'||!t.run_id||!t.attempt_id||t.verification.id===t.attempt_id)) ||
            (t.state==='incompatible')===plan.eligible[i] || (t.run_id && !t.session_id) || (t.attempt_id && !t.run_id)
            || (t.retry && !plan.retry)
            || (t.state==='incompatible' && (t.run_id||t.session_id)))) throw bad();
        if(!report) {
          try {reconcileProgress(progress.items);} catch {throw bad();}
        } else {
          const {items,summary,usage}=report;
          try {
            reconcileExecution(items,progress.items,usage);
            for(const [index,bill] of usage.items.entries()) {
              reconcileTrial(plan.manifest,items[index]!,progress.items[index]!,bill,
                usage.grading.items.filter(f=>f.ordinal===bill.ordinal));
            }
          } catch {throw bad();}
          for(const [i,r] of items.entries()) {
            const status=progress.items[i]!,task=plan.tasks[Math.floor(i/plan.width)]!;
            if(r.ordinal!==i+1||r.task!==task.position||r.candidate!==Math.floor((i%plan.width)/plan.repetitions)+1||
              r.repetition!==i%plan.repetitions+1 || r.final!==trialOutcome(status,r) ||
              r.first!==(status.retry?'infrastructure_error':r.final)) throw bad();
          }
          if(!isDeepStrictEqual(summary,experimentSummary(items,progress))) throw bad();
          const {draft}=plan.manifest;
          if(draft.purpose==='reliability') {
            const transitions:Record<number,number>={};
            for(const s of report.reliability??[]) {
              const seq=s.started_seq??s.reconciliation_seq;
              if(seq===null) continue;
              if(!progress.items[s.ordinal-1]?.run_id||items[s.ordinal-1]?.execution_ms===null) throw bad();
              transitions[s.ordinal]=seq;
            }
            if(!isDeepStrictEqual(observeFaults(draft.injections,items,progress,transitions),report.reliability??[])) throw bad();
          } else if(report.reliability) throw bad();
          if(reference) return {reference:{manifest:reference.manifest,report}};
          if(this.reviewedExperiments.get(request.id)!==plan) throw bad();
          // Trial identities stay fixed across report refreshes and cache eviction.
          if(plan.trialIds.some((trialId,i)=>items[i]?.trial_id!==trialId)) throw bad();
          plan.trialIds=items.map(row=>row.trial_id);
          // The editor and project history can each have a report open.
          this.exportableReports.delete(request.id);
          this.exportableReports.set(request.id,report);
          if(this.exportableReports.size>2) this.exportableReports.delete(this.exportableReports.keys().next().value!);
        }
        plan.progress=progress;
        if(!progress.can_review||!scope.can_publish) delete plan.opened;
        return report?{report}:{progress};
      }
      if(!scope.can_submit) throw new WorkbenchError('access_denied');
      const post=(suffix:string,body:unknown,key:string)=>this.request(path+suffix,200,{method:'POST',
        headers:{'content-type':'application/json','idempotency-key':key},body:JSON.stringify(body)});
      if(request.action==='rerunPreview') {
        this.experimentPreview=undefined;
        const source=typeof request.id==='string'?this.reviewedExperiments.get(request.id):undefined;
        if(!source||source.project!==projectPath(scope)||source.sha256!==request.sha256) throw invalid();
        const from=source.manifest;
        const draft:ExperimentDraft={...from.draft,experiment_id:randomUUID(),
          rerun_of:{experiment_id:from.draft.experiment_id,sha256:from.sha256}};
        const review=this.experimentPreview={key:randomUUID()};
        const manifest=await post('/preview',draft,randomUUID());
        if(this.experimentPreview!==review) throw new WorkbenchError('experiment_changed');
        if(!validExperimentManifest(manifest)||!matches(manifest,true)||!isDeepStrictEqual(manifest.draft,draft)) throw bad();
        if(this.evaluationScopes.get(scope.project_id)!==scope||this.reviewedExperiments.get(from.draft.experiment_id)!==source) throw invalid();
        if(!manifest.blockers.length) {
          const pins=(m:ExperimentManifest)=>[m.platform_epoch,m.dataset,m.initial_memory,m.tasks,m.candidates,m.trials,
            m.budget.budget_policy_id,m.budget.spend?.revision_id,m.budget.spend?.currency,
            m.budget.spend?.per_run_hold,m.budget.spend?.per_verification_hold];
          if(!isDeepStrictEqual(pins(from),pins(manifest))) throw bad();
          this.experimentPreview.manifest=manifest;
        }
        return {manifest};
      }
      if(request.action==='preview') {
        this.experimentPreview=undefined;
        const draft:unknown={...object(request.draft),experiment_id:randomUUID()};
        if(!validExperimentDraft(draft)||draft.rerun_of||(draft.purpose==='reliability'&&!draft.injections)) throw invalid();
        const targets=draft.session_ids.map(id=>{
          const t=[...this.targets.values()].find(t=>t.session_id===id);
          if(!t || t.canSubmit===false || t.handoffMode==='reserved' || projectPath(t)!==projectPath(scope)) throw invalid();
          return t;
        });
        const review=this.experimentPreview={key:randomUUID(),targets};
        const manifest=await post('/preview',draft,randomUUID());
        if(this.experimentPreview!==review) throw new WorkbenchError('experiment_changed');
        if(!validExperimentManifest(manifest)||!matches(manifest,true)||!isDeepStrictEqual(manifest.draft,draft)
          ||manifest.candidates.some((c,i)=>c.deployment_id!==targets[i]!.id||
            (c.pin && (c.pin.harness!==targets[i]!.harness || c.pin.deployment_revision_id!==targets[i]!.deployment_revision_id
              || c.pin.configuration_revision_id!==targets[i]!.configuration_revision_id)))) throw bad();
        if(this.evaluationScopes.get(scope.project_id)!==scope) throw invalid();
        this.experimentPreview.manifest=manifest;
        return {manifest};
      }
      const current=this.experimentPreview;
      if(request.action!=='confirm') throw invalid();
      if(current==='changed') throw new WorkbenchError('experiment_changed');
      if(!current?.manifest||current.manifest.blockers.length||current.manifest.sha256!==request.sha256
        || projectPath(current.manifest.dataset)!==projectPath(scope)) throw invalid();
      const experiment=await post('',{draft:current.manifest.draft,sha256:current.manifest.sha256},current.key);
      if(!validExperiment(experiment)||!isDeepStrictEqual(experiment.manifest,current.manifest)||
        this.evaluationScopes.get(scope.project_id)!==scope) throw bad();
      this.rememberExperiment(experiment.manifest);
      if(this.experimentPreview===current) this.experimentPreview=undefined;
      return {experiment};
    });
  }

  dataset(value:unknown):Promise<WorkspaceResult<DatasetResult>> {
    return this.result<DatasetResult>(async()=>{
      const invalid=()=>new WorkbenchError('invalid_workbench_input');
      const bad=()=>new WorkbenchError('invalid_workbench_response');
      const request=object(value);
      if(request.action==='projects') {
        this.datasetDraft=undefined;
        this.experimentPreview=undefined;
        this.reviewedExperiments.clear();
        this.exportableReports.clear();
        this.evaluationScopes.clear();
        const query=directoryQuery(request.cursor??undefined);
        await this.negotiate();
        const directory=await this.request(this.directoryPath('/v1/workbench/evaluation-projects?'+query),200);
        if(!validEvaluationProjects(directory)) throw bad();
        directoryCursor(request.cursor,directory.items.map(p=>p.project_id),directory.next_cursor);
        for (const item of directory.items) this.checkProject(item);
        this.evaluationScopes=new Map(directory.items.map(p=>[p.project_id,p]));
        return {directory};
      }
      const scope=typeof request.projectId==='string'?this.evaluationScopes.get(request.projectId):undefined;
      if(!scope) throw invalid();
      const path=projectPath(scope)+'/datasets';
      const scoped=(v:{project_id:string;organization_id:string})=>projectPath(v)===projectPath(scope);
      if(request.action==='list') {
        const page=await this.request(path+'?'+directoryQuery(request.cursor??undefined),200);
        if(!validDatasetPage(page)||!page.items.every(scoped)||
          (page.next_cursor!==null && page.next_cursor!==page.items.at(-1)?.id)) throw bad();
        return {page};
      }
      if(request.action==='read') {
        if(typeof request.id!=='string'||!uuid.test(request.id)) throw invalid();
        const detail=await this.request(path+'/'+request.id,200);
        if(this.evaluationScopes.get(scope.project_id)!==scope || !validDatasetDetail(detail)
          || !scoped(detail.version)||detail.version.id!==request.id) throw bad();
        const {tasks,version}=detail;
        if(!scope.can_publish && version.confidential) {
          if(tasks!==null) throw bad();
        } else if(!tasks || tasks.length!==version.task_count || new Set(tasks.map(t=>t.id)).size!==tasks.length
          || tasks.some(t=>t.input_sha256!==manifestHash([t.prompt,t.files])
            || (t.judge ? !scope.can_publish || t.judge_sha256!==manifestHash([t.success_condition,t.judge])
              : scope.can_publish && !!t.judge_sha256))) throw bad();
        return {detail};
      }
      if(!scope.can_publish) throw new WorkbenchError('access_denied');
      const post=(suffix:string,body:unknown,key:string)=>this.request(path+suffix,200,{method:'POST',
        headers:{'content-type':'application/json','idempotency-key':key},body:JSON.stringify(body)});
      if(request.action==='preview') {
        this.datasetDraft=undefined;
        if(typeof request.json!=='string'||Buffer.byteLength(request.json)>1048576) throw invalid();
        let dataset:unknown;
        try {dataset=JSON.parse(request.json);} catch {throw invalid();}
        if(!validDatasetImport(dataset) || new Set(dataset.tasks.map(t=>t.id)).size!==dataset.tasks.length) throw invalid();
        for(const task of dataset.tasks) for(const file of task.files) {
          const bytes=Buffer.from(file.base64,'base64');
          if(bytes.length!==file.size_bytes || bytes.toString('base64')!==file.base64
            || createHash('sha256').update(bytes).digest('hex')!==file.sha256) throw invalid();
        }
        const preview=await post('/preview',dataset,randomUUID());
        if(!validDatasetPreview(preview)||!scoped(preview)||preview.name!==dataset.name||preview.sha256!==manifestHash(dataset)
          || preview.license!==dataset.license || preview.confidential!==dataset.confidential
          || preview.task_count!==dataset.tasks.length || preview.tasks.length!==dataset.tasks.length) throw bad();
        for(const [i,task] of dataset.tasks.entries()) {
          const {verifier,judge,files,...rest}=task;
          const inputs=files.map(({base64:_,...file})=>file);
          const policy=verifier.kind==='judge' && 'rubric' in verifier ? verifier : judge;
          if(!isDeepStrictEqual(preview.tasks[i],{...rest,verifier:verifier.kind,files:inputs,
            input_sha256:manifestHash([task.prompt,inputs]),
            verifier_sha256:manifestHash([task.success_condition,verifier]),
            ...(policy?{judge_sha256:manifestHash([task.success_condition,policy])}:{})})) throw bad();
        }
        if(this.evaluationScopes.get(scope.project_id)!==scope) throw invalid();
        this.datasetDraft={preview,dataset,key:randomUUID()};
        return {preview};
      }
      const draft=this.datasetDraft;
      if(request.action!=='publish'||!draft||!scoped(draft.preview)||request.digest!==draft.preview.sha256) throw invalid();
      const {tasks:_,existing_id,...expected}=draft.preview;
      const published=await post('',{dataset:draft.dataset,sha256:expected.sha256,previous_id:expected.previous_id},draft.key);
      if(!validDatasetVersion(published)) throw bad();
      const {id,created_at,author_id,...actual}=published;
      if((existing_id && existing_id!==id)||!isDeepStrictEqual(actual,expected)) throw bad();
      if(this.datasetDraft===draft) this.datasetDraft=undefined;
      return {published};
    });
  }

  comparison(deploymentId:unknown,value:unknown,picker?:(name:string)=>Promise<string|undefined>):Promise<WorkspaceResult<ComparisonResult>> {
    return this.result<ComparisonResult>(async()=>{
      const invalid=()=>new WorkbenchError('invalid_workbench_input');
      const bad=()=>new WorkbenchError('invalid_workbench_response');
      if(typeof deploymentId!=='string' || (deploymentId!==''&&!uuid.test(deploymentId))) throw invalid();
      const request=object(value);
      if(request.action==='directory') {
        if(deploymentId || (request.cursor!==null && (typeof request.cursor!=='string'||!uuid.test(request.cursor)))) throw invalid();
        await this.negotiate();
        const directory=await this.request(this.directoryPath('/v1/workbench/comparisons'+(request.cursor?'?cursor='+request.cursor:'')),200);
        if(!validComparisonDirectory(directory)) throw bad();
        for (const item of directory.items) this.checkProject(item);
        this.comparisonScopes=new Map(directory.items.map(item=>[item.id,item]));
        return {directory};
      }
      const target=this.targets.get(deploymentId);
      const opened=this.openedComparisons.get(deploymentId);
      const scope=deploymentId ? target : typeof request.id==='string'
        ? (opened?.saved.id===request.id ? opened.saved.plan : this.comparisonScopes.get(request.id)) : undefined;
      if(!scope) throw new WorkbenchError('deployment_changed');
      const path=projectPath(scope)+'/comparisons';
      if(request.action==='availability') {
        if(typeof request.sha256!=='string') throw invalid();
        const resolve=()=>{
          const current=this.openedComparisons.get(deploymentId);
          if(request.id===undefined) return this.comparisonPreview?.plan;
          if(!current||request.id!==current.saved.id) return;
          return current.copy?.snapshot_sha256===request.sha256?current.copy:current.saved.plan;
        };
        const plan=resolve();
        if(!plan || plan.snapshot_sha256!==request.sha256 || projectPath(plan)!==projectPath(scope)) throw invalid();
        const result=await this.workspaceAvailability(scope,plan.platform_epoch,plan.candidates);
        if(resolve()!==plan) throw invalid();
        return result;
      }
      const post=(suffix:string,body:unknown,key:string)=>this.request(path+suffix,200,{method:'POST',
        headers:{'content-type':'application/json','idempotency-key':key},body:JSON.stringify(body)});
      const scoped=(plan:ComparisonPlan)=>plan.organization_id===scope.organization_id && plan.project_id===scope.project_id
        && plan.candidates.length===plan.draft.session_ids.length
        && plan.candidates.every((c,i)=>c.session_id===plan.draft.session_ids[i]);
      const presetPath=projectPath(scope)+'/comparison-presets';
      if(request.action==='presets') {
        const {cursor}=request;
        if((request.id!==undefined && (!opened || opened.saved.id!==request.id)) ||
          (cursor!==null && (typeof cursor!=='string'||!uuid.test(cursor)))) throw invalid();
        const presets=await this.request(presetPath+(cursor?'?cursor='+cursor:''),200);
        if(!validComparisonPresets(presets)) throw bad();
        if(opened && opened.saved.id===request.id) opened.canPublish=presets.can_publish;
        if(!request.id && target) this.presetPage.set(deploymentId,presets.items);
        return {presets};
      }
      if(request.action==='publish'||request.action==='copyPreview'||request.action==='derive'||request.action==='rerunLookup'||request.action==='export') {
        if(!opened || opened.saved.id!==request.id || !scoped(opened.saved.plan)) throw invalid();
        const {id,plan}=opened.saved;
        const source={comparison_id:id,snapshot_sha256:plan.snapshot_sha256};
        if(request.action==='export') {
          if(!picker) throw invalid();
          if(this.downloading) throw new WorkbenchError('file_selection_busy');
          this.downloading=true;
          try {
            const destination=await picker('harniqo-'+id+'.json');
            if(!destination) return {exported:false};
            if(!/\.json$/i.test(destination)) throw new FileInputError('invalid_file_name');
            const report=await this.request(path+'/'+id+'/report',200);
            if(!opened.summary.matches(report,opened.saved,opened.progress)) throw bad();
            const bytes=Buffer.from(JSON.stringify(report,null,2)+'\n');
            await saveVerifiedDownload(destination,{sha256:createHash('sha256').update(bytes).digest('hex'),sizeBytes:bytes.length},
              async()=>new Response(bytes),this.signal.signal);
            return {exported:true};
          } finally {this.downloading=false;}
        }
        if(request.action==='copyPreview') {
          const {prompt,concurrency}=request;
          if(typeof prompt!=='string'||!prompt.trim()||prompt.length>65536||typeof concurrency!=='number'
            || !Number.isInteger(concurrency)||concurrency<1||concurrency>plan.candidates.length) throw invalid();
          delete opened.copy;
          const sessions=plan.candidates.map(c=>this.targets.get(c.deployment_id)).map((t,i)=>
            t && projectPath(t)===projectPath(scope) ? t.session_id : plan.draft.session_ids[i]!);
          const draft={...plan.draft,prompt,concurrency,session_ids:sessions};
          const copy=await post('/preview',draft,randomUUID());
          if(!checkedPreview(copy)||!scoped(copy)||!isDeepStrictEqual(copy.draft,draft)
            || !isDeepStrictEqual(copy.files,plan.files)
            || copy.candidates.some((c,i)=>c.deployment_id!==plan.candidates[i]?.deployment_id)) throw bad();
          opened.copy=copy;
          return {plan:copy};
        }
        if(request.action==='rerunLookup'||(request.action==='derive' && request.kind==='rerun')) {
          const lookup=request.action==='rerunLookup';
          if(!opened.progress?.items.length || (!lookup && (!opened.progress.can_control || request.digest!==plan.snapshot_sha256
            || plan.blockers.length || typeof request.key!=='string' || !idempotencyKey.test(request.key)))) throw invalid();
          const cursor=this.rerunCursor(opened.saved);
          const pending=cursor?.read();
          if(pending?.ticket!==request.ticket || (lookup && !pending)) throw new WorkbenchError('submission_changed');
          if(!lookup && pending && opened.missingTicket!==pending.ticket) throw new WorkbenchError('submission_pending');
          delete opened.missingTicket;
          const origin={kind:'rerun',...source};
          const key=pending?.key??(cursor?randomUUID():request.key as string);
          let comparison:unknown;
          if(lookup) {
            try {
              comparison=await this.request(path+'/'+id+'/rerun-receipt',200,{headers:{'idempotency-key':key}});
            } catch(error) {
              if(!(error instanceof WorkbenchError) || error.message!=='receipt_not_found') throw error;
              opened.missingTicket=pending!.ticket;
              return {rerunMissing:true};
            }
          } else {
            try {
              comparison=await jsonResponse(await this.response(path,200,{method:'POST',headers:{
                'content-type':'application/json','idempotency-key':key},
                body:JSON.stringify({draft:plan.draft,snapshot_sha256:plan.snapshot_sha256,origin})},
                undefined,8000,()=>{
                  if(!pending) cursor?.reserve(key);
                  else if(cursor?.read()?.ticket!==pending.ticket) throw new WorkbenchError('submission_changed');
                }));
            } catch(error) {
              // Rejection of a retry says nothing about an earlier request
              // still in flight. Keep its key until a receipt can be verified.
              if(!pending && error instanceof WorkbenchError && ['comparison_changed','comparison_unconfigured','budget_exceeded',
                'capability_unsupported','platform_draining','deployment_draining','invalid_workbench_input'].includes(error.message))
                cursor?.release(key);
              throw error;
            }
          }
          if(!validComparison(comparison)||comparison.id===id||!isDeepStrictEqual(comparison.origin,origin)
            ||!isDeepStrictEqual(comparison.plan,plan)) throw bad();
          // A lost IPC response must not drop the last handle to a billable
          // operation. Release it after the new view reads its own progress.
          if(this.openedComparisons.get(deploymentId)!==opened) throw new WorkbenchError('submission_changed');
          this.openedComparisons.set(deploymentId,{saved:comparison,summary:new ComparisonExport(),
            ackRerun:()=>cursor?.release(key)});
          return {comparison};
        }
        const {key}=request;
        if(typeof key!=='string'||!idempotencyKey.test(key)) throw invalid();
        if(request.action==='publish') {
          const {name,previousId,rootId}=request;
          const c=plan.candidates.find(c=>c.session_id===rootId);
          if(!opened.canPublish||!c||typeof name!=='string'||!name.trim()||name!==name.trim()||name.length>80
            || (previousId!==null && (typeof previousId!=='string'||!uuid.test(previousId)))) throw invalid();
          const body={...source,name,previous_id:previousId,root_id:c.session_id};
          const published=await this.request(presetPath,200,{method:'POST',headers:{'content-type':'application/json',
            'idempotency-key':key},body:JSON.stringify(body)});
          if(!validComparisonPreset(published)||!isDeepStrictEqual(published.source,body)
            ||published.deployment_id!==c.deployment_id||published.deployment_revision_id!==c.deployment_revision_id
            ||published.configuration_sha256!==c.configuration_sha256||published.release_id!==c.release_id) throw bad();
          return {published};
        }
        const {kind}=request;
        const desired=opened.copy;
        if(kind!=='copy'||request.ticket!==undefined||!desired||desired.blockers.length||request.digest!==desired.snapshot_sha256) throw invalid();
        const origin={kind,...source};
        const comparison=await post('',{draft:desired.draft,snapshot_sha256:desired.snapshot_sha256,origin},key);
        if(!validComparison(comparison)||comparison.id===id||!isDeepStrictEqual(comparison.origin,origin)
          ||!isDeepStrictEqual(comparison.plan,desired)) throw bad();
        this.openedComparisons.set(deploymentId,{saved:comparison,summary:new ComparisonExport()});
        return {comparison};
      }
      if(request.action==='analysis'||request.action==='review') {
        if(!opened?.progress || request.id!==opened.saved.id || !scoped(opened.saved.plan)) throw invalid();
        const {id,plan}=opened.saved;
        const suffix='/'+id+'/reviews';
        const jobs=opened.progress.items;
        if(request.action==='review') {
          const {body,key}=request;
          if(!opened.canReview || !validComparisonReviewDraft(body) || !body.reason.trim() || !body.task_scope.trim()
            || typeof key!=='string' || !idempotencyKey.test(key) || body.snapshot_sha256!==plan.snapshot_sha256) throw invalid();
          const job=jobs.find(item=>item.root_id===body.root_id);
          if(!job || job.run_id!==body.run_id || (body.kind==='choice' &&
            (!job.run_id || !['succeeded','failed','cancelled'].includes(job.state)))) throw invalid();
          const receipt=await post(suffix,body,key);
          if(!validComparisonReview(receipt)||receipt.comparison_id!==id||!isDeepStrictEqual(receipt.review,body)) throw bad();
          if(!opened.summary.observeReviews([receipt])) throw bad();
          return {receipt};
        }
        const {cursor}=request;
        if(cursor!==null&&(typeof cursor!=='string'||!uuid.test(cursor))) throw invalid();
        const analysis=await this.request(path+suffix+(cursor?'?cursor='+cursor:''),200);
        if(!validComparisonAnalysis(analysis) || analysis.comparison_id!==id || analysis.snapshot_sha256!==plan.snapshot_sha256
          || analysis.metrics.length!==jobs.length || analysis.metrics.some((m,i)=>{
            const item=jobs[i]!;
            return item.root_id!==m.root_id || (item.run_id!==null && item.run_id!==m.run_id)
              || (item.attempt_id!==null && item.attempt_id!==m.attempt_id)
              || (!m.run_id && m.attempt_id!==null);
          }) || analysis.items.some(r=>r.comparison_id!==id || r.review.snapshot_sha256!==plan.snapshot_sha256
            || !analysis.metrics.some(m=>m.root_id===r.review.root_id && (r.review.run_id===null||r.review.run_id===m.run_id))
            || (r.review.kind==='choice' && !r.review.run_id))) throw bad();
        if(!opened.summary.observeAnalysis(analysis,opened.progress)) throw bad();
        opened.canReview=analysis.can_review;
        return {analysis};
      }
      if(request.action==='result') {
        const {before,runId}=request;
        const item=opened?.progress?.items.find(i=>i.run_id===runId);
        if(!opened || request.id!==opened.saved.id || !item?.run_id || !scoped(opened.saved.plan) ||
          (before!==null && (typeof before!=='number'||!Number.isSafeInteger(before)||before<1))) throw invalid();
        const {id,plan}=opened.saved;
        const candidate=plan.candidates.find(c=>c.session_id===item.root_id);
        const detail=await this.request(path+'/'+id+'/runs/'+item.run_id+(before?'?before='+before:''),200);
        if(!candidate || !validComparisonRun(detail) || detail.comparison_id!==id || detail.root_id!==item.root_id
          || detail.run_id!==item.run_id || detail.session_id!==item.session_id || detail.snapshot_sha256!==plan.snapshot_sha256
          || detail.input_sha256!==plan.input_sha256 || detail.deployment_revision_id!==candidate.deployment_revision_id
          || detail.configuration_revision_id!==candidate.configuration_revision_id
          || (detail.input_matches && plan.draft.input_snapshot_id && detail.input_snapshot_id!==plan.draft.input_snapshot_id)
          || detail.events.some((e,i,a)=>e.seq>=(i?a[i-1]!.seq:(before??Infinity)) || e.seq<=detail.pruned_through)
          || (detail.next_before!==null && detail.next_before!==detail.events.at(-1)?.seq)) throw bad();
        opened.summary.observeRun(detail);
        // Remember only the verified Run location. Each file read rechecks project access.
        if(isHarness(candidate.harness)) {
          this.rememberRun(item.run_id,{organization_id:plan.organization_id,project_id:plan.project_id,
            session_id:detail.session_id,id:candidate.deployment_id,name:candidate.name,harness:candidate.harness,
            configuration_revision_id:detail.configuration_revision_id,deployment_revision_id:detail.deployment_revision_id,
            input_snapshot_id:detail.input_snapshot_id,budget_policy_id:plan.budget.budget_policy_id,
            canSubmit:false,canStop:false},detail.deployment_revision_id);
        }
        return {detail};
      }
      if(request.action==='progress'||request.action==='command') {
        const saved=opened?.saved;
        if(!saved || !scoped(saved.plan) || saved.id!==request.id) throw invalid();
        const suffix='/'+saved.id+'/execution';
        const roots=saved.plan.draft.session_ids;
        let progress:unknown;
        if(request.action==='command') {
          if(!validComparisonCommand(request.body) || request.body.snapshot_sha256!==saved.plan.snapshot_sha256
            || (request.body.action==='cancel'&&!roots.includes(request.body.root_id))
            || typeof request.key!=='string'||!idempotencyKey.test(request.key)) throw invalid();
          progress=await post(suffix,request.body,request.key);
        } else progress=await this.request(path+suffix,200);
        if(!validComparisonProgress(progress)||progress.comparison_id!==saved.id
          ||progress.snapshot_sha256!==saved.plan.snapshot_sha256
          ||(progress.items.length!==0 && progress.items.length!==roots.length)
          ||progress.items.some((item,i)=>item.root_id!==roots[i] || (item.session_id && roots.includes(item.session_id))
            ||(item.run_id && !item.session_id) || (item.attempt_id && !item.run_id)
            ||(['waiting_approval','waiting_input'].includes(item.state) && !item.attempt_id))) throw bad();
        for(const field of ['session_id','run_id','attempt_id'] as const) {
          const ids=progress.items.map(item=>item[field]).filter(Boolean);
          if(new Set(ids).size!==ids.length) throw bad();
        }
        opened.progress=progress;
        try {
          if(progress.items.length && opened.ackRerun) {
            opened.ackRerun();
            delete opened.ackRerun;
          }
          const pending=this.rerunCursor(saved)?.read();
          if(pending) return {progress,rerunTicket:pending.ticket};
        } catch {
          return {progress,rerunUnavailable:true};
        }
        return {progress};
      }
      if(request.action==='list' && target) {
        if(request.cursor!==null && (typeof request.cursor!=='string'||!uuid.test(request.cursor))) throw invalid();
        const page=await this.request(path+(request.cursor?'?cursor='+request.cursor:''),200);
        if(!validComparisonPage(page)) throw bad();
        return {page};
      }
      if(request.action==='read') {
        if(typeof request.id!=='string'||!uuid.test(request.id)) throw invalid();
        const comparison=await this.request(path+'/'+request.id,200);
        if(!validComparison(comparison)||comparison.id!==request.id||!scoped(comparison.plan)||!intactComparison(comparison.plan)) throw bad();
        this.openedComparisons.set(deploymentId,{saved:comparison,summary:new ComparisonExport()});
        return {comparison};
      }
      if(!target) throw invalid();
      const matchesPin=(candidate:Target,pin:ComparisonPlan['candidates'][number])=>
        candidate.id===pin.deployment_id && candidate.harness===pin.harness
        && candidate.configuration_revision_id===pin.configuration_revision_id
        && candidate.deployment_revision_id===pin.deployment_revision_id;
      const checkCandidates=(sessions:string[],withFiles:boolean,plan?:ComparisonPlan)=>
        sessions.map((session,i)=>{
          const pin=plan?.candidates[i];
          const candidate=[...this.targets.values()].find(t=>t.session_id===session && projectPath(t)===projectPath(target));
          if(!candidate || (i===0 && candidate.id!==target.id) || candidate.handoffMode==='reserved'
            || (pin && !matchesPin(candidate,pin))) throw new WorkbenchError('deployment_changed');
          if(candidate.canSubmit===false) throw new WorkbenchError('access_denied');
          if(withFiles && !candidate.canUpload) throw new WorkbenchError('files_unavailable');
          return candidate;
        });
      if(request.action==='save') {
        const plan=this.comparisonPreview?.plan;
        if(!plan) throw new WorkbenchError('comparison_changed');
        if(!scoped(plan) || plan.draft.session_ids[0]!==target.session_id || plan.blockers.length
          || request.digest!==plan.snapshot_sha256 || typeof request.key!=='string'||!idempotencyKey.test(request.key)) throw invalid();
        checkCandidates(plan.draft.session_ids,plan.files.length>0,plan);
        const origin=this.comparisonPreview?.origin;
        if(request.presetId!==origin?.preset_id) throw invalid();
        const comparison=await post('',{draft:plan.draft,snapshot_sha256:plan.snapshot_sha256,origin},request.key);
        if(!validComparison(comparison)||!isDeepStrictEqual(comparison.plan,plan)||!isDeepStrictEqual(comparison.origin,origin)) throw bad();
        this.openedComparisons.set(deploymentId,{saved:comparison,summary:new ComparisonExport()});
        return {comparison};
      }
      const {draft,handles,presetId}=request;
      const preset=this.presetPage.get(deploymentId)?.find(p=>p.id===presetId);
      if(presetId!==undefined&&!preset) throw invalid();
      if(request.action!=='preview'||!validComparisonDraft(draft)||draft.input_snapshot_id!==null
        || !draft.prompt.trim()||draft.prompt.length>16384||draft.session_ids[0]!==target.session_id
        || draft.concurrency>draft.session_ids.length||!Array.isArray(handles)||handles.length>maxFiles
        || handles.some(h=>typeof h!=='string'||!uuid.test(h))||new Set(handles).size!==handles.length) throw invalid();
      const previous=this.comparisonInputs;
      if(previous?.sending) throw new WorkbenchError('file_selection_busy');
      this.comparisonPreview=undefined;
      const candidates=checkCandidates(draft.session_ids,handles.length>0);
      const preview=this.comparisonPreview={targets:candidates};
      const files=handles.map(handle=>this.files.get(handle,target.id+projectPath(target)));
      const submission:Submission=previous?.target.id===target.id && previous.target.session_id===target.session_id
        && projectPath(previous.target)===projectPath(target) && isDeepStrictEqual(previous.handles,handles)
        ? previous : {target,input:'',requirements:[],sending:false,transfer:false,handles:[...handles],
          uploads:files.map(file=>({file,key:randomUUID()})),snapshotKey:randomUUID()};
      // Reserve the keys before the first request. A lost upload or snapshot
      // response must not restart the entire transfer on the next preview.
      this.comparisonInputs=handles.length ? submission : undefined;
      if(handles.length && !submission.snapshotId) {
        submission.sending=true;
        try {
          await this.prepareInputs(submission);
        } catch(error) {
          if(error instanceof WorkbenchError && ['upload_expired','upload_integrity_failed','idempotency_conflict'].includes(error.message)
            && this.comparisonInputs===submission) this.comparisonInputs=undefined;
          throw error;
        } finally { submission.sending=false; }
      }
      if(this.comparisonPreview!==preview) throw new WorkbenchError('comparison_changed');
      const body={...draft,input_snapshot_id:submission.snapshotId??null};
      const plan=await post('/preview',body,randomUUID());
      if(this.comparisonPreview!==preview) throw new WorkbenchError('comparison_changed');
      if(!checkedPreview(plan)||!scoped(plan)||!isDeepStrictEqual(plan.draft,body)
        ||plan.files.length!==handles.length||plan.files.some((f,i)=>{
          const upload=submission.uploads[i];
          return !upload || f.id!==upload.fileId || f.sha256!==upload.file.sha256
            || f.filename!==upload.file.name || f.size_bytes!==upload.file.sizeBytes;
        }) || plan.candidates.some((c,i)=>!matchesPin(candidates[i]!,c))) throw bad();
      checkCandidates(draft.session_ids,handles.length>0,plan);
      if(preset && !plan.candidates.some(c=>c.deployment_id===preset.deployment_id
        &&c.configuration_sha256===preset.configuration_sha256&&c.release_id===preset.release_id
        &&c.deployment_revision_id===preset.deployment_revision_id)) throw new WorkbenchError('comparison_changed');
      if(preset) this.comparisonPreview.origin={kind:'preset',comparison_id:preset.source.comparison_id,
        snapshot_sha256:preset.source.snapshot_sha256,preset_id:preset.id};
      this.comparisonPreview.plan=plan;
      return {plan};
    });
  }

  exportTaskData(runId:unknown,key:unknown,picker:(name:string)=>Promise<string|undefined>) {
    return this.taskResult<{saved:false}|{saved:true;sha256:string;prunedRuns:number}>(runId,async()=>{
      if(typeof runId!=='string'||!uuid.test(runId)||typeof key!=='string'||!uuid.test(key))
        throw new WorkbenchError('invalid_workbench_input');
      const preview=this.dispositionPreviews.get(runId);
      if(!preview||preview.key!==key) throw new WorkbenchError('disposition_changed');
      if(this.downloading) throw new WorkbenchError('file_selection_busy');
      const {impact}=preview;
      const path=projectPath(impact)+'/runs/'+runId;
      const check=()=>{
        this.signal.signal.throwIfAborted();
        const current=this.runs.get(runId)?.target;
        if(!current||projectPath(current)!==projectPath(impact)||current.session_id!==impact.session_id||
          this.dispositionPreviews.get(runId)!==preview) throw new WorkbenchError('disposition_changed');
      };
      const headers={'content-type':'application/json','idempotency-key':key};
      this.downloading=true;
      try {
        check();
        const id=impact.scope==='run'?runId:impact.session_id;
        const recheck=async()=>{
          check();
          const final=await this.request(path+'/disposition',200,{method:'POST',headers,
            body:JSON.stringify({scope:impact.scope,action:'preview',confirmation:null})});
          check();
          if(!validDispositionImpact(final)||!isDeepStrictEqual(impact,final)) throw new WorkbenchError('disposition_changed');
        };
        const destination=await picker('harniqo-'+impact.scope+'-'+id+'.tar');
        if(!destination) {
          // Cancellation leaves the preview open only while it is still authorized.
          await recheck();
          return {saved:false};
        }
        check();
        const saved=await saveTaskArchive(destination,impact,()=>this.response(path+'/export',200,{
          method:'POST',headers:{...headers,accept:'application/x-tar'},
          body:JSON.stringify({scope:impact.scope,confirmation:impact.confirmation})
        },undefined,30*60_000),this.signal.signal,recheck);
        return {saved:true,...saved};
      } catch(error) {
        if(error instanceof WorkbenchError&&['access_denied','sign_in_required','disposition_changed','history_not_found'].includes(error.message)
          &&this.dispositionPreviews.get(runId)===preview) this.dispositionPreviews.delete(runId);
        throw error;
      } finally {this.downloading=false;}
    });
  }

  taskDisposition(runId:unknown,key:unknown,body:unknown):Promise<WorkspaceResult<DispositionImpact>> {
    return this.taskResult(runId,async()=>{
      if(typeof runId!=='string'||!uuid.test(runId)||typeof key!=='string'||!uuid.test(key)||!validDispositionCommand(body))
        throw new WorkbenchError('invalid_workbench_input');
      const stale=()=>new WorkbenchError('disposition_changed');
      const target=this.runs.get(runId)?.target;
      if(!target) throw stale();
      const path=projectPath(target);
      const preview=this.dispositionPreviews.get(runId);
      const category=removalCategory(body.action);
      if(body.action==='preview') this.dispositionPreviews.delete(runId);
      else {
        const p=preview?.impact;
        if(!p||preview.key!==key||reviewedConfirmation(p,body.action)!==body.confirmation||p.scope!==body.scope
          ||p.session_id!==target.session_id||projectPath(p)!==path
          ||(body.action==='archive'&&(p.archived===p.runs||p.active_runs||p.uncertain_runs||p.pending_writers))
          ||(body.action==='restore'&&!p.archived)) throw stale();
      }
      try {
        const data=await this.request(path+'/runs/'+runId+'/disposition',200,{
          method:'POST',headers:{'content-type':'application/json','idempotency-key':key},body:JSON.stringify(body)});
        const current=this.runs.get(runId)?.target;
        if(!current||projectPath(current)!==path||current.session_id!==target.session_id) throw stale();
        if(!validDispositionImpact(data)||projectPath(data)!==path||data.run_id!==runId||data.session_id!==target.session_id
          ||data.scope!==body.scope||!data.runs||data.archived>data.runs||(body.scope==='run'&&data.runs!==1)
          ||data.categories.history.total>data.runs||Object.values(data.categories).some(c=>c.linked>c.total||c.within_retention>c.total)
          ||(category&&data.committed?.changed!==preview?.impact.categories[category].total)
          ||((category==='inputs'||category==='artifacts')&&(!data.file_removals||
            data.file_removals.pending+data.file_removals.deleted<(data.committed?.changed??0)))
          ||(body.action==='preview'?data.committed!==null:data.committed?.action!==body.action||!data.committed.changed))
          throw new WorkbenchError('invalid_workbench_response');
        if(body.action==='preview') {
          if(this.dispositionPreviews.size>=32) this.dispositionPreviews.delete(this.dispositionPreviews.keys().next().value!);
          this.dispositionPreviews.set(runId,{key,impact:data});
        } else {
          this.dispositionPreviews.delete(runId);
          this.taskCache=undefined;
          if(category==='reports') {
            for(const report of preview!.impact.report_selection!) {
              if(report.kind==='experiment') this.exportableReports.delete(report.id);
              else for(const opened of this.openedComparisons.values())
                if(opened.saved.id===report.id) delete opened.canReview;
            }
          }
          if(category==='history'||category==='traces') {
            for(const [id,location] of this.runs) {
              if(id!==runId&&(body.scope!=='session'||location.target.session_id!==target.session_id
                ||projectPath(location.target)!==path)) continue;
              this.diagnostics.delete(id);
              if(category==='traces') continue;
              this.dispositionPreviews.delete(id);
              delete location.reply;
              delete location.textRead;
              if(location.snapshot) location.snapshot.canRerun=false;
              if(id===runId) location.historyRemoved=true;
            }
          }
        }
        return data;
      } catch(error) {
        if(error instanceof WorkbenchError&&['access_denied','sign_in_required','disposition_changed','history_not_found'].includes(error.message))
          this.dispositionPreviews.delete(runId);
        throw error;
      }
    });
  }

  private retentionScope(projectId:string) {
    const target=Array.from(this.targets.values()).find(t=>t.project_id===projectId);
    return this.projectScopes.get(projectId)??(target && projectPath(target));
  }

  retentionSettings(projectId:unknown,change?:unknown):Promise<WorkspaceResult<RetentionSettings>> {
    return this.result(async()=>{
      if(typeof projectId!=='string'||!uuid.test(projectId)) throw new WorkbenchError('invalid_workbench_input');
      const scope=this.retentionScope(projectId);
      if(!scope) throw new WorkbenchError('deployment_changed');
      let command:{key:string;body:RetentionChange}|undefined;
      if(change!==undefined) {
        if(!change||typeof change!=='object'||Object.keys(change).length!==2||!('key' in change)
          ||typeof change.key!=='string'||!uuid.test(change.key)||!('body' in change)||!validRetentionChange(change.body))
          throw new WorkbenchError('invalid_workbench_input');
        command={key:change.key,body:change.body};
        if(command.body.confirmation!==null&&!isDeepStrictEqual(this.retentionPreviews.get(scope),command))
          throw new WorkbenchError('retention_changed');
      }
      if(!command?.body.confirmation) this.retentionPreviews.delete(scope);
      try {
        const raw=await this.request(scope+'/retention',200,command?{method:'POST',headers:{
          'idempotency-key':command.key,'content-type':'application/json'},body:JSON.stringify(command.body)}:undefined);
        if(this.retentionScope(projectId)!==scope) throw new WorkbenchError('deployment_changed');
        if(!validRetentionSettings(raw)||projectPath(raw)!==scope||raw.project_id!==projectId
          ||(command?.body.confirmation===null)!==(raw.preview!==null)
          ||Boolean(command?.body.confirmation)!==(raw.committed_revision!==null))
          throw new WorkbenchError('invalid_workbench_response');
        if(command) {
          const b=command.body;
          if(!(b.scope==='project'?raw.can_manage_project:raw.can_manage_organization)
            ||(raw.preview && (raw.preview.scope!==b.scope||raw.project.revision!==b.project_revision
              ||raw.organization.revision!==b.organization_revision))
            ||(raw.committed_revision!==null && (raw.committed_revision!==
              (b.scope==='project'?b.project_revision:b.organization_revision)+1||raw[b.scope].revision<raw.committed_revision)))
            throw new WorkbenchError('invalid_workbench_response');
          if(raw.preview) this.retentionPreviews.set(scope,{key:command.key,body:{...b,confirmation:raw.preview.confirmation}});
          else this.retentionPreviews.delete(scope);
        }
        return raw;
      } catch(error) {
        if(error instanceof WorkbenchError && ['access_denied','retention_changed','deployment_changed'].includes(error.message))
          this.retentionPreviews.delete(scope);
        throw error;
      }
    });
  }

  private team:TeamPage|undefined;
  private teamRead=0;

  readAudit(query:unknown):Promise<WorkspaceResult<{page:AuditPage}>> {
    return this.result(async()=>{
      const input=object(query);
      const project=input.project_id;
      const after=input.after;
      if (Object.keys(input).some(key=>key!=='project_id' && key!=='after') ||
        (project!==null && (typeof project!=='string' || !uuid.test(project))) ||
        (after!==undefined && (typeof after!=='string' || !uuid.test(after)))) {
        throw new WorkbenchError('invalid_workbench_input');
      }
      const team=this.team;
      const context=this.project?.split('/');
      const params=new URLSearchParams();
      if (project===null) {
        if (!team || (team.authority!=='owner' && team.authority!=='admin')) throw new WorkbenchError('access_denied');
      } else {
        if (!context || context[1]!==project || !this.projectScopes.has(project)) throw new WorkbenchError('access_denied');
        params.set('project_id',project);
      }
      if (after) params.set('after',after);
      await this.negotiate();
      const page=await this.request('/v1/workbench/audit'+(params.size?'?'+params:''),200);
      this.signal.signal.throwIfAborted();
      if (project===null ? this.team!==team : !this.projectScopes.has(project)) throw new WorkbenchError('access_denied');
      if (!validAuditPage(page) || page.project_id!==project ||
        page.organization_id!==(project===null ? team?.organization_id : context?.[0]) ||
        (team && page.principal_id!==team.principal_id) ||
        (page.next!==null && (page.items.length!==25 || page.next!==page.items.at(-1)?.id)) ||
        new Set(page.items.map(item=>item.id)).size!==page.items.length ||
        page.items.some(item=>item.id===after || (!item.before && !item.after) || (item.source==='member')!==!!item.actor_id)) {
        throw new WorkbenchError('invalid_workbench_response');
      }
      return {page};
    });
  }

  readTeam(query:unknown):Promise<WorkspaceResult<{page:TeamPage}>> {
    return this.result(async()=>{
      if(!query || typeof query!=='object' || !('section' in query) || typeof query.section!=='string'
        || !['members','projects','invitations','navigation'].includes(query.section)
        || Object.keys(query).some(k=>!['section','project_id','after'].includes(k))) throw new WorkbenchError('invalid_workbench_input');
      const navigation = query.section === 'navigation';
      const section = navigation ? 'projects' : query.section;
      const params=new URLSearchParams({section});
      for(const [k,v] of Object.entries(query)) {
        if(k==='section') continue;
        if(typeof v!=='string'|| !uuid.test(v) || (k==='project_id' && query.section!=='members'))
          throw new WorkbenchError('invalid_workbench_input');
        params.set(k,v);
      }
      // A failed refresh must not leave an older directory eligible for changes.
      // Independent navigation labels never grant or replace a reviewed directory.
      const ticket=navigation ? undefined : ++this.teamRead;
      if (!navigation) this.team=undefined;
      const page=await this.request('/v1/workbench/team?'+params.toString(),200);
      if (ticket!==undefined && ticket!==this.teamRead) throw new WorkbenchError('team_changed');
      if(!validTeamPage(page)||page.section!==section || page.project_id!==params.get('project_id')
        || (page.next!==null && page.next!==page.items.at(-1)?.id)
        || page.items.some((item,i)=>item.id<=(page.items[i-1]?.id??params.get('after')??'')))
        throw new WorkbenchError('invalid_workbench_response');
      if (!navigation) this.team=page;
      return {page};
    });
  }

  changeTeam(body:unknown,confirm:(detail:string)=>Promise<boolean>):Promise<WorkspaceResult<{receipt:TeamReceipt}>> {
    return this.result(async()=>{
      if(!validTeamChange(body)) throw new WorkbenchError('invalid_workbench_input');
      const page=this.team;
      if(!page || page.organization_id!==body.organization_id || page.principal_id!==body.principal_id
        ||page.revision!==body.revision) throw new WorkbenchError('team_changed');
      const titles={create_project:'创建项目',invite_org:'邀请组织成员',set_org:'变更组织成员',
        transfer:'转让组织所有权，当前账号转为管理员',invite_project:'邀请项目成员',set_project:'变更项目成员',
        accept:'接受邀请',revoke:'撤销邀请'};
      const lines=[titles[body.action],page.name+' · '+page.organization_id];
      if('target_id' in body) {
        if(page.section!=='members'||page.project_id!==('project_id' in body?body.project_id:null)
          ||!page.items.some(m=>m.id===body.target_id)) throw new WorkbenchError('team_changed');
        if(page.project_id) lines.push('项目 '+page.project_id);
        lines.push('成员 '+body.target_id);
      }
      if('invitation_id' in body) {
        const item=page.section==='invitations' && page.items.find(i=>i.id===body.invitation_id);
        if(!item) throw new WorkbenchError('team_changed');
        lines.push(item.name,'接收人 '+item.recipient,'权限 '+item.roles.join(' + '));
      }
      if('subject' in body) lines.push('身份标识 '+body.subject);
      if('roles' in body) lines.push('权限 '+(body.roles.join(' + ')||'移除项目访问权'));
      if(body.action==='create_project') lines.push(body.name,'运行上限 '+body.run_limit+'，并发上限 '+body.concurrent_limit);
      if(!await confirm(lines.join('\n'))) throw new WorkbenchError('cancelled');
      if(page!==this.team) throw new WorkbenchError('team_changed');
      this.team=undefined;
      const receipt=await this.request('/v1/workbench/team',200,{method:'POST',body:JSON.stringify(body),
        headers:{'content-type':'application/json','idempotency-key':randomUUID()}});
      if(!validTeamReceipt(receipt)||receipt.revision!==body.revision+1
        || ('project_id' in body && receipt.project_id!==body.project_id)
        || ('invitation_id' in body && receipt.invitation_id!==body.invitation_id)
        || (body.action==='create_project' && !receipt.project_id)
        || ((body.action==='invite_org'||body.action==='invite_project')&&!receipt.invitation_id))
        throw new WorkbenchError('invalid_workbench_response');
      return {receipt};
    });
  }

  usageLimits(deploymentId:unknown,change?:unknown):Promise<WorkspaceResult<UsageLimits>> {
    return this.result(async()=>{
      if(typeof deploymentId!=='string'||!uuid.test(deploymentId)) throw new WorkbenchError('invalid_workbench_input');
      const target=this.targets.get(deploymentId);
      if(!target) throw new WorkbenchError('deployment_changed');
      let init:RequestInit|undefined;
      if(change!==undefined) {
        if(!change||typeof change!=='object'||Object.keys(change).length!==2||!('key' in change)
          ||typeof change.key!=='string'||!uuid.test(change.key)||!('body' in change)||!validUsageLimitsChange(change.body))
          throw new WorkbenchError('invalid_workbench_input');
        init={method:'POST',headers:{'idempotency-key':change.key,'content-type':'application/json'},body:JSON.stringify(change.body)};
      }
      const raw=await this.request(projectPath(target)+'/usage-limits',200,init);
      const current=this.targets.get(deploymentId);
      if(!current||projectPath(current)!==projectPath(target)) throw new WorkbenchError('deployment_changed');
      if(!validUsageLimits(raw)||raw.organization_id!==target.organization_id||raw.project_id!==target.project_id
        ||(!raw.organization&&raw.history.length)||!consistentUsageLimits(raw)) throw new WorkbenchError('invalid_workbench_response');
      return raw;
    });
  }

  projectBudget(deploymentId: unknown): Promise<WorkspaceResult<ProjectRunBudget>> {
    return this.result(async () => {
      if (typeof deploymentId !== 'string' || !uuid.test(deploymentId)) throw new WorkbenchError('invalid_workbench_input');
      const target = this.targets.get(deploymentId);
      if (!target) throw new WorkbenchError('deployment_changed');
      const raw = await this.request(`${projectPath(target)}/budget`, 200);
      const current = this.targets.get(deploymentId);
      if (!current || projectPath(current) !== projectPath(target) || current.budget_policy_id !== target.budget_policy_id) {
        throw new WorkbenchError('deployment_changed');
      }
      const observedAt = usageTime(raw.observed_at);
      if (!observedAt || raw.organization_id !== target.organization_id || raw.project_id !== target.project_id
        || raw.budget_policy_id !== target.budget_policy_id || typeof raw.organization_run_exhausted !== 'boolean'
        || typeof raw.organization_concurrency_exhausted !== 'boolean') throw new WorkbenchError('invalid_workbench_response');
      const runLimit = configurationNumber(raw.run_limit, 1, 2_147_483_647);
      const admittedRuns = configurationNumber(raw.admitted_runs, 0, runLimit);
      return { observedAt, runLimit, admittedRuns,
        ...(raw.spend !== undefined && { spend: projectSpend(raw.spend, admittedRuns) }),
        concurrentLimit: configurationNumber(raw.concurrent_limit, 1, runLimit),
        activeReservations: configurationNumber(raw.active_reservations, 0, admittedRuns),
        organizationRunExhausted: raw.organization_run_exhausted,
        organizationConcurrencyExhausted: raw.organization_concurrency_exhausted };
    });
  }

  events(runId: unknown, cursor: unknown): Promise<WorkspaceResult<RunEventsPage>> {
    return this.taskResult(runId, async () => {
      if (typeof runId !== 'string' || !uuid.test(runId)
        || (cursor !== undefined && (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0))) {
        throw new WorkbenchError('invalid_workbench_input');
      }
      const location = this.runs.get(runId);
      if (!location) throw new WorkbenchError('invalid_workbench_input');
      const path = `${projectPath(location.target)}/runs/${runId}`;
      const snapshot = await this.request(path, 200);
      this.snapshotRun(runId, location, snapshot);
      const last = configurationNumber(snapshot.last_seq, 0);
      const prunedThrough = configurationNumber(snapshot.events_pruned_through ?? 0, 0, last);
      const after = cursor ?? eventPageCursor(last, prunedThrough);
      if (after > last) throw new WorkbenchError('invalid_workbench_input');
      if (after < prunedThrough || (after - prunedThrough) % eventPageSize) {
        throw new WorkbenchError(prunedThrough ? 'cursor_expired' : 'invalid_workbench_input');
      }
      if (after === last) return {after, lastSeq:last, nextAfter:after, hasMore:false, prunedThrough, events:[]};
      const url = `${path}/events?after=${after}&limit=${eventPageSize}`;
      const page = await this.request(url + '&include_native=true', 200).catch(error => {
        // Legacy control planes reject unknown query options.
        if (error instanceof WorkbenchError && error.message === 'invalid_workbench_input') return this.request(url,200);
        throw error;
      });
      if (page.run_id !== runId || !Array.isArray(page.events) || page.events.length > eventPageSize
        || page.events.length < Math.min(eventPageSize, last - after) || page.next_after !== after + page.events.length
        || typeof page.has_more !== 'boolean' || (page.has_more && page.events.length < eventPageSize)
        || (!page.has_more && Number(page.next_after) < last)) throw new WorkbenchError('invalid_workbench_response');
      const events = page.events.map((value,index) => journalEntry(value, location.target, runId, after + index + 1));
      if (new Set(events.map(e => e.id)).size !== events.length) throw new WorkbenchError('invalid_workbench_response');
      const nextAfter = after + events.length;
      return {after, lastSeq:Math.max(last,nextAfter), nextAfter, hasMore:page.has_more, prunedThrough, events,
        ...(after > prunedThrough && {previousAfter:after - eventPageSize})};
    });
  }

  usage(runId: unknown, cursor: unknown): Promise<WorkspaceResult<HarnessUsagePage>> {
    return this.taskResult(runId, async () => {
      if (typeof runId !== 'string' || !uuid.test(runId)
        || (cursor !== undefined && (typeof cursor !== 'string' || !uuid.test(cursor)))) {
        throw new WorkbenchError('invalid_workbench_input');
      }
      const location = this.runs.get(runId);
      if (!location) throw new WorkbenchError('invalid_workbench_input');
      const query = new URLSearchParams({ limit: '20' });
      if (cursor !== undefined) query.set('cursor', cursor);
      const response = await this.request(`${projectPath(location.target)}/runs/${runId}/usage?${query}`, 200);
      if (response.run_id !== runId || !Array.isArray(response.records) || response.records.length > 20) {
        throw new WorkbenchError('invalid_workbench_response');
      }
      const records = response.records.map(usageRecord);
      if (records.some(r => r.measurement.source !== 'unavailable' &&
        usageHarness[r.measurement.source] !== location.target.harness)) {
        throw new WorkbenchError('invalid_workbench_response');
      }
      if (response.environments !== undefined && (!Array.isArray(response.environments)
        || !response.environments.length || response.environments.length > 20)) {
        throw new WorkbenchError('invalid_workbench_response');
      }
      const environments = response.environments?.map(environmentUsage);
      const nextCursor = response.next_cursor === null ? null : identifier(response.next_cursor);
      const seen = new Set<string>();
      const attempts = new Set<string>();
      let price: RateEstimate | undefined;
      for (const group of [records, environments ?? []]) {
        let previous = cursor?.toLowerCase() ?? '';
        for (const record of group) {
          const attempt = record.attemptId.toLowerCase();
          if (attempt <= previous || seen.has(record.id.toLowerCase())) throw new WorkbenchError('invalid_workbench_response');
          if (record.cost !== 'unknown') {
            if (price && (price.currency !== record.cost.currency || price.priceVersion !== record.cost.priceVersion)) {
              throw new WorkbenchError('invalid_workbench_response');
            }
            price = record.cost;
          }
          seen.add(record.id.toLowerCase());
          attempts.add(attempt);
          previous = attempt;
        }
      }
      if (attempts.size > 20 || (nextCursor !== null && nextCursor.toLowerCase() !== [...attempts].sort().at(-1))) {
        throw new WorkbenchError('invalid_workbench_response');
      }
      const gateway = response.gateway === undefined ? undefined : gatewayBudget(response.gateway);
      const spend = response.spend === undefined ? undefined : runSpend(response.spend);
      return { records, ...(environments && { environments }), ...(gateway && { gateway }), ...(spend && { spend }), nextCursor };
    });
  }

  inputs(runId: unknown) {
    return this.result(async()=>({files:await this.loadInputs(runId)}));
  }

  private async readInputSnapshot(path:string,runId:string) {
    const data=await this.request(`${path}/runs/${runId}/inputs`,200);
    if(!validRunInputs(data) || data.run_id!==runId || projectPath(data.scope)!==path)
      throw new WorkbenchError('invalid_workbench_response');
    const snapshot=data.snapshot;
    const files=branchFiles(snapshot).map((file,i)=>({
      ...file,runId,snapshotId:snapshot.id,sha256:snapshot.files[i]!.sha256,mediaType:snapshot.files[i]!.media_type,
    }));
    return {id:snapshot.id,files};
  }

  private async loadInputs(runId:unknown):Promise<HarnessInput[]> {
    if(typeof runId!=='string'||!uuid.test(runId)) throw new WorkbenchError('invalid_workbench_input');
    const location=this.runs.get(runId);
    if(!location) throw new WorkbenchError('invalid_workbench_input');
    return (await this.readInputSnapshot(projectPath(location.target),runId)).files;
  }

  // Resolve again at the user gesture. The renderer can select a known file,
  // never a download URL, storage key or another Run's snapshot.
  private async resolveFile(runId:unknown,id:string,input:unknown) {
    const files=input===undefined ? await this.loadArtifacts(runId) : await this.loadInputs(runId);
    const file=files.find(item=>item.id===id);
    if(!file) throw new WorkbenchError('history_not_found');
    const location=this.runs.get(file.runId);
    if(!location) throw new WorkbenchError('history_not_found');
    const path=projectPath(location.target);
    if('snapshotId' in file) {
      if(!isDeepStrictEqual(input,{snapshotId:file.snapshotId,sha256:file.sha256})) throw new WorkbenchError('history_not_found');
      return {file,url:`${path}/runs/${file.runId}/inputs/${file.id}/content`};
    }
    return {file,url:`${path}/artifacts/${file.id}/content`};
  }

  artifacts(runId: unknown) {
    return this.result(async () => ({ artifacts: await this.loadArtifacts(runId) }));
  }

  private async loadArtifacts(runId: unknown): Promise<HarnessArtifact[]> {
    if (typeof runId !== 'string' || !uuid.test(runId)) throw new WorkbenchError('invalid_workbench_input');
    const location = this.runs.get(runId);
    if (!location) throw new WorkbenchError('invalid_workbench_input');
    const { target } = location;
    const response = await this.request(`${projectPath(target)}/runs/${runId}/artifacts`, 200);
    if (!Array.isArray(response.artifacts) || response.artifacts.length > 100) throw new WorkbenchError('invalid_workbench_response');
    const artifacts = response.artifacts.map(value => {
      const raw = object(value), scope = object(raw.scope), owner = object(raw.owner), file = object(raw.file);
      if (scope.organization_id !== target.organization_id || scope.project_id !== target.project_id || owner.run_id !== runId
        || owner.kind !== 'agent_attempt' || raw.state !== 'ready' || !validFileLabel(raw.display_name) || typeof file.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(file.sha256)
        || typeof file.size_bytes !== 'number' || !Number.isSafeInteger(file.size_bytes) || file.size_bytes < 0 || file.size_bytes > maxFileBytes
        || typeof file.media_type !== 'string' || file.media_type.length > 255
        || typeof raw.published_at !== 'string' || !Number.isFinite(Date.parse(raw.published_at))) throw new WorkbenchError('invalid_workbench_response');
      identifier(file.file_object_id);
      return { id: identifier(raw.id), name: raw.display_name, sizeBytes: file.size_bytes, sha256: file.sha256,
        mediaType: file.media_type, runId, attemptId: identifier(owner.attempt_id), publishedAt: raw.published_at };
    });
    if (new Set(artifacts.map(item => item.id)).size !== artifacts.length) throw new WorkbenchError('invalid_workbench_response');
    return artifacts;
  }

  private fileContent(path: string, sha256: string, signal: AbortSignal, timeout: number) {
    return (offset: number) => this.response(path, offset ? 206 : 200, offset ? {
      headers: { range: 'bytes=' + offset + '-', 'if-range': '"' + sha256 + '"' },
    } : undefined, signal, timeout);
  }

  previewArtifact(runId: unknown, artifactId: unknown, sha256: unknown, page: unknown,
    render: (bytes: Uint8Array<ArrayBuffer>, format: Format, page: number, signal: AbortSignal) => Promise<Preview>, input?:unknown) {
    return this.result(async () => {
      if (typeof artifactId !== 'string' || !uuid.test(artifactId) || typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256)
        || typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || page > 10000) throw new WorkbenchError('invalid_workbench_input');
      if (this.downloading) throw new WorkbenchError('file_selection_busy');
      this.downloading = true;
      try {
        const {file,url}=await this.resolveFile(runId,artifactId,input);
        if (file.sha256 !== sha256) throw new WorkbenchError('history_not_found');
        const format = previewFormat(file.name);
        if (!format || file.sizeBytes > previewLimit(format)) throw new WorkbenchError('preview_unsupported');
        const bytes = new Uint8Array(file.sizeBytes);
        let offset = 0;
        const signal = AbortSignal.any([this.signal.signal, AbortSignal.timeout(45_000)]);
        await verifiedContent(file, this.fileContent(url, file.sha256, signal, 45_000), signal, async part => {
          bytes.set(part, offset);
          offset += part.length;
        });
        const preview = await render(bytes, format, page, signal);
        return { preview };
      } finally { this.downloading = false; }
    });
  }

  saveArtifact(runId: unknown, artifactId: unknown, picker: (name: string, isInput: boolean) => Promise<string | undefined>, reference: unknown) {
    return this.result(async () => {
      if (typeof artifactId !== 'string' || !uuid.test(artifactId) || !reference || typeof reference !== 'object'
        || !('sha256' in reference) || typeof reference.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(reference.sha256)) {
        throw new WorkbenchError('invalid_workbench_input');
      }
      if (this.downloading) throw new WorkbenchError('file_selection_busy');
      this.downloading = true;
      try {
        const input = 'snapshotId' in reference ? reference : undefined;
        const {file:artifact,url}=await this.resolveFile(runId,artifactId,input);
        if ('attemptId' in artifact && !isDeepStrictEqual(reference, {
          attemptId:artifact.attemptId, sha256:artifact.sha256, name:artifact.name,
        })) throw new WorkbenchError('history_not_found');
        const destination = await picker(artifact.name, 'snapshotId' in artifact);
        if (!destination) return { saved: false };
        const signal = AbortSignal.any([this.signal.signal, AbortSignal.timeout(120_000)]);
        await saveVerifiedDownload(destination, artifact, this.fileContent(url, artifact.sha256, signal, 120_000), signal);
        return { saved: true };
      } finally { this.downloading = false; }
    });
  }

  start(deploymentId: unknown, input: unknown, key: unknown, handles: unknown = [], expectedSession?: unknown, transfer: unknown = false, required:unknown=[], handoffSource?:unknown) {
    return this.result(async () => {
      if (typeof deploymentId !== 'string' || !uuid.test(deploymentId) || typeof input !== 'string'
        || !input.trim() || input.length > 16384 || typeof key !== 'string' || !idempotencyKey.test(key)
        || typeof transfer !== 'boolean' || !Array.isArray(handles) || (transfer && handles.length > 0) || handles.length > maxFiles || new Set(handles).size !== handles.length
        || handles.some(handle => typeof handle !== 'string' || !uuid.test(handle))) {
        throw new WorkbenchError('invalid_workbench_input');
      }
      if (handoffSource !== undefined && (typeof handoffSource !== 'string' || !uuid.test(handoffSource))) throw new WorkbenchError('invalid_workbench_input');
      if (!Array.isArray(required) || required.length>REQUIREMENTS.length || new Set(required).size!==required.length
        || required.some(name=>!REQUIREMENTS.includes(name))) throw new WorkbenchError('invalid_workbench_input');
      const requirements=REQUIREMENTS.filter(name=>required.includes(name));
      if (this.picking) throw new WorkbenchError('file_selection_busy');
      const accepted = this.acceptedSubmissions.get(key);
      if (accepted) {
        if (accepted.command.handoffSource !== handoffSource || accepted.command.requirements.join()!==requirements.join() || accepted.command.transfer !== transfer || accepted.command.input !== input || accepted.command.target.id !== deploymentId
          || (expectedSession !== undefined && accepted.command.target.session_id !== expectedSession)
          || JSON.stringify(accepted.command.handles) !== JSON.stringify(handles)) throw new WorkbenchError('idempotency_conflict');
        const receipt = await this.request(`${sessionPath(accepted.command.target)}/run-submissions:lookup`, 200,
          { headers: { 'idempotency-key': key } });
        if (receipt.run_id !== accepted.run.id || receipt.initial_state !== 'accepted') throw new WorkbenchError('invalid_workbench_response');
        for (const file of this.files.list()) if (accepted.command.handles.includes(file.handle)) this.files.remove(file.handle);
        this.submissions.delete(key);
        this.rememberRun(accepted.run.id, accepted.command.target, accepted.command.target.deployment_revision_id, key);
        return { run: accepted.run };
      }
      if ([...this.submissions.entries()].some(([otherKey, command]) => otherKey !== key
        && command.handles.some(handle => handles.includes(handle)))) throw new WorkbenchError('file_selection_busy');
      const previous = this.submissions.get(key);
      if (previous && (previous.handoffSource !== handoffSource || previous.requirements.join()!==requirements.join() || previous.transfer !== transfer || previous.input !== input || previous.target.id !== deploymentId
        || (expectedSession !== undefined && previous.target.session_id !== expectedSession) || JSON.stringify(previous.handles) !== JSON.stringify(handles))) {
        throw new WorkbenchError('idempotency_conflict');
      }
      if (previous?.sending) throw new WorkbenchError('business_unavailable');
      const target = previous?.target ?? this.resolveSession(deploymentId, expectedSession);
      if (!target || (expectedSession !== undefined && target.session_id !== expectedSession)) throw new WorkbenchError('deployment_changed');
      if (!previous && target.canSubmit === false) throw new WorkbenchError('deployment_changed');
      if (!previous && this.submissions.size >= maxRuns) throw new WorkbenchError('business_unavailable');
      if (!previous && handles.length && !target.canUpload) throw new WorkbenchError('files_unavailable');
      const branch = this.branches.get(target.session_id);
      if (!previous && branch?.handoffSource !== handoffSource) throw new WorkbenchError('handoff_changed');
      const snapshotId = transfer ? branch?.transferId : undefined;
      if (!previous && transfer && (!target.canUpload || !snapshotId)) throw new WorkbenchError('files_unavailable');
      const submission: Submission = previous ?? { target, input, transfer, requirements, ...(handoffSource ? { handoffSource } : {}), ...(snapshotId ? { snapshotId } : {}), sending: false, handles: [...handles],
        uploads: handles.map(handle => ({ file: this.files.get(handle, target.id + projectPath(target)), key: randomUUID() })), snapshotKey: randomUUID() };
      const cursor = this.cursor(target);
      const pending = cursor?.read();
      if (pending && (!previous?.attempted || pending.key !== key)) throw new WorkbenchError('submission_pending');
      const retry = !!previous?.attempted;
      this.submissions.set(key, submission);
      submission.sending = true;
      const path = sessionPath(target);
      const headers = { 'idempotency-key': key };
      try {
        let receipt: Record<string, unknown> | undefined;
        if (previous?.attempted) {
          try {
            receipt = await this.request(`${path}/run-submissions:lookup`, 200, { headers });
          } catch (error) {
            if (!(error instanceof WorkbenchError) || error.message !== 'receipt_not_found') throw error;
          }
        }
        if (!receipt) {
          if (submission.uploads.length && !submission.snapshotId) await this.prepareInputs(submission);
          receipt = await jsonResponse(await this.response(`${path}/runs`, 202, {
            method: 'POST',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({
              configuration_revision_id: target.configuration_revision_id,
              deployment_revision_id: target.deployment_revision_id,
              input_snapshot_id: submission.snapshotId ?? target.input_snapshot_id,
              budget_policy_id: target.budget_policy_id,
              prompt: input,
              ...(submission.handoffSource ? { handoff_source_run_id: submission.handoffSource } : {}),
              required_capabilities: requirements,
            }),
          }, undefined, undefined, () => {
            // Only after login and version negotiation, immediately before the first possible dispatch.
            if (!pending) cursor?.reserve(key);
            else if (cursor?.read()?.ticket !== pending.ticket) throw new WorkbenchError('submission_changed');
            submission.attempted = true;
          }));
        }
        if (receipt.initial_state !== 'accepted') throw new WorkbenchError('invalid_workbench_response');
        const id = identifier(receipt.run_id);
        this.signal.signal.throwIfAborted();
        const run: HarnessRun = { id, deploymentId, state: 'accepted' };
        if (branch && submission.handoffSource) delete branch.handoffSource;
        this.acceptedSubmissions.set(key, { command: submission, run });
        if (this.acceptedSubmissions.size > maxRuns) this.acceptedSubmissions.delete(this.acceptedSubmissions.keys().next().value!);
        // Keep the confirmed receipt recoverable even if local cleanup fails.
        for (const handle of submission.handles) this.files.remove(handle);
        this.submissions.delete(key);
        this.rememberRun(id, target, target.deployment_revision_id, key);
        return { run };
      } catch (error) {
        if (error instanceof WorkbenchError && error.message === 'organization_rate_limited') {
          // Admission rejected this request before dispatch. A limited lookup
          // says nothing about an earlier POST whose response was lost.
          if (!retry) {
            if (submission.attempted) cursor?.release(key);
            submission.attempted = false;
            if (!submission.uploads.length) this.submissions.delete(key);
          }
          throw error;
        }
        if (error instanceof WorkbenchError && [
          'handoff_changed', 'idempotency_conflict', 'access_denied', 'deployment_changed', 'invalid_workbench_input',
          'budget_exceeded', 'quota_exceeded', 'deployment_draining', 'platform_draining', 'capability_unsupported', 'upload_expired', 'upload_integrity_failed',
          'files_unavailable', 'file_read_failed', 'file_selection_changed', 'submission_pending', 'submission_storage_unavailable',
          'submission_changed', 'version_incompatible', 'platform_changed',
        ].includes(error.message)) {
          this.submissions.delete(key);
          // A failed lookup cannot disprove acceptance of an earlier attempt.
          if (submission.attempted && !retry) cursor?.release(key);
        }
        throw error;
      } finally {
        submission.sending = false;
      }
    });
  }

  private acknowledge(location: RunLocation) {
    if (!location.receiptKey || this.signal.signal.aborted) return;
    try {
      this.cursor(location.target)?.release(location.receiptKey);
      delete location.receiptKey;
    } catch {
      // A failed cleanup leaves the same run discoverable. Never obscure a valid reply.
    }
  }

  recoverSubmission(deploymentId: unknown, ticket: unknown, discard: unknown, confirm: () => Promise<boolean>, draftKey?: unknown):
    Promise<WorkspaceResult<SubmissionRecovery>> {
    return this.result(async (): Promise<SubmissionRecovery> => {
      // A live, locked composer knows its command key before the directory
      // has refreshed. It can query that command only, never dismiss it.
      const live = ticket === null;
      if (typeof deploymentId !== 'string' || (live ? discard !== false || draftKey === undefined
        : typeof ticket !== 'string' || !uuid.test(ticket))
        || typeof discard !== 'boolean' || (draftKey !== undefined && (typeof draftKey !== 'string' || !uuid.test(draftKey)))) {
        throw new WorkbenchError('invalid_workbench_input');
      }
      const target = this.targets.get(deploymentId);
      if (!target) throw new WorkbenchError('deployment_changed');
      const cursor = this.cursor(target);
      const record = cursor?.read();
      if (!cursor || !record || (live ? record.key !== draftKey : record.ticket !== ticket)) {
        throw new WorkbenchError('submission_changed');
      }
      const prior = { ...target, session_id: record.session, deployment_revision_id: record.revision };
      const check = () => {
        this.signal.signal.throwIfAborted();
        const current = this.targets.get(deploymentId);
        if (!current || projectPath(current) !== projectPath(prior) || cursor.read()?.ticket !== record.ticket
          || this.submissions.get(record.key)?.sending) throw new WorkbenchError('submission_changed');
      };
      const lookup = async () => {
        await this.negotiate(true);
        check();
        try {
          return await this.request(sessionPath(prior) + '/run-submissions:lookup', 200,
            { headers: { 'idempotency-key': record.key } });
        } catch (error) {
          if (!(error instanceof WorkbenchError) || error.message !== 'receipt_not_found') throw error;
          check();
          return undefined;
        }
      };
      let receipt = await lookup();
      if (!receipt) {
        if (!discard || !await confirm()) return { missing: true };
        // The original command may commit while the native confirmation is open.
        receipt = await lookup();
        if (!receipt) {
          check();
          cursor.release(record.key);
          this.submissions.delete(record.key);
          return { dismissed: true };
        }
      }
      const id = identifier(receipt.run_id);
      identifier(receipt.command_id);
      const acceptedAt = usageTime(receipt.accepted_at);
      if (!acceptedAt || receipt.initial_state !== 'accepted') throw new WorkbenchError('invalid_workbench_response');
      const snapshot = await this.request(projectPath(prior) + '/runs/' + id + '?include_prompt=true', 200);
      const run = this.snapshotRun(id, { target: prior, deploymentRevisionId: record.revision }, snapshot);
      check();
      this.rememberRun(id, prior, record.revision, record.key);
      this.submissions.delete(record.key);
      const branch = this.branches.get(record.session);
      if (branch?.target.id === deploymentId) delete branch.handoffSource;
      // A restored window has no draft key. Never infer ownership from the prompt preview.
      const matchesDraft = draftKey === record.key;
      if (matchesDraft && this.selectionScope === prior.id + projectPath(prior)) this.files.clear();
      return {
        item: { id, sessionId: record.session, state: run.state, acceptedAt, promptPreview: run.prompt?.slice(0, 200) ?? '' },
        ...(matchesDraft ? { matchesDraft: true as const } : {}),
      };
    });
  }

  private snapshotRun(runId: string, location: RunLocation, snapshot: Record<string, unknown>): HarnessRun {
    const { target } = location;
    const raw = object(snapshot.run);
    const scope = object(raw.scope);
    const state = HARNESS_RUN_STATES.find(candidate => candidate === raw.state);
    if (raw.id !== runId || raw.session_id !== target.session_id
      || raw.deployment_revision_id !== location.deploymentRevisionId
      || scope.organization_id !== target.organization_id || scope.project_id !== target.project_id || !state
      || !Number.isSafeInteger(raw.revision) || Number(raw.revision) < 1) {
      throw new WorkbenchError('invalid_workbench_response');
    }
    const revision = Number(raw.revision);
    const run: HarnessRun = { id: runId, deploymentId: target.id, state, revision };
    if(snapshot.history_removed!==undefined&&snapshot.history_removed!==true) throw new WorkbenchError('invalid_workbench_response');
    if(snapshot.history_removed===true||location.historyRemoved) {
      if(!['succeeded','failed','cancelled'].includes(state)) throw new WorkbenchError('invalid_workbench_response');
      location.historyRemoved=true;
      delete location.rerun;
      delete location.successorId;
      delete location.reply;
      delete location.textRead;
      location.snapshot={revision,state,canRerun:false};
      run.historyRemoved=true;
      run.prompt='〔运行历史已清理〕';
      run.message='原指令和回复已清理，执行状态与用量记录保留。';
      return run;
    }
    if (snapshot.continuation_refusal !== undefined) {
      if (state !== 'failed' || raw.native_session != null) throw new WorkbenchError('invalid_workbench_response');
      run.message = refusalMessage(snapshot.continuation_refusal);
      run.failureHint = 'continuation';
    }
    if (raw.workspace_id !== undefined || snapshot.execution !== undefined || raw.native_session != null) {
      run.identity = runIdentity(raw, snapshot.execution);
    }
    if (raw.configuration_sha256 !== undefined || raw.configuration_summary !== undefined) {
      if (typeof raw.configuration_sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(raw.configuration_sha256)) {
        throw new WorkbenchError('invalid_workbench_response');
      }
      run.configuration = { revisionId: identifier(raw.configuration_revision_id),
        deploymentRevisionId: location.deploymentRevisionId, sha256: raw.configuration_sha256 };
      if (raw.configuration_summary !== undefined) {
        const settings = object(raw.configuration_summary);
        if (Object.keys(settings).some(k => !['model','skills','memory_policy','tool_policy','mcp'].includes(k))) {
          throw new WorkbenchError('invalid_workbench_response');
        }
        run.configuration.summary = configurationSettings(settings);
      }
    }
    if (snapshot.recovery !== undefined) {
      const info = object(snapshot.recovery);
      const category = RECOVERY_CATEGORIES.find(name=>name===info.category);
      const lastEventAt = usageTime(info.last_event_at);
      if (typeof info.can_rerun!=='boolean' || (info.last_event_at!==undefined && !lastEventAt)
        || (info.category!==undefined && !category) || (!!category !== ['failed','reconciling'].includes(state))
        || ((category==='uncertain') !== (state==='reconciling'))
        || (info.can_rerun && (state!=='failed' || category==='continuation' || info.next_run_id!==undefined))) {
        throw new WorkbenchError('invalid_workbench_response');
      }
      run.recovery = {canRerun:info.can_rerun,...(category && {category}),...(lastEventAt && {lastEventAt}),
        ...(info.previous_run_id!==undefined && {previousRunId:identifier(info.previous_run_id)}),
        ...(info.next_run_id!==undefined && {nextRunId:identifier(info.next_run_id)})};
      // The original failed Run keeps its revision when its one successor is created.
      // An earlier GET can therefore arrive with the same revision after acceptance.
      if (run.recovery.nextRunId) {
        if (run.recovery.nextRunId === runId || (location.successorId && location.successorId !== run.recovery.nextRunId))
          throw new WorkbenchError('invalid_workbench_response');
        location.successorId=run.recovery.nextRunId;
      } else if (location.successorId && run.recovery.canRerun) {
        run.recovery.nextRunId=location.successorId;
        run.recovery.canRerun=false;
      } else if (location.rerun?.revision===revision && !location.successorId) {
        run.recovery.rerunUnconfirmed=true;
        if (location.rerun.sending) run.recovery.canRerun=false;
      }
    }
    if (snapshot.activity !== undefined) restoreActivity(run, snapshot.activity);
    // Concurrent detail readers must not replace a newer revision with an older response.
    if (!location.snapshot || revision >= location.snapshot.revision) location.snapshot = { revision, state, canRerun:run.recovery?.canRerun===true };
    if (['succeeded', 'failed', 'cancelled'].includes(state)) {
      for (const [key, command] of this.stops) if (command.runId === runId) this.stops.delete(key);
    }
    if (snapshot.prompt !== undefined) {
      if (typeof snapshot.prompt !== 'string' || snapshot.prompt.length > 131072
        || [...snapshot.prompt].length > 65536) throw new WorkbenchError('invalid_workbench_response');
      run.prompt = snapshot.prompt;
    }
    return run;
  }

  runDiagnostic(input:unknown,picker:(name:string)=>Promise<string|undefined>):Promise<WorkspaceResult<DiagnosticResult>> {
    const id=input && typeof input==='object' && 'runId' in input ? input.runId : undefined;
    return this.taskResult<DiagnosticResult>(id,async()=>{
      const request=object(input);
      const {action,runId,ticket}=request;
      if (typeof runId!=='string'||!uuid.test(runId)||
        !(action==='preview' ? Object.keys(request).length===2 :
          (action==='save'||action==='discard')&&Object.keys(request).length===3&&typeof ticket==='string'&&uuid.test(ticket)))
        throw new WorkbenchError('invalid_workbench_input');
      const stale=()=>new WorkbenchError('diagnostic_expired');
      const entry=this.diagnostics.get(runId);
      if (action==='discard') {
        if (entry?.preview.ticket===ticket) this.diagnostics.delete(runId);
        return {saved:false};
      }
      if (this.downloading) throw new WorkbenchError('file_selection_busy');
      const location=this.runs.get(runId);
      if (!location) throw stale();
      const bind=(item:RunLocation)=>JSON.stringify([projectPath(item.target),item.target.id,item.target.session_id,
        item.deploymentRevisionId,item.target.harness]);
      const binding=bind(location);
      const path=projectPath(location.target)+'/runs/'+runId;
      const load=async(detail:boolean)=>{
        // The normal detail projection also includes recovery and tool outcomes.
        // Authorization checks need only the smaller base snapshot.
        const snapshot=await this.request(path+(detail?'?include_prompt=true':''),200);
        const current=this.runs.get(runId);
        if (!current || bind(current)!==binding) throw stale();
        const run=this.snapshotRun(runId,{...current},snapshot);
        if (current.snapshot && current.snapshot.revision>run.revision!) throw stale();
        // Retention can remove activity or history without advancing the Run revision.
        const prunedThrough=configurationNumber(snapshot.events_pruned_through??0,0);
        return {run,prunedThrough,historyRemoved:!!run.historyRemoved,hasActivity:!run.historyRemoved&&snapshot.activity!==undefined};
      };
      this.downloading=true;
      try {
        if (action==='preview') {
          this.diagnostics.delete(runId);
          const {run,hasActivity,prunedThrough,historyRemoved}=await load(true);
          const preview=diagnosticPreview(run,location.target.harness,this.build,hasActivity);
          if (this.diagnostics.size>=2) this.diagnostics.delete(this.diagnostics.keys().next().value!);
          this.diagnostics.set(runId,{preview,binding,revision:run.revision!,prunedThrough,historyRemoved,expires:Date.now()+300_000});
          return {preview};
        }
        if (!entry||entry.preview.ticket!==ticket||entry.binding!==binding) throw stale();
        const authorize=async()=>{
          const {run,prunedThrough,historyRemoved}=await load(false);
          if (this.diagnostics.get(runId)!==entry || Date.now()>=entry.expires || run.revision!==entry.revision
            || prunedThrough!==entry.prunedThrough || historyRemoved!==entry.historyRemoved) throw stale();
        };
        await authorize();
        const destination=await picker('harniqo-diagnostic-'+entry.preview.sha256.slice(0,12)+'.json');
        // Cancel keeps the preview visible only if the same data is still authorized.
        await authorize();
        if (!destination) return {saved:false};
        if (!/\.json$/i.test(destination)) throw new FileInputError('invalid_file_name');
        this.diagnostics.delete(runId);
        const bytes=Buffer.from(entry.preview.json,'utf8');
        await saveVerifiedDownload(destination,{sha256:entry.preview.sha256,sizeBytes:bytes.length},
          async()=>new Response(bytes),this.signal.signal);
        return {saved:true};
      } catch (error) {
        if (entry && entry.preview.ticket===ticket && this.diagnostics.get(runId)===entry) this.diagnostics.delete(runId);
        throw error;
      } finally {this.downloading=false;}
    });
  }

  read(runId: unknown, projection?: unknown) {
    return this.taskResult(runId, async () => {
      if (typeof runId !== 'string' || !uuid.test(runId) || (projection !== undefined && projection !== 'identity')) {
        throw new WorkbenchError('invalid_workbench_input');
      }
      const location = this.runs.get(runId);
      if (!location) throw new WorkbenchError('invalid_workbench_input');
      const { target } = location;
      const path = `${projectPath(target)}/runs/${runId}`;
      const snapshot = await this.request(`${path}?include_prompt=true`, 200);
      const run = this.snapshotRun(runId, location, snapshot);
      if (projection === 'identity') {
        const { id, deploymentId, state, identity } = run;
        const summary: HarnessRun = { id, deploymentId, state, ...(identity && { identity }) };
        return { run: summary };
      }
      const { state, revision } = run;
      if (state === 'succeeded'&&!run.historyRemoved) {
        const last = snapshot.last_seq;
        if (typeof last !== 'number' || !Number.isSafeInteger(last) || last < 1) {
          throw new WorkbenchError('invalid_workbench_response');
        }
        const reply = await this.readReply(path, runId, last, revision!, location);
        run.revision = reply.revision;
        if (reply.text) run.reply = reply.text;
        else run.message = '本次运行已结束，服务器未记录文本回复。';
      }
      this.acknowledge(location);
      return { run };
    });
  }

  /** A renderer can own at most two readers (the selected Run and its background submission).
   * Each pull is backpressured by IPC; only this process owns credentials, cursors and sockets. */
  follow(runId: unknown, key: unknown): Promise<WorkspaceResult<{ run: HarnessRun }>> {
    return this.result(async () => {
      if (typeof runId !== 'string' || typeof key !== 'string' || !uuid.test(key)) throw new WorkbenchError('invalid_workbench_input');
      const location = this.runs.get(runId);
      if (!location) throw new WorkbenchError('invalid_workbench_input');
      let follow = this.follows.get(key);
      if (!follow) {
        if (this.follows.size >= 2) throw new WorkbenchError('invalid_workbench_input');
        this.terminalReaders.delete(key);
        follow = { runId, after: 0, controller: new AbortController(), busy: false, recent: new Map() };
        this.follows.set(key, follow);
      }
      if (follow.runId !== runId || follow.busy) throw new WorkbenchError('invalid_workbench_input');
      const path = `${projectPath(location.target)}/runs/${runId}`;
      follow.busy = true;
      try {
        const run = await this.nextUpdate(path, location, follow);
        follow.controller.signal.throwIfAborted();
        delete follow.reconnecting;
        this.acknowledge(location);
        if (['succeeded', 'failed', 'cancelled'].includes(run.state)) {
          this.unfollow(key);
          this.terminalReaders.set(key, runId);
          if (this.terminalReaders.size > 2) this.terminalReaders.delete(this.terminalReaders.keys().next().value!);
        }
        return { run: { ...run } };
      } catch (error) {
        if (follow.frames) {
          await follow.frames.return(undefined);
          delete follow.frames;
        }
        if (error instanceof WorkbenchError && error.message !== 'business_unavailable') {
          if (this.follows.get(key) === follow) this.unfollow(key);
        } else if (follow.run) follow.reconnecting = true;
        throw error;
      } finally {
        follow.busy = false;
      }
    });
  }

  unfollow(key: unknown): void {
    if (typeof key !== 'string') return;
    this.terminalReaders.delete(key);
    const follow = this.follows.get(key);
    if (!follow) return;
    this.follows.delete(key);
    follow.controller.abort();
    void follow.frames?.return(undefined).catch(() => {});
  }

  private async nextUpdate(path: string, location: RunLocation, follow: Follow): Promise<HarnessRun> {
    const signal = follow.controller.signal;
    for (;;) {
      signal.throwIfAborted();
      if (!follow.run || follow.resyncMinSeq !== undefined) {
        const snapshot = await this.request(`${path}?include_prompt=true&include_output=true`, 200, undefined, signal);
        // A snapshot must cover the observed gap or advance past an expired
        // cursor. Otherwise reconnecting would request the same missing range.
        const last = snapshot.last_seq;
        const minimum = Math.max(1, follow.after, follow.resyncMinSeq ?? 0, follow.replayThrough ?? 0);
        if (typeof last !== 'number' || !Number.isSafeInteger(last) || last < minimum) {
          throw new WorkbenchError('invalid_workbench_response');
        }
        const run = this.snapshotRun(follow.runId, location, snapshot);
        if (run.revision! < (follow.run?.revision ?? 1)) throw new WorkbenchError('invalid_workbench_response');
        if(run.historyRemoved) {
          follow.run=run;
          return run;
        }
        if (snapshot.output !== undefined) {
          const output = object(snapshot.output);
          if (output.through_seq !== last || typeof output.text !== 'string') {
            throw new WorkbenchError('invalid_workbench_response');
          }
          follow.replyCharacters = characterCount(output.text, maxReplyLength);
          run.reply = output.text;
          follow.after = last;
          follow.fromOutput = true;
          delete follow.replayThrough;
          follow.recent.clear();
        } else if (follow.resyncMinSeq !== undefined) {
          // Active runs have no durable output yet. Rebuild only from a complete
          // retained prefix, never replace a verified snapshot with a partial one.
          if (follow.fromOutput || follow.rebuilt || ['succeeded','failed','cancelled'].includes(run.state)
            || (snapshot.events_pruned_through ?? 0) !== 0) throw new WorkbenchError('invalid_workbench_response');
          follow.rebuilt = true;
          follow.replayThrough = last;
          follow.after = 0;
          follow.replyCharacters = 0;
          follow.recent.clear();
          follow.run = run;
          delete follow.resyncMinSeq;
          continue;
        } else if (run.state === 'succeeded') {
          // Older completed Runs can have only retained event pages. Keep page progress across failed pulls.
          follow.legacy ??= { target: location.target, deploymentRevisionId: location.deploymentRevisionId };
          const reply = await this.readReply(path, follow.runId, last, run.revision!, follow.legacy, signal);
          run.reply = reply.text;
          run.revision = reply.revision;
        }
        if (run.state === 'succeeded' && !run.reply) run.message = '本次运行已结束，服务器未记录文本回复。';
        if (!follow.fromOutput && !['succeeded','failed','cancelled'].includes(run.state)) follow.replayThrough = last;
        delete follow.resyncMinSeq;
        follow.run = run;
        return run;
      }
      if (!follow.frames) {
        const lifetime = Math.max(1, Math.min(2_147_483_647, this.expiry - Date.now()));
        const connection = AbortSignal.any([signal, this.signal.signal, AbortSignal.timeout(lifetime)]);
        const handshake = new AbortController();
        const timer = setTimeout(() => handshake.abort(), 8000);
        try {
          const headers = { accept: 'text/event-stream', 'last-event-id': String(follow.after) };
          const response = await this.response(`${path}/stream?after=${follow.after}`, 200, { headers }, AbortSignal.any([connection, handshake.signal]), lifetime);
          follow.frames = runStreamFrames(response, connection);
        } catch (error) {
          if (!(error instanceof WorkbenchError) || error.message !== 'cursor_expired') throw error;
          follow.resyncMinSeq = follow.after + 1;
          continue;
        } finally {
          clearTimeout(timer);
        }
      }
      const batch = await follow.frames.next();
      if (batch.done) throw new WorkbenchError('business_unavailable');
      // A waiting run can stay idle indefinitely. Clear the renderer's
      // offline state once the resumed stream catches up and sends a heartbeat.
      let changed = !!follow.reconnecting && batch.value.length === 0;
      for (const frame of batch.value) {
        const { seq, envelope } = frame;
        const eventId = identifier(envelope.event_id);
        if (seq !== envelope.seq || envelope.run_id !== follow.runId || (envelope.platform === undefined) === (envelope.source === undefined)) {
          throw new WorkbenchError('invalid_workbench_response');
        }
        if (seq <= follow.after) {
          if (follow.recent.has(seq) && follow.recent.get(seq) !== eventId) throw new WorkbenchError('invalid_workbench_response');
          continue;
        }
        if ([...follow.recent.values()].includes(eventId)) throw new WorkbenchError('invalid_workbench_response');
        if (seq !== follow.after + 1) {
          await follow.frames.return(undefined);
          delete follow.frames;
          follow.resyncMinSeq = seq;
          break;
        }
        const visible = envelope.platform !== undefined
          ? this.applyStatus(follow.run, location, envelope.platform)
          : this.applySource(follow.run, location.target, envelope.source, follow);
        changed ||= visible;
        follow.after = seq;
        if (follow.recent.size >= 128) follow.recent.delete(follow.recent.keys().next().value!);
        follow.recent.set(seq, eventId);
      }
      if (follow.replayThrough !== undefined) {
        if (follow.after < follow.replayThrough) continue;
        delete follow.replayThrough;
        // The renderer has not seen a repaired snapshot yet. Surface even a
        // status-only change, since a waiting Run may not send another event.
        changed ||= !!(follow.rebuilt || follow.run.activeTools?.length || follow.run.activeChildren?.length || follow.run.generating
          || follow.run.children?.length || follow.run.tools?.length);
        delete follow.rebuilt;
      }
      if (changed && follow.resyncMinSeq === undefined) {
        if (follow.run.state === 'succeeded' && !follow.run.reply) follow.run.message = '本次运行已结束，服务器未记录文本回复。';
        return follow.run;
      }
    }
  }

  private applyStatus(run: HarnessRun, location: RunLocation, event: unknown): boolean {
    const platform = object(event);
    const payload = object(platform.payload);
    const state = HARNESS_RUN_STATES.find(candidate => candidate === payload.state);
    const revision = payload.run_revision;
    if (platform.type !== 'run.status_changed' || !state || typeof revision !== 'number' || !Number.isSafeInteger(revision)
      || revision < 1 || (revision === run.revision && state !== run.state)) {
      throw new WorkbenchError('invalid_workbench_response');
    }
    if (payload.activity_state !== undefined) {
      if (!['succeeded', 'failed', 'cancelled'].includes(state)) throw new WorkbenchError('invalid_workbench_response');
      if (revision >= run.revision!) run.activityState = activityState(payload.activity_state);
    }
    if (revision >= run.revision! && state === 'reconciling' && payload.reason === 'native_operation_unsupported') {
      run.message = unsupportedNativeMessage;
      if (revision === run.revision) return true;
    }
    if (revision > run.revision!) {
      if (state !== 'reconciling' && run.message === unsupportedNativeMessage) delete run.message;
      Object.assign(run, { revision, state });
      // Only the previous Run link survives a state change. A diagnosis and
      // its permission to execute are valid only for the original revision.
      const previousRunId = run.recovery?.previousRunId;
      if (previousRunId && !['failed','reconciling'].includes(state)) run.recovery = {previousRunId,canRerun:false};
      else delete run.recovery;
      if (state === 'failed') {
        const hint=NATIVE_FAILURES.find(code=>code===payload.reason);
        if (hint) run.failureHint=hint;
      }
      if (state === 'failed' && (payload.reason === 'native_session_binding_changed' || payload.reason === 'native_session_unavailable')) {
        run.message = refusalMessage(payload.reason);
        run.failureHint = 'continuation';
      }
      if (!location.snapshot || revision >= location.snapshot.revision) location.snapshot = { revision, state };
      if (['succeeded', 'failed', 'cancelled'].includes(state)) {
        delete run.preview;
        delete run.generating;
        delete run.activeTools;
        delete run.activeChildren;
        delete run.trackingLimited;
        for (const [key, command] of this.stops) if (command.runId === run.id) this.stops.delete(key);
      }
      return true;
    }
    return false;
  }

  private applySource(run: HarnessRun, target: Target, event: unknown, follow: Follow): boolean {
    const source = object(event);
    const scope = object(source.scope);
    if (source.run_id !== run.id || scope.organization_id !== target.organization_id || scope.project_id !== target.project_id) {
      throw new WorkbenchError('invalid_workbench_response');
    }
    if (source.type === 'tool.started') {
      const start = toolStart(object(source.payload));
      const active = run.activeTools ?? [];
      if (active.some(tool => tool.callId === start.callId)) return false;
      delete run.generating;
      if (active.length >= maxActiveCalls) run.trackingLimited = true;
      else run.activeTools = [...active, start];
      return true;
    }
    if (source.type === 'subtask.updated') {
      const child = childUpdate(object(source.payload));
      delete run.generating;
      const active = (run.activeChildren ?? []).filter(id => id !== child.id);
      if (child.status === 'started') {
        if (active.length >= maxActiveCalls) run.trackingLimited = true;
        else active.push(child.id);
      } else {
        run.children = [...(run.children ?? []).slice(1 - maxVisibleTools), child];
      }
      run.activeChildren = active;
      return true;
    }
    if (source.type === 'tool.completed') {
      const tool = toolSummary(source.payload);
      delete run.generating;
      if (run.activeTools) run.activeTools = run.activeTools.filter(entry => entry.callId !== tool.callId);
      if ((run.tools?.length ?? 0) >= maxVisibleTools) run.hasEarlierTools = true;
      run.tools = [...(run.tools ?? []).slice(1 - maxVisibleTools), tool];
      return true;
    }
    if (source.type !== 'text.delta' && source.type !== 'text.preview_delta') return false;
    const payload = object(source.payload);
    identifier(payload.block_id);
    const { text } = payload;
    if (typeof text !== 'string') throw new WorkbenchError('invalid_workbench_response');
    const characters = deltaLength(text);
    if (source.type === 'text.preview_delta') {
      if (run.reply || ['succeeded', 'failed', 'cancelled'].includes(run.state)) return false;
      const preview = (run.preview ?? '') + text;
      run.preview = preview.length <= maxPreviewUnits ? preview : '…' + preview.slice(1 - maxPreviewUnits).replace(/^[\uDC00-\uDFFF]/u, '');
    } else {
      const total = (follow.replyCharacters ?? 0) + characters;
      if (total > maxReplyLength) throw new WorkbenchError('invalid_workbench_response');
      follow.replyCharacters = total;
      run.reply = (run.reply ?? '') + text;
      delete run.preview;
    }
    run.generating = true;
    return true;
  }

  rerun(runId:unknown, revision:unknown, key:unknown) {
    return this.result(async () => {
      if (typeof runId!=='string' || !uuid.test(runId) || typeof revision!=='number' || !Number.isSafeInteger(revision)
        || revision<1 || typeof key!=='string' || !idempotencyKey.test(key)) throw new WorkbenchError('invalid_workbench_input');
      const location=this.runs.get(runId);
      if (!location?.snapshot?.canRerun || location.snapshot.state!=='failed' || location.snapshot.revision!==revision
        || location.successorId || location.rerun?.sending) throw new WorkbenchError('task_changed');
      if (location.rerun && (location.rerun.key!==key || location.rerun.revision!==revision))
        throw new WorkbenchError('idempotency_conflict');
      const command = {revision,key,sending:true};
      location.rerun = command;
      try {
        const receipt=await this.request(`${projectPath(location.target)}/runs/${runId}/rerun`,202,{
          method:'POST',headers:{'content-type':'application/json','idempotency-key':key},
          body:JSON.stringify({expected_run_revision:revision,acknowledge_side_effects:true}),
        });
        const next=identifier(receipt.run_id);
        identifier(receipt.command_id);
        const acceptedAt=usageTime(receipt.accepted_at);
        if (receipt.initial_state!=='accepted' || runId===next || !acceptedAt
          || (location.successorId && location.successorId!==next)) throw new WorkbenchError('invalid_workbench_response');
        location.successorId=next;
        delete location.rerun;
        this.rememberRun(next,location.target,location.deploymentRevisionId);
        return {runId:next,acceptedAt};
      } catch (error) {
        if (error instanceof WorkbenchError && !['business_unavailable','invalid_workbench_response','sign_in_required'].includes(error.message))
          delete location.rerun;
        throw error;
      } finally {
        command.sending=false;
        // Require a new authorized source snapshot before any further POST.
        location.snapshot.canRerun=false;
      }
    });
  }

  stop(runId: unknown, revision: unknown, key: unknown, administratorReason?: unknown): Promise<WorkspaceResult<{ receipt: HarnessStopReceipt }>> {
    return this.result(async () => {
      if (typeof runId !== 'string' || !uuid.test(runId) || typeof revision !== 'number'
        || !Number.isSafeInteger(revision) || revision < 1 || typeof key !== 'string' || !idempotencyKey.test(key)) {
        throw new WorkbenchError('invalid_workbench_input');
      }
      if (administratorReason !== undefined && (typeof administratorReason !== 'string' || !administratorReason.trim()
        || [...administratorReason].length>240 || /[\p{Cc}\p{Cf}]/u.test(administratorReason))) {
        throw new WorkbenchError('invalid_workbench_input');
      }
      const previous = this.stops.get(key);
      if (previous && (previous.runId !== runId || previous.revision !== revision || previous.administratorReason !== administratorReason)) {
        throw new WorkbenchError('idempotency_conflict');
      }
      if (previous?.sending) throw new WorkbenchError('business_unavailable');
      const location = this.runs.get(runId);
      const target = previous?.target ?? location?.target;
      if (!target) throw new WorkbenchError('invalid_workbench_input');
      const authorized = this.targets.get(target.id);
      const task = this.taskRecords.find(record => record.item.id === runId && projectPath(record.target) === projectPath(target));
      const mayStop = task?.item.mayStop ?? (authorized?.canStop && projectPath(authorized) === projectPath(target));
      if (!mayStop || !!task?.item.sharedBy !== (administratorReason !== undefined) || (task?.item.sharedBy && !task.item.mayStop)) {
        throw new WorkbenchError('access_denied');
      }
      if (!previous && (!location?.snapshot || location.snapshot.revision !== revision)) {
        throw new WorkbenchError('stop_revision_changed');
      }
      if (!previous && location?.snapshot && ['succeeded', 'failed', 'cancelled'].includes(location.snapshot.state)) {
        throw new WorkbenchError('run_already_terminal');
      }
      if (!previous && this.stops.size >= maxRuns) throw new WorkbenchError('business_unavailable');
      const command = previous ?? { runId, revision, target, administratorReason, sending: false };
      this.stops.set(key, command);
      command.sending = true;
      try {
        const response = await this.request(`${projectPath(target)}/runs/${runId}/stop`, 202, {
          method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': key },
          body: JSON.stringify(administratorReason === undefined ? { reason: 'user_requested', expected_run_revision: revision }
            : { reason: 'administrator_requested', administrator_reason: administratorReason, expected_run_revision: revision }),
        });
        const state = (['stopping', 'reconciling', 'succeeded', 'failed', 'cancelled'] as const)
          .find(value => value === response.state);
        if (Object.keys(response).length !== 4 || response.run_id !== runId || !state
          || typeof response.stop_confirmed !== 'boolean'
          || (state === 'cancelled' && !response.stop_confirmed)
          || (['stopping', 'reconciling'].includes(state) && response.stop_confirmed)) {
          throw new WorkbenchError('invalid_workbench_response');
        }
        const receipt = { runId, commandId: identifier(response.command_id), state, stopConfirmed: response.stop_confirmed };
        this.stops.delete(key);
        return { receipt };
      } catch (error) {
        if (error instanceof WorkbenchError && ['invalid_workbench_input', 'access_denied',
          'idempotency_conflict', 'deployment_changed', 'stop_revision_changed'].includes(error.message)) {
          this.stops.delete(key);
          if (error.message === 'invalid_workbench_input') throw new WorkbenchError('stop_revision_changed');
        }
        throw error;
      } finally {
        command.sending = false;
      }
    });
  }

  private async readReply(path: string, runId: string, last: number, revision: number, location: RunLocation, signal?: AbortSignal) {
    if (location.reply && location.reply.last !== last) throw new WorkbenchError('invalid_workbench_response');
    const progress = location.reply ??= { last, after: 0, text: '', revision };
    progress.revision = Math.max(progress.revision, revision);
    if (progress.after < last) {
      location.textRead ??= this.readReplyPages(path, runId, progress, location, signal).finally(() => { delete location.textRead; });
      await location.textRead;
    }
    if(location.historyRemoved) throw new WorkbenchError('disposition_changed');
    return { text: progress.text, revision: progress.revision };
  }

  private async resyncReply(path: string, runId: string, progress: NonNullable<RunLocation['reply']>,
    location: RunLocation, signal: AbortSignal): Promise<void> {
    const snapshot = await this.request(`${path}?include_prompt=true&include_output=true`, 200, undefined, signal);
    const raw = object(snapshot.run);
    const scope = object(raw.scope);
    if(snapshot.history_removed===true) {
      this.snapshotRun(runId,location,snapshot);
      throw new WorkbenchError('disposition_changed');
    }
    const output = object(snapshot.output);
    const { target } = location;
    const last = snapshot.last_seq;
    if (raw.id !== runId || raw.session_id !== target.session_id || raw.state !== 'succeeded'
      || raw.deployment_revision_id !== location.deploymentRevisionId
      || scope.organization_id !== target.organization_id || scope.project_id !== target.project_id
      || !Number.isSafeInteger(raw.revision) || Number(raw.revision) < Math.max(progress.revision, location.snapshot?.revision ?? 1)
      || typeof last !== 'number' || !Number.isSafeInteger(last) || last < progress.last
      || Object.keys(output).length !== 2 || output.through_seq !== last
      || typeof output.text !== 'string') {
      throw new WorkbenchError('invalid_workbench_response');
    }
    characterCount(output.text, maxReplyLength);
    signal.throwIfAborted();
    this.signal.signal.throwIfAborted();
    // The snapshot replaces all previously assembled deltas. Mixing these two
    // sources would duplicate text when retention expires between event pages.
    Object.assign(progress, { last, after: last, text: output.text, revision: Number(raw.revision) });
    location.snapshot = { revision: Number(raw.revision), state: 'succeeded' };
  }

  private async readReplyPages(path: string, runId: string, progress: NonNullable<RunLocation['reply']>,
    location: RunLocation, signal?: AbortSignal): Promise<void> {
    const deadline = AbortSignal.any([AbortSignal.timeout(12_000), ...(signal ? [signal] : [])]);
    const { last } = progress;
    let characters = characterCount(progress.text, maxReplyLength);
    let pages = 0;
    while (progress.after < last) {
      deadline.throwIfAborted();
      if (last - progress.after > maxEventPages * eventPageSize || pages >= maxEventPages) {
        return this.resyncReply(path, runId, progress, location, deadline);
      }
      let { after, text } = progress;
      let result: Record<string, unknown>;
      try {
        result = await this.request(`${path}/events?after=${after}&limit=${eventPageSize}`, 200, undefined, deadline);
      } catch (error) {
        if (!(error instanceof WorkbenchError) || error.message !== 'cursor_expired') throw error;
        return this.resyncReply(path, runId, progress, location, deadline);
      }
      pages++;
      if (result.run_id !== runId || !Array.isArray(result.events) || !result.events.length || result.events.length > eventPageSize) {
        throw new WorkbenchError('invalid_workbench_response');
      }
      for (const item of result.events) {
        const event = object(item);
        if (event.run_id !== runId || event.seq !== ++after || after > last) {
          throw new WorkbenchError('invalid_workbench_response');
        }
        if (event.source === undefined) continue;
        const source = object(event.source);
        if (source.run_id !== runId) throw new WorkbenchError('invalid_workbench_response');
        if (source.type === 'text.delta') {
          const delta = object(source.payload).text;
          if (typeof delta !== 'string') throw new WorkbenchError('invalid_workbench_response');
          characters += deltaLength(delta);
          if (characters > maxReplyLength) throw new WorkbenchError('invalid_workbench_response');
          text += delta;
        }
      }
      if (result.next_after !== after || result.has_more !== (after < last)) {
        throw new WorkbenchError('invalid_workbench_response');
      }
      progress.after = after;
      progress.text = text;
    }
  }
}
