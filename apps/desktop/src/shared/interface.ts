import type { RolloutCommand, RolloutStatus, DeploymentLifecycle, RuntimeRelease, SessionCapabilities, RequiredCapability } from '@harniqo/client/runtime';
export type { RuntimeRelease, SessionCapabilities, RequiredCapability };
// A personal grant can satisfy missing consent, never a disabled installation
// or a release without MCP support. Existing grants stay revocable.
export function canAuthorizeMcp(info:SessionCapabilities) {
  return !!info.mcp?.length && !info.disabled_by_policy?.includes('mcp_tools')
    && info.release?.stage!=='incompatible' && info.release?.features.mcp_tools?.status==='supported';
}
export const REQUIREMENTS = ['new_session','tool_approval','files','strong_stop','clarification','native_resume','usage','workspace_memory','mcp_tools'] as const;

/** Read-only desktop metadata. */
export interface BuildInfo {
  readonly appId: 'org.harniqo.desktop';
  readonly appName: 'Harniqo';
  readonly version: string;
  readonly sourceCommit: string;
  readonly sourceDirty: boolean;
  readonly sourceInputHash: string;
}

export interface RuntimeInfo extends BuildInfo {
  readonly appVersion: string;
  readonly isPackaged: boolean;
  readonly updateChannel?: 'stable' | 'preview';
  readonly updateRecovery?: { readonly version: string; readonly stage: 'interrupted' | 'staged' };
  readonly packageFormat?: 'deb' | 'pkg' | 'msix';
  readonly platform: string;
  readonly arch: string;
  readonly electron: string;
  readonly chrome: string;
  readonly node: string;
  readonly rendererSecurity: {
    readonly sandboxed: boolean;
    readonly contextIsolated: boolean;
  };
}

export type MainRuntimeInfo = Omit<RuntimeInfo, 'rendererSecurity'>;

export type ExperimentAction =
  | {action:'availability';projectId:string;id:string;sha256:string}
  | {action:'candidateCosts';projectId:string;id:string;sha256:string;asOf:string}
  | {action:'reference';projectId:string;currentId:string;id:string;sha256:string}
  | {action:'exportExperiment';ledger?:boolean;withEvidence?:boolean;projectId:string;id:string;sha256:string;asOf:string}
  | {action:'exportTrace';projectId:string;id:string;sha256:string;asOf:string;ordinal:number;runId:string}
  | {action:'report';projectId:string;id:string}
  | {action:'trialRun';projectId:string;id:string;ordinal:number;runId:string;reportAsOf:string}
  | {action:'evidence';projectId:string;id:string;ordinal:number;verificationId:string}
  | {action:'exportEvidence';projectId:string;id:string;ordinal:number;verificationId:string;sha256:string}
  | {action:'reviews';projectId:string;id:string;ordinal:number;before:number|null}
  | {action:'review';projectId:string;id:string;key:string;body:import('@harniqo/client/runtime').TrialReviewDraft}
  | {action:'usage';projectId:string;id:string;after:number;reportAsOf?:string}
  | {action:'progress';projectId:string;id:string}
  | {action:'control';projectId:string;id:string;command:import('@harniqo/client/runtime').ExperimentCommand}
  | {action:'list';projectId:string;cursor:string|null}
  | {action:'read';projectId:string;id:string;sha256:string}
  | {action:'rerunPreview';projectId:string;id:string;sha256:string}
  | {action:'preview';projectId:string;draft:Omit<import('@harniqo/client/runtime').ExperimentDraft,'experiment_id'|'rerun_of'>}
  | {action:'confirm';projectId:string;sha256:string};
export type TrialExecution={
  run:HarnessRun;
  inputCheck:'matched'|'removed'|'restricted'|{files:{filename:string;size_bytes:number;sha256:string}[]};
  checkedGrades:('verification'|'judge')[];
};
export type ExperimentResult =
  | {availability:import('@harniqo/client/runtime').WorkspaceAvailability}
  | {costs:import('@harniqo/client/experiment-ledger').CandidateCosts[]}
  | {reference:{manifest:import('@harniqo/client/runtime').ExperimentManifest;report:import('@harniqo/client/runtime').ExperimentReport}}
  | TrialExecution
  | {report:import('@harniqo/client/runtime').ExperimentReport}
  | {evidence:import('@harniqo/client/runtime').VerificationEvidence;sha256:string}
  | {exported:boolean;folder?:string;archives?:number}
  | {reviews:import('@harniqo/client/runtime').TrialReviewPage}
  | {review:import('@harniqo/client/runtime').TrialReview}
  | {usage:import('@harniqo/client/runtime').ExperimentUsage}
  | {progress:import('@harniqo/client/runtime').ExperimentProgress}
  | {page:import('@harniqo/client/runtime').ExperimentPage}
  | {manifest:import('@harniqo/client/runtime').ExperimentManifest}
  | {experiment:import('@harniqo/client/runtime').Experiment};
export const EXPERIMENT_CHANNEL='harniqo:experiment';

export type DatasetAction =
  | {action:'projects';cursor:string|null}
  | {action:'list';projectId:string;cursor:string|null}
  | {action:'read';projectId:string;id:string}
  | {action:'preview';projectId:string;json:string}
  | {action:'publish';projectId:string;digest:string};
export type DatasetResult =
  | {directory:import('@harniqo/client/runtime').EvaluationProjects}
  | {page:import('@harniqo/client/runtime').DatasetPage}
  | {detail:import('@harniqo/client/runtime').DatasetDetail}
  | {preview:import('@harniqo/client/runtime').DatasetPreview}
  | {published:import('@harniqo/client/runtime').DatasetVersion};
