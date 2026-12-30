import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopInterface, DeploymentAdmission, IdentityConfirmation, MainRuntimeInfo, RuntimeInfo } from '../shared/interface';

// Sandboxed preloads cannot load local CommonJS modules; keep the wire name type checked without a runtime import.
const updateChannel: typeof import('../shared/interface').CHECK_UPDATES_CHANNEL = 'harniqo:check-updates';
const channel: typeof import('../shared/interface').RUNTIME_INFO_CHANNEL = 'harniqo:runtime-info';
const probeChannel: typeof import('../shared/interface').PLATFORM_PROBE_CHANNEL = 'harniqo:platform-probe';
const environmentsChannel: typeof import('../shared/interface').ENVIRONMENTS_CHANNEL = 'harniqo:environments';
const signInChannel: typeof import('../shared/interface').SIGN_IN_CHANNEL = 'harniqo:sign-in';
const taskNoticeChannel: typeof import('../shared/interface').TASK_NOTICE_CHANNEL = 'harniqo:task-notice';
const loginChangedChannel: typeof import('../shared/interface').LOGIN_CHANGED_CHANNEL = 'harniqo:login-changed';
const signOutChannel: typeof import('../shared/interface').SIGN_OUT_CHANNEL = 'harniqo:sign-out';
const managementProjectsChannel: typeof import('../shared/interface').LIST_MANAGEMENT_PROJECTS_CHANNEL = 'harniqo:list-management-projects';
const createProjectDeploymentChannel: typeof import('../shared/interface').CREATE_PROJECT_DEPLOYMENT_CHANNEL = 'harniqo:create-project-deployment';
const mcpSecretChannel: typeof import('../shared/interface').MCP_SECRET_CHANNEL = 'harniqo:mcp-secret';
const mcpInstallationsChannel: typeof import('../shared/interface').LIST_MCP_INSTALLATIONS_CHANNEL = 'harniqo:list-mcp-installations';
const projectDeploymentsChannel: typeof import('../shared/interface').LIST_PROJECT_DEPLOYMENTS_CHANNEL = 'harniqo:list-project-deployments';
const readDeploymentConfigurationChannel: typeof import('../shared/interface').READ_DEPLOYMENT_CONFIGURATION_CHANNEL = 'harniqo:read-deployment-configuration';
const listDeploymentConfigurationOptionsChannel: typeof import('../shared/interface').LIST_DEPLOYMENT_CONFIGURATION_OPTIONS_CHANNEL = 'harniqo:list-deployment-configuration-options';
const saveDeploymentDraftChannel: typeof import('../shared/interface').SAVE_DEPLOYMENT_DRAFT_CHANNEL = 'harniqo:save-deployment-draft';
const listConfigurationHistoryChannel: typeof import('../shared/interface').LIST_CONFIGURATION_HISTORY_CHANNEL = 'harniqo:list-configuration-history';
const requestModelCheckChannel: typeof import('../shared/interface').REQUEST_MODEL_CHECK_CHANNEL = 'harniqo:request-model-check';
const modelSecretChannel: typeof import('../shared/interface').MODEL_SECRET_CHANNEL = 'harniqo:model-secret';
const retireConfigurationOptionChannel: typeof import('../shared/interface').RETIRE_CONFIGURATION_OPTION_CHANNEL = 'harniqo:retire-configuration-option';
const publishDeploymentRevisionChannel: typeof import('../shared/interface').PUBLISH_DEPLOYMENT_REVISION_CHANNEL = 'harniqo:publish-deployment-revision';
const listPreparationMembersChannel: typeof import('../shared/interface').LIST_PREPARATION_MEMBERS_CHANNEL = 'harniqo:list-preparation-members';
const listDeploymentPreparationsChannel: typeof import('../shared/interface').LIST_DEPLOYMENT_PREPARATIONS_CHANNEL = 'harniqo:list-deployment-preparations';
const readDeploymentPreparationChannel: typeof import('../shared/interface').READ_DEPLOYMENT_PREPARATION_CHANNEL = 'harniqo:read-deployment-preparation';
const startDeploymentPreparationChannel: typeof import('../shared/interface').START_DEPLOYMENT_PREPARATION_CHANNEL = 'harniqo:start-deployment-preparation';
const changeDeploymentPreparationChannel: typeof import('../shared/interface').CHANGE_DEPLOYMENT_PREPARATION_CHANNEL = 'harniqo:change-deployment-preparation';
const rolloutChannel: typeof import('../shared/interface').DEPLOYMENT_ROLLOUT_CHANNEL = 'harniqo:deployment-rollout';
const lifecycleChannel: typeof import('../shared/interface').READ_DEPLOYMENT_LIFECYCLE_CHANNEL = 'harniqo:read-deployment-lifecycle';
const readAdmissionChannel: typeof import('../shared/interface').READ_DEPLOYMENT_ADMISSION_CHANNEL = 'harniqo:read-deployment-admission';
const setAdmissionChannel: typeof import('../shared/interface').SET_DEPLOYMENT_ADMISSION_CHANNEL = 'harniqo:set-deployment-admission';
const listWorkbenchProjectsChannel: typeof import('../shared/interface').LIST_WORKBENCH_PROJECTS_CHANNEL = 'harniqo:list-workbench-projects';
const selectWorkbenchProjectChannel: typeof import('../shared/interface').SELECT_WORKBENCH_PROJECT_CHANNEL = 'harniqo:select-workbench-project';
const listHarnessDeploymentsChannel: typeof import('../shared/interface').LIST_HARNESS_DEPLOYMENTS_CHANNEL = 'harniqo:list-harness-deployments';
const runtimeChannel:typeof import('../shared/interface').LIST_RUNTIME_RELEASES_CHANNEL='harniqo:list-runtime-releases';
const consentChannel:typeof import('../shared/interface').CHANGE_MCP_AUTHORIZATION_CHANNEL='harniqo:change-mcp-authorization';
const capabilityChannel:typeof import('../shared/interface').READ_SESSION_CAPABILITIES_CHANNEL='harniqo:read-session-capabilities';
const listTasksChannel: typeof import('../shared/interface').LIST_TASKS_CHANNEL = 'harniqo:list-tasks';
const markTaskReadChannel: typeof import('../shared/interface').MARK_TASK_READ_CHANNEL = 'harniqo:mark-task-read';
const listQuestionsChannel: typeof import('../shared/interface').LIST_QUESTIONS_CHANNEL = 'harniqo:list-questions';
const answerQuestionChannel: typeof import('../shared/interface').ANSWER_QUESTION_CHANNEL = 'harniqo:answer-question';
const listApprovalsChannel: typeof import('../shared/interface').LIST_APPROVALS_CHANNEL = 'harniqo:list-approvals';
const respondApprovalChannel: typeof import('../shared/interface').RESPOND_APPROVAL_CHANNEL = 'harniqo:respond-approval';
const listSessionBranchesChannel: typeof import('../shared/interface').LIST_SESSION_BRANCHES_CHANNEL = 'harniqo:list-session-branches';
const readSessionBranchChannel: typeof import('../shared/interface').READ_SESSION_BRANCH_CHANNEL = 'harniqo:read-session-branch';
const readBranchInputsChannel: typeof import('../shared/interface').READ_BRANCH_INPUTS_CHANNEL = 'harniqo:read-branch-inputs';
const createSessionBranchChannel: typeof import('../shared/interface').CREATE_SESSION_BRANCH_CHANNEL = 'harniqo:create-session-branch';
const listHarnessRunsChannel: typeof import('../shared/interface').LIST_HARNESS_RUNS_CHANNEL = 'harniqo:list-harness-runs';
const startHarnessRunChannel: typeof import('../shared/interface').START_HARNESS_RUN_CHANNEL = 'harniqo:start-harness-run';
const followChannel: typeof import('../shared/interface').FOLLOW_HARNESS_RUN_CHANNEL = 'harniqo:follow-harness-run';
const unfollowChannel: typeof import('../shared/interface').UNFOLLOW_HARNESS_RUN_CHANNEL = 'harniqo:unfollow-harness-run';
const diagnosticChannel:typeof import('../shared/interface').RUN_DIAGNOSTIC_CHANNEL='harniqo:run-diagnostic';
const experimentChannel:typeof import('../shared/interface').EXPERIMENT_CHANNEL='harniqo:experiment';
const datasetChannel:typeof import('../shared/interface').DATASET_CHANNEL='harniqo:dataset';
const comparisonChannel:typeof import('../shared/interface').COMPARISON_CHANNEL='harniqo:comparison';
const exportTaskChannel: typeof import('../shared/interface').EXPORT_TASK_CHANNEL = 'harniqo:export-task';
const dispositionChannel: typeof import('../shared/interface').DISPOSITION_CHANNEL = 'harniqo:task-disposition';
const retentionChannel: typeof import('../shared/interface').RETENTION_CHANNEL = 'harniqo:retention';
const readAuditChannel: typeof import('../shared/interface').READ_AUDIT_CHANNEL = 'harniqo:read-audit';
const readTeamChannel: typeof import('../shared/interface').READ_TEAM_CHANNEL = 'harniqo:read-team';
const changeTeamChannel: typeof import('../shared/interface').CHANGE_TEAM_CHANNEL = 'harniqo:change-team';
const usageLimitsChannel: typeof import('../shared/interface').USAGE_LIMITS_CHANNEL = 'harniqo:usage-limits';
const readProjectBudgetChannel: typeof import('../shared/interface').READ_PROJECT_RUN_BUDGET_CHANNEL = 'harniqo:read-project-run-budget';
const readRunEventsChannel: typeof import('../shared/interface').READ_HARNESS_RUN_EVENTS_CHANNEL = 'harniqo:read-harness-run-events';
const readRunUsageChannel: typeof import('../shared/interface').READ_HARNESS_RUN_USAGE_CHANNEL = 'harniqo:read-harness-run-usage';
const readHarnessRunChannel: typeof import('../shared/interface').READ_HARNESS_RUN_CHANNEL = 'harniqo:read-harness-run';
const rerunHarnessRunChannel: typeof import('../shared/interface').RERUN_HARNESS_RUN_CHANNEL = 'harniqo:rerun-harness-run';
const stopHarnessRunChannel: typeof import('../shared/interface').STOP_HARNESS_RUN_CHANNEL = 'harniqo:stop-harness-run';
const recoverHarnessSubmissionChannel: typeof import('../shared/interface').RECOVER_HARNESS_SUBMISSION_CHANNEL = 'harniqo:recover-harness-submission';
const readHarnessUploadChannel: typeof import('../shared/interface').READ_HARNESS_UPLOAD_CHANNEL = 'harniqo:read-harness-upload';
const editHarnessUploadChannel: typeof import('../shared/interface').EDIT_HARNESS_UPLOAD_CHANNEL = 'harniqo:edit-harness-upload';
const selectHarnessFilesChannel: typeof import('../shared/interface').SELECT_HARNESS_FILES_CHANNEL = 'harniqo:select-harness-files';
const removeHarnessFileChannel: typeof import('../shared/interface').REMOVE_HARNESS_FILE_CHANNEL = 'harniqo:remove-harness-file';
const clearHarnessFilesChannel: typeof import('../shared/interface').CLEAR_HARNESS_FILES_CHANNEL = 'harniqo:clear-harness-files';
const listHarnessInputsChannel: typeof import('../shared/interface').LIST_HARNESS_INPUTS_CHANNEL = 'harniqo:list-harness-inputs';
const listHarnessArtifactsChannel: typeof import('../shared/interface').LIST_HARNESS_ARTIFACTS_CHANNEL = 'harniqo:list-harness-artifacts';
const previewHarnessArtifactChannel: typeof import('../shared/interface').PREVIEW_HARNESS_ARTIFACT_CHANNEL = 'harniqo:preview-harness-artifact';
const saveHarnessArtifactChannel: typeof import('../shared/interface').SAVE_HARNESS_ARTIFACT_CHANNEL = 'harniqo:save-harness-artifact';
const localReportChannel:typeof import('../shared/interface').READ_LOCAL_REPORT_CHANNEL='harniqo:read-local-report';
const desktop: DesktopInterface = Object.freeze({
  readLocalReport: async (mode?:'folder') => navigator.userActivation.isActive
    ? ipcRenderer.invoke(localReportChannel,...(mode===undefined?[]:[mode])) : {ok:false,error:'user_action_required'} as const,
  checkForUpdates: async () => navigator.userActivation.isActive ? ipcRenderer.invoke(updateChannel) : 'user_action_required',
  getRuntimeInfo: async (): Promise<RuntimeInfo> => {
    const main: MainRuntimeInfo = await ipcRenderer.invoke(channel);
    return Object.freeze({ ...main, rendererSecurity: Object.freeze({ sandboxed: process.sandboxed, contextIsolated: process.contextIsolated }) });
  },
  environments: async (request: import('../shared/interface').EnvironmentAction) => {
    if (request?.action !== 'list' && !navigator.userActivation.isActive) return {ok:false,error:'user_action_required'} as const;
    return ipcRenderer.invoke(environmentsChannel,request);
  },
  probePlatform: async (origin: string) => {
    if (!navigator.userActivation.isActive) return { error: 'user_action_required' } as const;
    return ipcRenderer.invoke(probeChannel, origin);
  },
  signIn: async (origin: string, confirmation?: IdentityConfirmation) => {
    if (!navigator.userActivation.isActive) return { error: 'user_action_required' } as const;
    return ipcRenderer.invoke(signInChannel, origin, confirmation);
  },
  signOut: async () => {
    if (!navigator.userActivation.isActive) throw new Error('user_action_required');
    return ipcRenderer.invoke(signOutChannel);
  },
  onTaskNotice: (listener: (projectId:string,runId:string) => void) => {
    const receive = (_event: Electron.IpcRendererEvent, projectId:string, runId:string) => listener(projectId,runId);
    ipcRenderer.on(taskNoticeChannel,receive);
    return () => { ipcRenderer.removeListener(taskNoticeChannel,receive); };
  },
  onLoginChanged: (listener: (account?: import('../shared/interface').SignedInAccount) => void) => {
    const receive = (_event: Electron.IpcRendererEvent, account?: import('../shared/interface').SignedInAccount) => listener(account);
    ipcRenderer.on(loginChangedChannel,receive);
    return () => { ipcRenderer.removeListener(loginChangedChannel,receive); };
  },
  listManagementProjects: (cursor?: string) => ipcRenderer.invoke(managementProjectsChannel, cursor),
  createProjectDeployment: async (projectId: string, name: string, key: string) => {
    if (!navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(createProjectDeploymentChannel, projectId, name, key);
  },
  mcpSecret: async (projectId:string,target:import('../shared/interface').McpSecretTarget,change?:{key:string;revision:string}) => {
    if (change!==undefined && !navigator.userActivation.isActive) return {ok:false,error:'user_action_required'} as const;
    return ipcRenderer.invoke(mcpSecretChannel,projectId,target,change);
  },
  listMcpInstallations: (projectId: string, cursor?: string) => ipcRenderer.invoke(mcpInstallationsChannel, projectId, cursor),
  listProjectDeployments: (projectId: string, cursor?: string) => ipcRenderer.invoke(projectDeploymentsChannel, projectId, cursor),
  listPreparationMembers: (projectId: string, deploymentId: string, cursor?: string, first = false) => ipcRenderer.invoke(listPreparationMembersChannel, projectId, deploymentId, cursor, first),
  listDeploymentPreparations: (projectId: string, deploymentId: string, cursor?: string) => ipcRenderer.invoke(listDeploymentPreparationsChannel, projectId, deploymentId, cursor),
  readDeploymentPreparation: (projectId: string, deploymentId: string, preparationId: string) => ipcRenderer.invoke(readDeploymentPreparationChannel, projectId, deploymentId, preparationId),
  startDeploymentPreparation: async (projectId: string, deploymentId: string, principalId: string, revisionId: string, key: string, first = false) => {
    if (!navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(startDeploymentPreparationChannel, projectId, deploymentId, principalId, revisionId, key, first);
  },
  changeDeploymentPreparation: async (projectId: string, deploymentId: string, preparationId: string, action: 'retry' | 'cleanup', revision: number, key: string) => {
    if (!navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(changeDeploymentPreparationChannel, projectId, deploymentId, preparationId, action, revision, key);
  },
  readDeploymentConfiguration: (projectId: string, deploymentId: string) => ipcRenderer.invoke(readDeploymentConfigurationChannel, projectId, deploymentId),
  listDeploymentConfigurationOptions: (projectId: string, deploymentId: string, cursor?: string) => ipcRenderer.invoke(listDeploymentConfigurationOptionsChannel, projectId, deploymentId, cursor),
  saveDeploymentDraft: async (projectId: string, deploymentId: string, optionId: string, revision: number, key: string) => {
    if (!navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(saveDeploymentDraftChannel, projectId, deploymentId, optionId, revision, key);
  },
  listDeploymentConfigurationHistory: (projectId: string, deploymentId: string, cursor?: string) => ipcRenderer.invoke(listConfigurationHistoryChannel, projectId, deploymentId, cursor),
  requestModelCheck: async (projectId: string, deploymentId: string, option: string, revision: number, key: string) => {
    if (!navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(requestModelCheckChannel, projectId, deploymentId, option, revision, key);
  },
  modelSecret: async (projectId:string, deploymentId:string, ref:string, change?:{key:string;revision:string}) => {
    if (change && !navigator.userActivation.isActive) return {ok:false,error:'user_action_required'} as const;
    return ipcRenderer.invoke(modelSecretChannel,projectId,deploymentId,ref,change);
  },
  retireConfigurationOption: async (projectId: string, deploymentId: string, option: string, revision: number, key: string) => {
    if (!navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(retireConfigurationOptionChannel, projectId, deploymentId, option, revision, key);
  },
  publishDeploymentRevision: async (projectId: string, deploymentId: string, revision: number, key: string) => {
    if (!navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(publishDeploymentRevisionChannel, projectId, deploymentId, revision, key);
  },
  deploymentRollout: async (projectId: string, id: string, command?: import('@harniqo/client/runtime').RolloutCommand, key?: string) => {
    if (command !== undefined && !navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(rolloutChannel, projectId, id, command, key);
  },
  readDeploymentLifecycle: (projectId: string, id: string) => ipcRenderer.invoke(lifecycleChannel, projectId, id),
  readDeploymentAdmission: (id: string, projectId?: string) => ipcRenderer.invoke(readAdmissionChannel, id, projectId),
  setDeploymentAdmission: async (id: string, mode: DeploymentAdmission['mode'], revision: number, key: string, projectId?: string, connectReleaseId?: string) => {
    if (!navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(setAdmissionChannel, id, mode, revision, key, projectId, connectReleaseId);
  },
  listWorkbenchProjects: (cursor?: string) => ipcRenderer.invoke(listWorkbenchProjectsChannel, cursor),
  selectWorkbenchProject: (scope: string) => ipcRenderer.invoke(selectWorkbenchProjectChannel, scope),
  listHarnessDeployments: () => ipcRenderer.invoke(listHarnessDeploymentsChannel),
  listRuntimeReleases:(cursor?:string)=>ipcRenderer.invoke(runtimeChannel,cursor),
  changeMcpAuthorization:(deploymentId:string,sessionId:string,installationId:string,grantId:string|null)=>
    ipcRenderer.invoke(consentChannel,deploymentId,sessionId,installationId,grantId),
  readSessionCapabilities:(deploymentId:string,sessionId:string)=>ipcRenderer.invoke(capabilityChannel,deploymentId,sessionId),
  listTasks: (filter: import('../shared/interface').TaskFilter, text: string, cursor?: string) =>
    ipcRenderer.invoke(listTasksChannel, filter, text, cursor),
  markTaskRead: async (id: string, revision: number) => {
    if (!navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(markTaskReadChannel, id, revision);
  },
  listQuestions: (cursor?: string) => ipcRenderer.invoke(listQuestionsChannel, cursor),
  answerQuestion: async (id: string, questionId: string, answer: string | string[], reason: string, key: string) => {
    if (!navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(answerQuestionChannel, id, questionId, answer, reason, key);
  },
  listApprovals: (cursor?: string) => ipcRenderer.invoke(listApprovalsChannel, cursor),
  respondApproval: async (id: string, digest: string, decision: 'allow' | 'deny') => {
    if (!navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(respondApprovalChannel, id, digest, decision);
  },
  listSessionBranches: (id: string, cursor?: string) => ipcRenderer.invoke(listSessionBranchesChannel, id, cursor),
  readSessionBranch: (id: string, session: string) => ipcRenderer.invoke(readSessionBranchChannel, id, session),
  readBranchInputs: (runId: string) => ipcRenderer.invoke(readBranchInputsChannel, runId),
  createSessionBranch: async (input: import('../shared/interface').BranchRequest, key: string) => {
    if (!navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(createSessionBranchChannel, input, key);
  },
  listHarnessRuns: (deploymentId: string, cursor?: string, sessionId?: string) => ipcRenderer.invoke(listHarnessRunsChannel, deploymentId, cursor, sessionId),
  startHarnessRun: async (deploymentId: string, input: string, key: string, handles: string[], sessionId: string, transfer = false, requirements:import('../shared/interface').RequiredCapability[] = [], handoffSource?:string) => {
    if (!navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(startHarnessRunChannel, deploymentId, input, key, handles, sessionId, transfer, requirements, handoffSource);
  },
  recoverHarnessSubmission: async (deploymentId: string, ticket: string | null, discard: boolean, draftKey?: string) => {
    if (!navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(recoverHarnessSubmissionChannel, deploymentId, ticket, discard, draftKey);
  },
  readHarnessUpload: (key: string) => ipcRenderer.invoke(readHarnessUploadChannel, key),
  editHarnessUpload: async (key: string) => {
    if (!navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(editHarnessUploadChannel, key);
  },
  selectHarnessFiles: async (deploymentId: string) => {
    if (!navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(selectHarnessFilesChannel, deploymentId);
  },
  removeHarnessFile: (handle: string) => ipcRenderer.invoke(removeHarnessFileChannel, handle),
  clearHarnessFiles: () => ipcRenderer.invoke(clearHarnessFilesChannel),
  runDiagnostic: async (request:import('../shared/interface').DiagnosticAction)=>{
    if (request.action!=='discard' && !navigator.userActivation.isActive)
      return {ok:false,error:'user_action_required'} as const;
    return ipcRenderer.invoke(diagnosticChannel,request);
  },
  experiment: async (request:import('../shared/interface').ExperimentAction)=>{
    if ((request.action==='preview'||request.action==='confirm'||request.action==='control'||request.action==='review'||
      request.action==='rerunPreview'||request.action==='candidateCosts'||request.action==='exportExperiment'||request.action==='exportTrace'||request.action==='exportEvidence') && !navigator.userActivation.isActive)
      return {ok:false,error:'user_action_required'} as const;
    return ipcRenderer.invoke(experimentChannel,request);
  },
  dataset: async (request:import('../shared/interface').DatasetAction)=>{
    if ((request.action==='preview'||request.action==='publish') && !navigator.userActivation.isActive)
      return {ok:false,error:'user_action_required'} as const;
    return ipcRenderer.invoke(datasetChannel,request);
  },
  comparison: async (deploymentId:string, request:import('../shared/interface').ComparisonAction)=>{
    if (['command','review','save','preview','publish','copyPreview','derive','export'].includes(request.action)
        && !navigator.userActivation.isActive)
      return {ok:false,error:'user_action_required'} as const;
    return ipcRenderer.invoke(comparisonChannel,deploymentId,request);
  },
  exportTaskData: async (runId:string,key:string)=>{
    if(!navigator.userActivation.isActive) return {ok:false,error:'user_action_required'} as const;
    return ipcRenderer.invoke(exportTaskChannel,runId,key);
  },
  taskDisposition: async (runId:string,key:string,body:Parameters<DesktopInterface['taskDisposition']>[2])=>{
    if(!navigator.userActivation.isActive) return {ok:false,error:'user_action_required'} as const;
    return ipcRenderer.invoke(dispositionChannel,runId,key,body);
  },
  retentionSettings: async (projectId:string,change?:Parameters<DesktopInterface['retentionSettings']>[1]) => {
    if (change!==undefined && !navigator.userActivation.isActive) return {ok:false,error:'user_action_required'} as const;
    return ipcRenderer.invoke(retentionChannel,projectId,change);
  },
  readAudit: (query:import('@harniqo/client/runtime').AuditQuery) => ipcRenderer.invoke(readAuditChannel,query),
  readTeam: (query:import('@harniqo/client/runtime').TeamQuery | import('../shared/interface').ProjectLabelQuery) => ipcRenderer.invoke(readTeamChannel,query),
  changeTeam: async (body:import('@harniqo/client/runtime').TeamChange) => {
    if (!navigator.userActivation.isActive) return {ok:false,error:'user_action_required'} as const;
    return ipcRenderer.invoke(changeTeamChannel,body);
  },
  usageLimits: (deploymentId: string, change?:Parameters<import('../shared/interface').DesktopInterface['usageLimits']>[1]) => ipcRenderer.invoke(usageLimitsChannel,deploymentId,change),
  readProjectRunBudget: (deploymentId: string) => ipcRenderer.invoke(readProjectBudgetChannel, deploymentId),
  readHarnessRunEvents: (runId: string, after?: number) => ipcRenderer.invoke(readRunEventsChannel, runId, after),
  readHarnessRunUsage: (runId: string, cursor?: string) => ipcRenderer.invoke(readRunUsageChannel, runId, cursor),
  listHarnessInputs: (runId: string) => ipcRenderer.invoke(listHarnessInputsChannel, runId),
  listHarnessArtifacts: (runId: string) => ipcRenderer.invoke(listHarnessArtifactsChannel, runId),
  previewHarnessArtifact: async (runId: string, artifactId: string, sha256: string, page: number, input?: import('../shared/interface').InputReference) => {
    if (!navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(previewHarnessArtifactChannel, runId, artifactId, sha256, page, input);
  },
  saveHarnessArtifact: async (runId: string, artifactId: string, reference: import('../shared/interface').SaveReference) => {
    if (!navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(saveHarnessArtifactChannel, runId, artifactId, reference);
  },
  followHarnessRun: (runId: string, reader: string) => ipcRenderer.invoke(followChannel, runId, reader),
  unfollowHarnessRun: (reader: string) => ipcRenderer.invoke(unfollowChannel, reader),
  readHarnessRun: (runId: string, projection?: 'identity') => ipcRenderer.invoke(readHarnessRunChannel, runId, projection),
  rerunHarnessRun: async (runId:string,revision:number,key:string) => {
    if (!navigator.userActivation.isActive) return {ok:false,error:'user_action_required'} as const;
    return ipcRenderer.invoke(rerunHarnessRunChannel,runId,revision,key);
  },
  stopHarnessRun: async (runId: string, revision: number, key: string, administratorReason?: string) => {
    if (!navigator.userActivation.isActive) return { ok: false, error: 'user_action_required' } as const;
    return ipcRenderer.invoke(stopHarnessRunChannel, runId, revision, key, administratorReason);
  },
});
contextBridge.exposeInMainWorld('harniqo', desktop);