export const DATASET_CHANNEL='harniqo:dataset';

export type ComparisonAction =
  | {action:'availability';id?:string;sha256:string}
  | {action:'presets';id?:string;cursor:string|null}
  | {action:'publish';id:string;rootId:string;name:string;previousId:string|null;key:string}
  | {action:'copyPreview';id:string;prompt:string;concurrency:number}
  | {action:'derive';id:string;kind:'copy'|'rerun';digest:string;key:string;ticket?:string}
  | {action:'rerunLookup';id:string;ticket:string}
  | {action:'export';id:string}
  | {action:'analysis';id:string;cursor:string|null}
  | {action:'review';id:string;body:import('@harniqo/client/runtime').ComparisonReviewDraft;key:string}
  | {action:'directory';cursor:string|null}
  | {action:'result';id:string;runId:string;before:number|null}
  | {action:'progress';id:string}
  | {action:'command';id:string;body:import('@harniqo/client/runtime').ComparisonCommand;key:string}
  | {action:'preview';draft:import('@harniqo/client/runtime').ComparisonDraft;handles:string[];presetId?:string}
  | {action:'save';digest:string;key:string;presetId?:string}
  | {action:'read';id:string}
  | {action:'list';cursor:string|null};
export type ComparisonResult =
  | {availability:import('@harniqo/client/runtime').WorkspaceAvailability}
  | {presets:import('@harniqo/client/runtime').ComparisonPresets}
  | {published:import('@harniqo/client/runtime').ComparisonPreset}
  | {exported:boolean}
  | {analysis:import('@harniqo/client/runtime').ComparisonAnalysis}
  | {receipt:import('@harniqo/client/runtime').ComparisonReview}
  | {directory:import('@harniqo/client/runtime').ComparisonDirectory}
  | {detail:import('@harniqo/client/runtime').ComparisonRun}
  | {progress:import('@harniqo/client/runtime').ComparisonProgress;rerunTicket?:string;rerunUnavailable?:true}
  | {rerunMissing:true}
  | {plan:import('@harniqo/client/runtime').ComparisonPlan}
  | {comparison:import('@harniqo/client/runtime').Comparison}
  | {page:import('@harniqo/client/runtime').ComparisonPage};
export const COMPARISON_CHANNEL='harniqo:comparison';

export const RUN_DIAGNOSTIC_CHANNEL='harniqo:run-diagnostic';
export const DESKTOP_TELEMETRY=Object.freeze({
  automaticUsageReports:false, automaticCrashUploads:false, diagnosticsDelivery:'local_file_only',
} as const);
export type DiagnosticAction =
  | {action:'preview';runId:string}
  | {action:'save'|'discard';runId:string;ticket:string};
export type DiagnosticPreview = {ticket:string;json:string;sha256:string};
export type DiagnosticResult = {preview:DiagnosticPreview}|{saved:boolean};

export type UpdateResult = 'user_action_required' | 'unavailable' | 'busy' | 'current' | 'check_failed' |
  'download_failed' | 'cancelled' | 'deferred' | 'changed' | 'launch_failed' | 'opened';
export const CHECK_UPDATES_CHANNEL = 'harniqo:check-updates';

export const READ_LOCAL_REPORT_CHANNEL='harniqo:read-local-report';
export interface DesktopInterface {
  readonly readLocalReport:(mode?:'folder')=>Promise<WorkspaceResult<{snapshot:import('@harniqo/client/experiment-reader').LocalReport|null}>
    | {ok:false;error:'invalid_trial_billing';ordinal:number;reason:import('@harniqo/client/experiment-ledger').TrialBillingConflict['reason']}>;
  readonly checkForUpdates: () => Promise<UpdateResult>;
  readonly runDiagnostic:(request:DiagnosticAction)=>Promise<WorkspaceResult<DiagnosticResult>>;
  readonly experiment:(action:ExperimentAction)=>Promise<WorkspaceResult<ExperimentResult>>;
  readonly dataset:(action:DatasetAction)=>Promise<WorkspaceResult<DatasetResult>>;
  readonly comparison:(deploymentId:string,action:ComparisonAction)=>Promise<WorkspaceResult<ComparisonResult>>;
  readonly getRuntimeInfo: () => Promise<RuntimeInfo>;
  readonly environments: (action: EnvironmentAction) => Promise<WorkspaceResult<{ environments: SavedEnvironment[] }>>;
  readonly probePlatform: (origin: string) => Promise<PlatformProbe>;
  readonly signIn: (origin: string, confirmation?: IdentityConfirmation) => Promise<SignInResult>;
  readonly signOut: () => Promise<'revoked' | 'local_only' | 'clear_failed'>;
  readonly onTaskNotice: (listener: (projectId:string,runId:string) => void) => () => void;
  readonly onLoginChanged: (listener: (account?: SignedInAccount) => void) => () => void;
  readonly listManagementProjects: (cursor?: string) => Promise<WorkspaceResult<{ projects: string[]; nextCursor: string | null }>>;
  readonly createProjectDeployment: (projectId: string, name: string, key: string) => Promise<WorkspaceResult<{ deployment: { id: string; name: string } }>>;
  readonly mcpSecret: (projectId:string, target:McpSecretTarget, change?:{key:string;revision:string}) =>
    Promise<WorkspaceResult<{secret:McpSecretInfo}>>;
  readonly listMcpInstallations: (projectId: string, cursor?: string) => Promise<WorkspaceResult<{ installations: McpInstallation[]; nextCursor: string | null }>>;
  readonly listProjectDeployments: (projectId: string, cursor?: string) => Promise<WorkspaceResult<{ deployments: ManagedDeployment[]; nextCursor: string | null }>>;
  readonly readDeploymentConfiguration: (projectId: string, deploymentId: string) => Promise<WorkspaceResult<{ configuration: DeploymentConfiguration }>>;
  readonly listDeploymentConfigurationOptions: (projectId: string, deploymentId: string, cursor?: string) => Promise<WorkspaceResult<{ options: DeploymentConfigurationOption[]; nextCursor: string | null }>>;
  readonly saveDeploymentDraft: (projectId: string, deploymentId: string, optionId: string, revision: number, key: string) => Promise<WorkspaceResult<{ configuration: DeploymentConfiguration }>>;
  readonly listDeploymentConfigurationHistory: (projectId: string, deploymentId: string, cursor?: string) => Promise<WorkspaceResult<{ revisions: ConfigurationPublication[]; nextCursor: string | null }>>;
  readonly modelSecret: (projectId:string, deploymentId:string, ref:string, change?:{key:string;revision:string}) =>
    Promise<WorkspaceResult<{secret:ModelSecretInfo}>>;
  readonly retireConfigurationOption: (projectId: string, deploymentId: string, optionId: string, revision: number, key: string) => Promise<WorkspaceResult<{ configuration: DeploymentConfiguration }>>;
  readonly requestModelCheck: (projectId: string, deploymentId: string, optionId: string, revision: number, key: string) => Promise<WorkspaceResult<{ check: ModelCheck }>>;
  readonly publishDeploymentRevision: (projectId: string, deploymentId: string, revision: number, key: string) => Promise<WorkspaceResult<{ configuration: DeploymentConfiguration }>>;
  readonly listPreparationMembers: (projectId: string, deploymentId: string, cursor?: string, first?: boolean) => Promise<WorkspaceResult<{ members: string[]; nextCursor: string | null }>>;
  readonly listDeploymentPreparations: (projectId: string, deploymentId: string, cursor?: string) => Promise<WorkspaceResult<{ preparations: DeploymentPreparation[]; nextCursor: string | null }>>;
  readonly readDeploymentPreparation: (projectId: string, deploymentId: string, preparationId: string) => Promise<WorkspaceResult<{ preparation: DeploymentPreparation }>>;
  readonly startDeploymentPreparation: (projectId: string, deploymentId: string, principalId: string, revisionId: string, key: string, first?: boolean) => Promise<WorkspaceResult<{ preparation: DeploymentPreparation }>>;
  readonly changeDeploymentPreparation: (projectId: string, deploymentId: string, preparationId: string, action: 'retry' | 'cleanup', revision: number, key: string) => Promise<WorkspaceResult<{ preparation: DeploymentPreparation }>>;
  readonly deploymentRollout: (projectId: string, deploymentId: string, command?: RolloutCommand, key?: string) => Promise<WorkspaceResult<{ rollout: RolloutStatus }>>;
  readonly readDeploymentLifecycle: (projectId: string, deploymentId: string) => Promise<WorkspaceResult<{ lifecycle: DeploymentLifecycle }>>;
  readonly readDeploymentAdmission: (deploymentId: string, projectId?: string) => Promise<WorkspaceResult<{ admission: DeploymentAdmission }>>;
  readonly setDeploymentAdmission: (deploymentId: string, mode: DeploymentAdmission['mode'], revision: number, key: string, projectId?: string, connectReleaseId?: string)
    => Promise<WorkspaceResult<{ admission: DeploymentAdmission }>>;
  readonly listWorkbenchProjects: (cursor?: string) => Promise<WorkspaceResult<{projects: string[]; nextCursor: string | null}>>;
  readonly selectWorkbenchProject: (scope: string) => Promise<WorkspaceResult<{ deployments: ListedDeployment[]; legacyDirectory?: true }>>;
  readonly listHarnessDeployments: () => Promise<WorkspaceResult<{ deployments: ListedDeployment[]; legacyDirectory?: true }>>;
  readonly listRuntimeReleases:(cursor?:string)=>Promise<WorkspaceResult<{releases:RuntimeRelease[];schema:string;nextCursor:string|null}>>;
  readonly changeMcpAuthorization:(deploymentId:string,sessionId:string,installationId:string,grantId:string|null)=>
    Promise<WorkspaceResult<{status:'authorized'|'revoked'|'cleanup_pending'}>>;
  readonly readSessionCapabilities:(deploymentId:string,sessionId:string)=>Promise<WorkspaceResult<{capabilities:SessionCapabilities}>>;
  readonly listTasks: (filter: TaskFilter, text: string, cursor?: string) => Promise<WorkspaceResult<TaskPage>>;
  readonly markTaskRead: (id: string, revision: number) => Promise<WorkspaceResult<{ revision: number }>>;
  readonly listQuestions: (cursor?: string) => Promise<WorkspaceResult<{ items: WorkQuestion[]; nextCursor: string | null }>>;
  readonly answerQuestion: (id: string, questionId: string, answer: string | string[], reason: string, key: string) => Promise<WorkspaceResult<{ commandId: string }>>;
  readonly listApprovals: (cursor?: string) => Promise<WorkspaceResult<{ items: ToolApproval[]; nextCursor: string | null }>>;
  readonly respondApproval: (id: string, digest: string, decision: 'allow' | 'deny') => Promise<WorkspaceResult<{ commandId: string }>>;
  readonly listSessionBranches: (deploymentId: string, cursor?: string) => Promise<WorkspaceResult<{ branches: BranchRef[]; nextCursor: string | null }>>;
  readonly readSessionBranch: (deploymentId: string, sessionId: string) => Promise<WorkspaceResult<{ branch: SessionBranch }>>;
  readonly readBranchInputs: (runId: string) => Promise<WorkspaceResult<{ files: BranchFile[] }>>;
  readonly createSessionBranch: (input: BranchRequest, key: string) => Promise<WorkspaceResult<{ sessionId: string }>>;
  readonly listHarnessRuns: (deploymentId: string, cursor?: string, sessionId?: string) => Promise<WorkspaceResult<HarnessRunHistoryPage>>;
  readonly startHarnessRun: (deploymentId: string, input: string, key: string, handles: string[], sessionId: string, transfer?: boolean, requirements?:RequiredCapability[], handoffSource?:string) => Promise<WorkspaceResult<{ run: HarnessRun }>>;
  readonly recoverHarnessSubmission: (deploymentId: string, ticket: string | null, discard: boolean, draftKey?: string) => Promise<WorkspaceResult<SubmissionRecovery>>;
  readonly readHarnessUpload: (key: string) => Promise<WorkspaceResult<{ progress: HarnessUploadProgress }>>;
  readonly editHarnessUpload: (key: string) => Promise<WorkspaceResult<{ files: SelectedFile[] }>>;
  readonly selectHarnessFiles: (deploymentId: string) => Promise<WorkspaceResult<{ files: SelectedFile[] }>>;
  readonly removeHarnessFile: (handle: string) => Promise<WorkspaceResult<{ files: SelectedFile[] }>>;
  readonly clearHarnessFiles: () => Promise<WorkspaceResult<{ files: SelectedFile[] }>>;
  readonly exportTaskData: (runId:string,key:string) =>
    Promise<WorkspaceResult<{saved:false}|{saved:true;sha256:string;prunedRuns:number}>>;
  readonly taskDisposition: (runId:string,key:string,body:import('@harniqo/client/runtime').DispositionCommand) =>
    Promise<WorkspaceResult<import('@harniqo/client/runtime').DispositionImpact>>;
  readonly retentionSettings: (projectId:string,change?:{key:string;body:import('@harniqo/client/runtime').RetentionChange}) =>
    Promise<WorkspaceResult<import('@harniqo/client/runtime').RetentionSettings>>;
  readonly readAudit: (query:import('@harniqo/client/runtime').AuditQuery) =>
    Promise<WorkspaceResult<{page:import('@harniqo/client/runtime').AuditPage}>>;
  readonly readTeam: (query:import('@harniqo/client/runtime').TeamQuery | ProjectLabelQuery) =>
    Promise<WorkspaceResult<{page:import('@harniqo/client/runtime').TeamPage}>>;
  readonly changeTeam: (body:import('@harniqo/client/runtime').TeamChange) =>
    Promise<WorkspaceResult<{receipt:import('@harniqo/client/runtime').TeamReceipt}>>;
  readonly usageLimits: (deploymentId:string,change?:{key:string;body:import('@harniqo/client/runtime').UsageLimitsChange}) =>
    Promise<WorkspaceResult<import('@harniqo/client/runtime').UsageLimits>>;
  readonly readProjectRunBudget: (deploymentId: string) => Promise<WorkspaceResult<ProjectRunBudget>>;
  readonly readHarnessRunEvents: (runId: string, after?: number) => Promise<WorkspaceResult<RunEventsPage>>;
  readonly readHarnessRunUsage: (runId: string, cursor?: string) => Promise<WorkspaceResult<HarnessUsagePage>>;
  readonly listHarnessInputs: (runId:string) => Promise<WorkspaceResult<{files:HarnessInput[]}>>;
  readonly listHarnessArtifacts: (runId: string) => Promise<WorkspaceResult<{ artifacts: HarnessArtifact[] }>>;
  readonly previewHarnessArtifact: (runId: string, artifactId: string, sha256: string, page: number, input?: InputReference) =>
    Promise<WorkspaceResult<{ preview: import('./preview').Preview }>>;
  readonly saveHarnessArtifact: (runId: string, artifactId: string, reference: SaveReference) => Promise<WorkspaceResult<{ saved: boolean }>>;
  readonly followHarnessRun: (runId: string, reader: string) => Promise<WorkspaceResult<{ run: HarnessRun }>>;
  readonly unfollowHarnessRun: (reader: string) => Promise<void>;
  readonly readHarnessRun: (runId: string, projection?: 'identity') => Promise<WorkspaceResult<{ run: HarnessRun }>>;
  readonly rerunHarnessRun: (runId:string,revision:number,key:string) => Promise<WorkspaceResult<{runId:string;acceptedAt:string}>>;
  readonly stopHarnessRun: (runId: string, revision: number, key: string, administratorReason?: string) => Promise<WorkspaceResult<{ receipt: HarnessStopReceipt }>>;
}

export const TASK_FILTERS = ['all','active','waiting','attention','completed','unread','archived'] as const;
export type TaskFilter = typeof TASK_FILTERS[number];
export type WorkTask = HarnessRunHistoryItem & {
  sharedBy?: string; mayStop?: boolean;
  projectId: string; deploymentId: string; deploymentName: string; harness:HarnessDeployment['harness']; revision: number; unread: boolean;
  preparationId?: string;
};
export type TaskPage = {
  items: WorkTask[]; nextCursor: string | null; unreadCount: number; notificationsAvailable: boolean;
};

export type WorkQuestion = {
  id: string; questionId: string; runId: string; attemptId: string; projectId: string; expiresAt: string;
  prompt: string; choices: string[]; multiple: boolean; takeover: boolean;
  delivery: ToolApproval['delivery']; respondedBy?: string; respondedAt?: string;
};

export type ToolApproval = {
  id: string; runId: string; attemptId: string; projectId: string; runtimeId: string; expiresAt: string;
  summary: string; digest: string; delivery: 'waiting' | 'accepted' | 'received' | 'unconfirmed' | 'invalidated';
  decision?: 'allow' | 'deny'; decidedBy?: string; decidedAt?: string;
};

export type DesktopVersionRequirement = { current: string; minimum: string; platform: string };
export type WorkspaceResult<T> = ({ ok: true } & T) | {
  ok: false; error: string; version?: DesktopVersionRequirement; duplicateName?: string;
};

export interface DeploymentConfigurationOption {
  mcp?: import('@harniqo/client/runtime').McpPin[];
  memory_policy?: 'disabled' | 'workspace';
  skills?: { name: string; version: string; sha256: string }[];
  tool_policy?: { read_inputs: boolean; write_output: 'disabled' | 'approval'; clarify: boolean };
  option_id: string;
  execution_target_id: string;
  harness_release_id: string;
  adapter_release_id: string;
  image_digest: string;
  model: string;
  endpoint_ref: string;
  secret_ref: string;
  budget_policy_id: string;
  limits: { vcpus: number; memory_mib: number; disk_mib: number; wall_time_seconds: number; max_output_bytes: number };
}

export const MODEL_CHECK_STATES = ['pending','passed','expired','timeout','credential_rejected','model_mismatch',
  'invalid_response','route_unavailable','unreachable','throttled'] as const;
export type ModelCheck = {
  id: string; option_id: string; revision: number; status: typeof MODEL_CHECK_STATES[number];
  started_at: string; valid_until: string | null;
};

export interface DeploymentConfiguration {
  model_check?: ModelCheck;
  deployment_id: string;
  revision: number;
  draft: DeploymentConfigurationOption | null;
  published: {
    configuration_revision_id: string;
    deployment_revision_id: string;
    configuration_sha256: string;
    option: DeploymentConfigurationOption;
  } | null;
  binding_status: 'unpublished' | 'awaiting_binding' | 'ready';
}

export type ConfigurationPublication = NonNullable<DeploymentConfiguration['published']> & {
  published_by: string;
  published_at: string;
  retirement: { principal_id: string; recorded_at: string } | null;
};

export const PREPARATION_STATES = [
  'queued', 'preparing', 'awaiting_binding', 'ready', 'failed', 'cleanup_queued', 'cleaning', 'cleaned', 'cleanup_failed',
] as const;
export const PREPARATION_DIAGNOSTICS = [
  'capacity_unavailable', 'target_offline', 'configuration_changed', 'permission_revoked',
  'preparation_failed', 'binding_timeout', 'active_runs', 'cleanup_failed',
] as const;
export interface DeploymentPreparation {
  preparation_id: string;
  principal_id: string;
  deployment_revision_id: string;
  runtime_instance_id: string;
  state: typeof PREPARATION_STATES[number];
  revision: number;
  diagnostic_code: typeof PREPARATION_DIAGNOSTICS[number] | null;
}

export interface DeploymentAdmission {
  connectionPending?: true;
  id: string;
  mode: 'accepting' | 'draining';
  revision: number;
  canManage: boolean;
}
export type McpSecretTarget = Pick<McpInstallation,'installation_id'|'secret_ref'|'secret_version'>;
export type McpSecretInfo = ModelSecretInfo & { secret_version:number; installations:number; grants:number };
export interface McpInstallation {
  oauth_scopes?: string[];
  installation_id: string; name: string; version: string; protocol: '2025-11-25';
  endpoint_ref: string; secret_ref: string; secret_version: number;
  route_sha256: string; manifest_sha256: string; verified_at: string; revoked_at: string | null;
  tools: { name: string; sha256: string }[];
  skills: NonNullable<DeploymentConfigurationOption['skills']>;
}

export interface ManagedDeployment {
  connectionPending?: true;
  id: string;
  name: string;
  mode: DeploymentAdmission['mode'];
  revision: number;
}
export interface BranchRequest {
  reserveFresh?: true;
  deploymentId: string;
  rootSessionId: string;
  runId: string;
  includePrompt: boolean;
  summary: string;
  fileIds: string[];
}
export type BranchFile = { id: string; name: string; sizeBytes: number };
export interface BranchRef {
  sessionId: string;
  sourceRunId: string;
  sourceSessionId: string;
  sourceDeploymentId: string;
  createdAt: string;
  reservedFresh: boolean;
  sourceHarness?: HarnessDeployment['harness'];
  targetHarness?: HarnessDeployment['harness'];
  preparation: DeploymentPreparation | null;
}
export interface SessionBranch extends BranchRef {
  workspaceId: string;
  target: HarnessDeployment;
  hasRuns: boolean;
  sourcePrompt: string | null;
  summary: string;
  files: BranchFile[];
}

export type SubmissionRecovery = { item: HarnessRunHistoryItem; matchesDraft?: true } | { missing: true } | { dismissed: true };

export type ListedDeployment = HarnessDeployment & { organizationId: string };
export type ProjectLabelQuery = { section: 'navigation'; after?: string };

export interface HarnessDeployment {
  pendingTicket?: string;
  recoveryUnavailable?: true;
  handoffMode?: 'managed'|'fresh'|'reserved'|'unavailable';
  sessionId: string;
  projectId: string;
  id: string;
  name: string;
  harness: import('@harniqo/client/harness-id').HarnessId;
  canSubmit?: boolean;
  canStop?: boolean;
  canUpload?: boolean;
}

export { HARNESS_LABELS, harnessLabel } from '@harniqo/client/harness-id';

export const HARNESS_RUN_STATES = [
  'accepted', 'queued', 'provisioning', 'running', 'waiting_approval', 'waiting_input', 'stopping',
  'reconciling', 'succeeded', 'failed', 'cancelled',
] as const;

export interface ProjectRunBudget {
  spend?: {
    currency: string;
    amountLimit: string;
    perRunHold: string;
    held: string;
    settled: string;
    awaitingBills: number;
    remaining: string;
    exhausted: boolean;
  };
  observedAt: string;
  admittedRuns: number;
  runLimit: number;
  concurrentLimit: number;
  activeReservations: number;
  organizationRunExhausted: boolean;
  organizationConcurrencyExhausted: boolean;
}

export interface RateEstimate {
  precision: 'estimated';
  source: 'operator_rate_card';
  priceVersion: string;
  currency: string;
  amount: string;
}
export interface HarnessUsageRecord {
  id: string;
  attemptId: string;
  nativeRunId: string;
  recordedAt: string;
  model?: string;
  cost: 'unknown' | (RateEstimate & { inputPerMillion: string; outputPerMillion: string });
  measurement:
    | { source: 'hermes_admission_usage'|'openclaw_history_usage'|'opencode_message_usage'|'octop_service_usage'; tokens: { input?: number; output?: number; total?: number } }
    | { source: 'unavailable' };
}
export interface HarnessEnvironmentUsage {
  id: string;
  attemptId: string;
  source: 'platform_allocation';
  allocatedAt?: string;
  releasedAt?: string;
  durationMs?: number;
  limits?: Pick<DeploymentConfigurationOption['limits'], 'vcpus' | 'memory_mib' | 'disk_mib'>;
  cost: 'unknown' | (RateEstimate & { environmentPerSecond: string });
}
export interface GatewayBudget {
  maxRequests: number;
  maxRequestTokens: number;
  maxOutputTokens: number;
  authorizedRequests: number;
  reservedOutputTokens: number;
  confirmedResponses: number;
  execution?: { maxToolSteps: number; authorizedToolSteps: number; maxInputTokens: number; reservedInputTokens: number };
  lastDenial?: 'request_limit' | 'output_limit' | 'step_limit' | 'input_limit';
}
export type RunSpend = { currency: string; originalHold: string } & (
  | { state: 'reserved' | 'awaiting_bill' | 'released' }
  | { state: 'settled'; modelAmount: string; environmentAmount: string; totalAmount: string; settledAt: string }
);
export interface HarnessUsagePage {
  spend?: RunSpend;
  records: HarnessUsageRecord[];
  environments?: HarnessEnvironmentUsage[];
  gateway?: GatewayBudget;
  nextCursor: string | null;
}

export type ToolStart = { callId: string; name: string };
export type ChildUpdate = { id: string; status: 'started' | 'completed' | 'failed' | 'timeout' | 'cancelled' | 'unknown' };

export interface RunEvent {
  id: string;
  seq: number;
  persistedAt: string;
  type: string;
  source?: { attemptId: string; runtimeInstanceId: string; streamId: string; seq: number };
  state?: HarnessRun['state'];
  tool?: HarnessToolResult;
  start?: ToolStart;
  child?: ChildUpdate;
  nativeLog?: {run_id:string; seq:number; event:string; tool_call_id?:string; tool?:string; duration?:number;
    error?:boolean; subagent_id?:string; status?:string };
  characters?: number;
}

export const eventPageSize = 4;
// The cursor precedes the first event in the page. Retention can start
// anywhere in the journal, not necessarily on a multiple of the page size.
export function eventPageCursor(seq: number, prunedThrough: number) {
  return prunedThrough + Math.max(0, Math.floor((seq - prunedThrough - 1) / eventPageSize)) * eventPageSize;
}

export interface RunEventsPage {
  lastSeq: number;
  after: number;
  nextAfter: number;
  hasMore: boolean;
  prunedThrough: number;
  previousAfter?: number;
  events: RunEvent[];
}

export interface HarnessToolResult {
  callId: string;
  outcome: 'succeeded' | 'failed' | 'denied' | 'cancelled';
  elapsedMs: number;
}

export interface RunIdentity {
  sessionId: string;
  workspaceId: string;
  inputSnapshotId: string;
  attemptId?: string;
  nativeRunId?: string;
  native?: {
    sessionId: string;
    harnessReleaseId: string;
    runtimeInstanceId: string;
    generation: number;
    recovery: 'new' | 'native_resume' | 'checkpoint_resume' | 'connection_replay';
  };
}

export const NATIVE_FAILURES = ['execution_deadline','native_authorization','model_mismatch','file_boundary','model_authorization'] as const;
export const RECOVERY_CATEGORIES = ['execution','model','model_rate_limit',...NATIVE_FAILURES,'authorization',
  'budget','continuation','uncertain'] as const;
export type RunRecovery = {
  category?: typeof RECOVERY_CATEGORIES[number];
  canRerun: boolean;
  previousRunId?: string;
  nextRunId?: string;
  /** Local to the authorized desktop context. Never inferred from a server-supplied flag. */
  rerunUnconfirmed?: boolean;
  lastEventAt?: string;
};

export type RunConfigurationSummary = Pick<DeploymentConfigurationOption,
  'model' | 'skills' | 'tool_policy' | 'memory_policy' | 'mcp'>;

export interface HarnessRun {
  failureHint?: typeof NATIVE_FAILURES[number] | 'continuation';
  recovery?: RunRecovery;
  identity?: RunIdentity;
  configuration?: { revisionId: string; deploymentRevisionId: string; sha256: string; summary?: RunConfigurationSummary };
  id: string;
  deploymentId: string;
  state: typeof HARNESS_RUN_STATES[number];
  revision?: number;
  historyRemoved?: true;
  prompt?: string;
  reply?: string;
  preview?: string;
  generating?: true;
  activeTools?: ToolStart[];
  activeChildren?: string[];
  trackingLimited?: true;
  children?: ChildUpdate[];
  tools?: HarnessToolResult[];
  activityState?: 'closed' | 'limited' | 'truncated' | 'unavailable';
  eventsPruned?: boolean;
  hasEarlierTools?: boolean;
  message?: string;
}

export interface HarnessStopReceipt {
  runId: string;
  commandId: string;
  state: 'stopping' | 'reconciling' | 'succeeded' | 'failed' | 'cancelled';
  stopConfirmed: boolean;
}

export interface HarnessRunHistoryItem {
  sessionId: string;
  id: string;
  state: HarnessRun['state'];
  acceptedAt: string;
  promptPreview: string;
}

export interface HarnessRunHistoryPage {
  runs: HarnessRunHistoryItem[];
  nextCursor: string | null;
}

export type PlatformProbe = { readonly issuer: string; readonly clientId: string; readonly requiresIdentityConfirmation: boolean } |
  { readonly error: 'invalid_platform_origin' | 'discovery_unreachable' | 'discovery_timeout'
    | 'discovery_http_status' | 'invalid_discovery' | 'discovery_too_large' | 'identity_not_configured'
    | 'certificate_rejected' | 'probe_busy' | 'user_action_required' };

export const ENVIRONMENTS_CHANNEL = 'harniqo:environments';
export type EnvironmentAction = { action: 'list' | 'leave' } | { action: 'save'; name: string } | { action: 'forget'; id: string };
export interface SavedEnvironment {
  readonly id: string;
  readonly name: string;
  readonly origin: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly apiOrigin?: string;
}

export interface IdentityConfirmation {
  readonly savedId?: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly apiOrigin?: string;
}

export interface SignedInAccount {
  readonly issuer: string;
  readonly subject: string;
  readonly displayName: string;
  readonly expiresAt: number;
}

export type SignInResult = { readonly account: SignedInAccount } |
  { readonly error: 'user_action_required' | 'identity_mismatch' | 'platform_not_verified'
    | 'login_busy' | 'login_failed' | 'login_cancelled' | 'invalid_api_origin' };

export const RUNTIME_INFO_CHANNEL = 'harniqo:runtime-info';
export const PLATFORM_PROBE_CHANNEL = 'harniqo:platform-probe';
export const SIGN_IN_CHANNEL = 'harniqo:sign-in';
export const TASK_NOTICE_CHANNEL = 'harniqo:task-notice';
export const LOGIN_CHANGED_CHANNEL = 'harniqo:login-changed';
export const SIGN_OUT_CHANNEL = 'harniqo:sign-out';
export const LIST_MANAGEMENT_PROJECTS_CHANNEL = 'harniqo:list-management-projects';
export const CREATE_PROJECT_DEPLOYMENT_CHANNEL = 'harniqo:create-project-deployment';
export const MCP_SECRET_CHANNEL = 'harniqo:mcp-secret';
export const LIST_MCP_INSTALLATIONS_CHANNEL = 'harniqo:list-mcp-installations';
export const LIST_PROJECT_DEPLOYMENTS_CHANNEL = 'harniqo:list-project-deployments';
export const READ_DEPLOYMENT_CONFIGURATION_CHANNEL = 'harniqo:read-deployment-configuration';
export const LIST_DEPLOYMENT_CONFIGURATION_OPTIONS_CHANNEL = 'harniqo:list-deployment-configuration-options';
export const SAVE_DEPLOYMENT_DRAFT_CHANNEL = 'harniqo:save-deployment-draft';
export const LIST_CONFIGURATION_HISTORY_CHANNEL = 'harniqo:list-configuration-history';
export const REQUEST_MODEL_CHECK_CHANNEL = 'harniqo:request-model-check';
export type ModelSecretInfo = {
  secret_ref:string; revoked:boolean; deployments:number; options:number; templates:number; revision:string;
};
export const MODEL_SECRET_CHANNEL = 'harniqo:model-secret';
export const RETIRE_CONFIGURATION_OPTION_CHANNEL = 'harniqo:retire-configuration-option';
export const PUBLISH_DEPLOYMENT_REVISION_CHANNEL = 'harniqo:publish-deployment-revision';
export const LIST_PREPARATION_MEMBERS_CHANNEL = 'harniqo:list-preparation-members';
export const LIST_DEPLOYMENT_PREPARATIONS_CHANNEL = 'harniqo:list-deployment-preparations';
export const READ_DEPLOYMENT_PREPARATION_CHANNEL = 'harniqo:read-deployment-preparation';
export const START_DEPLOYMENT_PREPARATION_CHANNEL = 'harniqo:start-deployment-preparation';
export const CHANGE_DEPLOYMENT_PREPARATION_CHANNEL = 'harniqo:change-deployment-preparation';
export const DEPLOYMENT_ROLLOUT_CHANNEL = 'harniqo:deployment-rollout';
export const READ_DEPLOYMENT_LIFECYCLE_CHANNEL = 'harniqo:read-deployment-lifecycle';
export const READ_DEPLOYMENT_ADMISSION_CHANNEL = 'harniqo:read-deployment-admission';
export const SET_DEPLOYMENT_ADMISSION_CHANNEL = 'harniqo:set-deployment-admission';
export const LIST_WORKBENCH_PROJECTS_CHANNEL = 'harniqo:list-workbench-projects';
export const SELECT_WORKBENCH_PROJECT_CHANNEL = 'harniqo:select-workbench-project';
export const LIST_HARNESS_DEPLOYMENTS_CHANNEL = 'harniqo:list-harness-deployments';
export const LIST_RUNTIME_RELEASES_CHANNEL = 'harniqo:list-runtime-releases';
export const CHANGE_MCP_AUTHORIZATION_CHANNEL = 'harniqo:change-mcp-authorization';
export const READ_SESSION_CAPABILITIES_CHANNEL = 'harniqo:read-session-capabilities';
export const LIST_TASKS_CHANNEL = 'harniqo:list-tasks';
export const MARK_TASK_READ_CHANNEL = 'harniqo:mark-task-read';
export const LIST_QUESTIONS_CHANNEL = 'harniqo:list-questions';
export const ANSWER_QUESTION_CHANNEL = 'harniqo:answer-question';
export const LIST_APPROVALS_CHANNEL = 'harniqo:list-approvals';
export const RESPOND_APPROVAL_CHANNEL = 'harniqo:respond-approval';
export const LIST_SESSION_BRANCHES_CHANNEL = 'harniqo:list-session-branches';
export const READ_SESSION_BRANCH_CHANNEL = 'harniqo:read-session-branch';
export const READ_BRANCH_INPUTS_CHANNEL = 'harniqo:read-branch-inputs';
export const CREATE_SESSION_BRANCH_CHANNEL = 'harniqo:create-session-branch';
export const LIST_HARNESS_RUNS_CHANNEL = 'harniqo:list-harness-runs';
export const START_HARNESS_RUN_CHANNEL = 'harniqo:start-harness-run';
export const FOLLOW_HARNESS_RUN_CHANNEL = 'harniqo:follow-harness-run';
export const UNFOLLOW_HARNESS_RUN_CHANNEL = 'harniqo:unfollow-harness-run';
export const EXPORT_TASK_CHANNEL = 'harniqo:export-task';
export const DISPOSITION_CHANNEL = 'harniqo:task-disposition';
export const RETENTION_CHANNEL = 'harniqo:retention';
export const READ_AUDIT_CHANNEL = 'harniqo:read-audit';
export const READ_TEAM_CHANNEL = 'harniqo:read-team';
export const CHANGE_TEAM_CHANNEL = 'harniqo:change-team';
export const USAGE_LIMITS_CHANNEL = 'harniqo:usage-limits';
export const READ_PROJECT_RUN_BUDGET_CHANNEL = 'harniqo:read-project-run-budget';
export const READ_HARNESS_RUN_EVENTS_CHANNEL = 'harniqo:read-harness-run-events';
export const READ_HARNESS_RUN_USAGE_CHANNEL = 'harniqo:read-harness-run-usage';
export const READ_HARNESS_RUN_CHANNEL = 'harniqo:read-harness-run';
export const RERUN_HARNESS_RUN_CHANNEL = 'harniqo:rerun-harness-run';
export const STOP_HARNESS_RUN_CHANNEL = 'harniqo:stop-harness-run';

/** Opaque native-dialog selection; renderer never sees a filesystem path. */
export const RECOVER_HARNESS_SUBMISSION_CHANNEL = 'harniqo:recover-harness-submission';
export const READ_HARNESS_UPLOAD_CHANNEL = 'harniqo:read-harness-upload';
export const EDIT_HARNESS_UPLOAD_CHANNEL = 'harniqo:edit-harness-upload';
export interface HarnessUploadProgress {
  stage: 'prepare' | 'transfer' | 'verify' | 'snapshot' | 'submit';
  verified: number;
  total: number;
  canEdit: boolean;
}
export interface SelectedFile { handle: string; name: string; sizeBytes: number }
export interface HarnessArtifact {
  id: string; name: string; sizeBytes: number; sha256: string; mediaType: string;
  runId: string; attemptId: string; publishedAt: string;
}
export const SELECT_HARNESS_FILES_CHANNEL = 'harniqo:select-harness-files';
export const REMOVE_HARNESS_FILE_CHANNEL = 'harniqo:remove-harness-file';
export const CLEAR_HARNESS_FILES_CHANNEL = 'harniqo:clear-harness-files';
export type InputReference = {snapshotId:string;sha256:string};
export type HarnessInput = Omit<HarnessArtifact,'attemptId'|'publishedAt'> & InputReference;
export type RunFile = HarnessArtifact | HarnessInput;
export type SaveReference = InputReference | Pick<HarnessArtifact,'attemptId'|'sha256'|'name'>;
export const LIST_HARNESS_INPUTS_CHANNEL = 'harniqo:list-harness-inputs';
export const LIST_HARNESS_ARTIFACTS_CHANNEL = 'harniqo:list-harness-artifacts';
export const PREVIEW_HARNESS_ARTIFACT_CHANNEL = 'harniqo:preview-harness-artifact';
export const SAVE_HARNESS_ARTIFACT_CHANNEL = 'harniqo:save-harness-artifact';
