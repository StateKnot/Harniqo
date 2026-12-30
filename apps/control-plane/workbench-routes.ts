import { retentionSettings,taskDisposition } from './workbench-store/retention.ts';
import { changeTeam, readTeam, readAudit } from './workbench-access/team.ts';
import { WorkbenchAccessError } from './workbench-access/index.ts';
import { usageLimits } from './workbench-usage/limits.ts';
import { createExperiment,listExperiments,readExperiment,previewExperiment } from './workbench-store/experiments.ts';
import {startDispatch,workerAvailable,type Site} from './workbench-worker/dispatch.ts';
import type {HarborConfig} from './workbench-execution/trial-dispatch.ts';
import { experimentReport } from './workbench-store/experiment-report.ts';
import { experimentExecution,experimentUsage } from './workbench-store/experiment-dispatch.ts';
import {verificationArchive} from './workbench-store/verification-archives.ts';
import {trialReviews} from './workbench-store/trial-reviews.ts';
import {validTrialReviewDraft} from '@harniqo/client/runtime';
import type { CreateExperiment,ExperimentDraft,ExperimentCommand } from '@harniqo/client/runtime';
import { evaluationProjects,listDatasets,readDataset,previewDataset,publishDataset } from './workbench-store/datasets.ts';
import type { DatasetImport,PublishDataset } from '@harniqo/client/runtime';
import { comparisonPresets,publishComparisonPreset,comparisonReport } from './workbench-store/comparison-reuse.ts';
import { comparisonAnalysis,reviewComparison } from './workbench-store/comparison-analysis.ts';
import { comparisonDirectory, comparisonRun, createComparison, previewComparison, previewWorkspaces, readComparison, listComparisons, lookupComparisonRerun } from './workbench-store/comparisons.ts';
import type { WorkspaceAvailabilityRequest } from '@harniqo/client/runtime';
import { comparisonExecution } from './workbench-store/comparison-dispatch.ts';
import type { PublishComparisonPreset,ComparisonOrigin,ComparisonReviewDraft,ComparisonCommand,ComparisonDraft } from '@harniqo/client/runtime';
import { changeMcpConsent, cleanupMcp } from './mcp-consent.ts';
import { runtimeCatalog, sessionCapabilities } from './workbench-store/runtime-catalog.ts';
import { markTaskRead, taskPage } from './workbench-store/tasks.ts';
import { createHash, randomUUID } from 'node:crypto';
import { commandReceipt, requestFailure } from './workbench-diagnostics.ts';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { contractValidator } from '@harniqo/contracts/validation';
import { decodeJwt } from 'jose';
import semver from 'semver';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import {
  RunStoreError, interactionInbox, respondInteraction, acceptRun, rerunFailed, listRunTargets, listSessionRuns, lookupRunSubmission, readRunEvents, readRunSnapshot,
  readProjectBudget, readRunUsage, requestRunStop,
} from './workbench-store/index.ts';
import type { Principal, ProjectPrincipal, ReserveAndEnqueue, SubmitRun, StopRequest } from './workbench-store/index.ts';
import { branchInputs, createBranch, listBranches, readBranch, type BranchRequest } from './workbench-store/session-branches.ts';
import { deploymentRollout, readDeploymentLifecycle, requireManagedDeployment, createProjectDeployment, listDeploymentProjects, listProjectDeployments, listMcpInstallations, manageMcpSecret } from './workbench-store/deployment-directory.ts';
import { readDeploymentAdmission, setDeploymentAdmission } from './workbench-store/deployment-admission.ts';
import {
  manageModelSecret, requestModelCheck, configurationHistory, retireConfigurationOption, listConfigurationOptions, readDeploymentConfiguration, saveDeploymentDraft, publishDeploymentRevision,
} from './workbench-store/deployment-configuration.ts';
import {
  grantFirstPreparation, listFirstPreparationMembers, listPreparationMembers, listPreparations, readPreparation, createPreparation, changePreparation,
} from './workbench-store/managed-preparations.ts';
import { ObjectStoreError } from './workbench-assets/object-store.ts';
import type { ObjectStore } from './workbench-assets/object-store.ts';
import { registerAssets } from './workbench-assets/routes.ts';
import { acceptsComponent, supportedPlatform } from '../../packages/contracts/compatibility.ts';

const idempotencyPattern = /^[A-Za-z0-9._:-]{16,128}$/u;
const projectRoute = '/v1/organizations/:organizationId/projects/:projectId';
const sessionRoute = projectRoute + '/sessions/:sessionId';
const runRoute = projectRoute + '/runs/:runId';
const jsonLimit = 400 * 1024;
const validateIdentifier = contractValidator<string>('Identifier');
const validateTimestamp = contractValidator<string>('Timestamp');
type TaskQuery = {text:string;filter?:string;cursor?:string;limit?:number};
const validateTaskSearch = contractValidator<TaskQuery>('TaskSearch');
const validateRerun = contractValidator<{expected_run_revision:number;acknowledge_side_effects:true}>('RerunRequest');
const validateTaskRead = contractValidator<{revision:number}>('TaskRead');
const validateHistoryCursor = contractValidator<string>('RunHistoryCursor');
const validateBranch = contractValidator<BranchRequest>('CreateSessionBranch');
const validateSubmit = contractValidator<SubmitRun>('SubmitRunRequest');
const validateDeploymentCreate = contractValidator<{ name: string }>('CreateProjectDeployment');
const validateAdmissionChange = contractValidator<{ mode: 'accepting' | 'draining'; expected_revision: number; connect_release_id?: string }>('DeploymentAdmissionChange');
const validComparisonReviewDraft=contractValidator<ComparisonReviewDraft>('ComparisonReviewDraft');
const validateComparisonCommand = contractValidator<ComparisonCommand>('ComparisonCommand');
const validateComparisonDraft = contractValidator<ComparisonDraft>('ComparisonDraft');
const validateWorkspaceRequest = contractValidator<WorkspaceAvailabilityRequest>('WorkspaceAvailabilityRequest');
const validateExperimentCommand=contractValidator<ExperimentCommand>('ExperimentCommand');
const validateExperimentDraft=contractValidator<ExperimentDraft>('ExperimentDraft');
const validateCreateExperiment=contractValidator<CreateExperiment>('CreateExperiment');
const validateDataset=contractValidator<DatasetImport>('DatasetImport');
const validatePublishDataset=contractValidator<PublishDataset>('PublishDataset');
const validatePreset=contractValidator<PublishComparisonPreset>('PublishComparisonPreset');
const validateCreateComparison = contractValidator<{draft:ComparisonDraft;snapshot_sha256:string;origin?:ComparisonOrigin}>('CreateComparison');
const validateRollout = contractValidator<object>('RolloutCommand');
const validateDraft = contractValidator<{ expected_revision: number; option_id: string }>('DeploymentConfigurationDraft');
const validateRevokeMcpSecret = contractValidator<{expected_revision:string}>('RevokeMcpSecret');
const validateRevokeModelSecret = contractValidator<{expected_revision:string}>('RevokeModelSecret');
const validateRetirement = contractValidator<{ expected_revision: number; option_id: string }>('RetireConfigurationOption');
const validatePublish = contractValidator<{ expected_revision: number }>('DeploymentConfigurationPublish');
const validatePreparationCreate = contractValidator<{ principal_id: string; deployment_revision_id: string }>('CreateManagedPreparation');
const validatePreparationChange = contractValidator<{ expected_revision: number }>('ChangeManagedPreparation');
const validateAnswer = contractValidator<{ answers: { value: string | string[] | boolean }[]; takeover_reason?: string }>('InputResponse');
const validateApproval = contractValidator('ApprovalResponse');
const validateStop = contractValidator<StopRequest>('StopRequest');
const validateHandshake = contractValidator<DesktopHandshake>('DesktopHandshakeRequest');
const validateProblem = contractValidator('Problem');
type EventPage = {
  run_id: string;
  events: {
    run_id: string; seq: number;
    source?: { run_id: string; scope: { organization_id: string; project_id: string } };
  }[];
  next_after: number;
  has_more: boolean;
};
const responseValidators = {
  RuntimeCatalogPage:contractValidator('RuntimeCatalogPage'),
  McpConsentResult:contractValidator('McpConsentResult'),
  SessionCapabilities:contractValidator('SessionCapabilities'),
  InputInbox: contractValidator('InputInbox'),
  ApprovalInbox: contractValidator('ApprovalInbox'),
  InteractionReceipt: contractValidator('InteractionReceipt'),
  SessionBranch: contractValidator('SessionBranch'),
  SessionBranchReceipt: contractValidator('SessionBranchReceipt'),
  SessionBranchPage: contractValidator('SessionBranchPage'),
  InputSnapshotResponse: contractValidator('InputSnapshotResponse'),
  CreatedProjectDeployment: contractValidator('CreatedProjectDeployment'),
  PreparationMemberPage: contractValidator('PreparationMemberPage'),
  ManagedPreparationPage: contractValidator('ManagedPreparationPage'),
  ManagedPreparation: contractValidator('ManagedPreparation'),
  DeploymentConfiguration: contractValidator('DeploymentConfiguration'),
  ModelSecretInfo: contractValidator('ModelSecretInfo'),
  ModelCheck: contractValidator('ModelCheck'),
  ConfigurationHistoryPage: contractValidator('ConfigurationHistoryPage'),
  ConfigurationOptionPage: contractValidator('ConfigurationOptionPage'),
  DeploymentProjectPage: contractValidator('DeploymentProjectPage'),
  McpSecretInfo: contractValidator('McpSecretInfo'),
  McpInstallationPage: contractValidator('McpInstallationPage'),
  ProjectDeploymentPage: contractValidator('ProjectDeploymentPage'),
  ExperimentManifest:contractValidator('ExperimentManifest'),
  VerificationArchive:contractValidator('VerificationArchive'),
  TrialReviewPage:contractValidator('TrialReviewPage'),
  TrialReview:contractValidator('TrialReview'),
  ExperimentUsage:contractValidator('ExperimentUsage'),
  ExperimentReport:contractValidator('ExperimentReport'),
  ExperimentProgress:contractValidator('ExperimentProgress'),
  ExperimentPage:contractValidator('ExperimentPage'),
  Experiment:contractValidator('Experiment'),
  EvaluationProjects:contractValidator('EvaluationProjects'),
  DatasetPage:contractValidator('DatasetPage'),
  DatasetDetail:contractValidator('DatasetDetail'),
  DatasetPreview:contractValidator('DatasetPreview'),
  DatasetVersion:contractValidator('DatasetVersion'),
  ComparisonPreset: contractValidator('ComparisonPreset'),
  ComparisonPresets: contractValidator('ComparisonPresets'),
  ComparisonReport: contractValidator('ComparisonReport'),
  ComparisonAnalysis: contractValidator('ComparisonAnalysis'),
  ComparisonReview: contractValidator('ComparisonReview'),
  ComparisonDirectory: contractValidator('ComparisonDirectory'),
  ComparisonRun: contractValidator('ComparisonRun'),
  ComparisonProgress: contractValidator('ComparisonProgress'),
  ComparisonPlan: contractValidator('ComparisonPlan'),
  WorkspaceAvailability: contractValidator('WorkspaceAvailability'),
  Comparison: contractValidator('Comparison'),
  ComparisonPage: contractValidator('ComparisonPage'),
  RolloutStatus: contractValidator('RolloutStatus'),
  DeploymentLifecycle: contractValidator('DeploymentLifecycle'),
  DeploymentAdmission: contractValidator('DeploymentAdmission'),
  WorkbenchDeploymentList: contractValidator('WorkbenchDeploymentList'),
  AcceptedRun: contractValidator('AcceptedRun'),
  StopReceipt: contractValidator('StopReceipt'),
  RunSnapshot: contractValidator('RunSnapshot'),
  TaskPage: contractValidator('TaskPage'),
  TaskReadReceipt: contractValidator('TaskReadReceipt'),
  RunHistoryPage: contractValidator('RunHistoryPage'),
  EventPage: contractValidator<EventPage>('EventPage'),
  DispositionImpact: contractValidator('DispositionImpact'),
  RetentionSettings: contractValidator('RetentionSettings'),
  AuditPage: contractValidator('AuditPage'),
  TeamPage: contractValidator('TeamPage'),
  TeamReceipt: contractValidator('TeamReceipt'),
  UsageLimits: contractValidator('UsageLimits'),
  ProjectRunBudget: contractValidator('ProjectRunBudget'),
  RunUsagePage: contractValidator('RunUsagePage'),
};

type DesktopHandshake = {
  software_version: string;
  supported_contract_versions: string[];
};

export type PlatformMetadata = {
  platform_id: string;
  platform_epoch: string;
  build_id: string;
  software_version: string;
  selected_contract_version: string;
  supported_contract_versions: string[];
  minimum_component_versions: { desktop: string; runner: string; execution_agent: string };
  feature_flags: string[];
};

type RouteParams = Record<string, unknown>;

export type WorkbenchOptions = {
  writeDiagnostic?: (line: string) => void;
  ready?: () => Promise<boolean>;
  canaryMember?: string;
  activateReplica?: (instance?:string) => Promise<void>;
  harbor?:HarborConfig;
  site?:Site;
  mcpDirectory?:string;
  db: Kysely<unknown>;
  authenticate: (authorization: string | undefined, phase?: 'recheck') => Promise<Principal>;
  reserveAndEnqueue: ReserveAndEnqueue;
  platform: unknown;
  assets?: ObjectStore;
  close?: () => Promise<void>;
};

const problems = {
  UNAUTHENTICATED: [401, 'Authentication is required.'],
  FORBIDDEN: [403, 'Access is not granted.'],
  NOT_FOUND: [404, 'The requested resource is unavailable.'],
  VALIDATION_FAILED: [400, 'The request does not match the workbench API.'],
  CAPABILITY_UNSUPPORTED: [422, 'The selected deployment does not support the required capabilities.'],
  VERSION_INCOMPATIBLE: [409, 'This desktop and platform do not share a supported version.'],
  IDEMPOTENCY_CONFLICT: [409, 'This command key has been used for another request.'],
  REVISION_CONFLICT: [409, 'The resource revision has changed.'],
  MODEL_CHECK_REQUIRED: [409, 'The saved draft requires a current successful model check.'],
  CONFIGURATION_UNAVAILABLE: [409, 'The selected runtime configuration is unavailable.'],
  PLATFORM_DRAINING: [409, 'The platform is draining and cannot accept new work.'],
  DEPLOYMENT_DRAINING: [409, 'This deployment is draining and cannot accept new Runs.'],
  BUDGET_EXCEEDED: [409, 'The project has no remaining execution budget.'],
  QUOTA_EXCEEDED: [429, 'The organization, project or session has reached a request or execution limit.'],
  INTERACTION_EXPIRED: [410, 'The interaction is no longer actionable. Refresh its current state.'],
  CURSOR_EXPIRED: [410, 'This event cursor has expired. Read the Run snapshot before continuing.'],
  ARTIFACT_NOT_READY: [409, 'The requested file has not completed verification.'],
  UPLOAD_EXPIRED: [410, 'The upload has expired. Select the file again to start a new upload.'],
  UPSTREAM_UNAVAILABLE: [503, 'A required platform resource is temporarily unavailable.'],
  INTERNAL_ERROR: [500, 'The platform could not complete the request.'],
} as const;

type ProblemCode = keyof typeof problems;
export class WorkbenchProblem extends Error {
  readonly code: ProblemCode;

  constructor(code: ProblemCode) {
    super(code);
    this.code = code;
  }
}

function problemCode(error: unknown): ProblemCode {
  // If PostgreSQL closes during COMMIT, the driver's ROLLBACK can report a
  // connection failure without the original SQLSTATE. Acceptance is unknown.
  if (error instanceof Error && (error.message === 'Connection terminated unexpectedly'
    || error.message === 'Client has encountered a connection error and is not queryable')) return 'UPSTREAM_UNAVAILABLE';
  if (error instanceof Error && 'code' in error) {
    if (typeof error.code === 'string' && (/^08[A-Z0-9]{3}$/u.test(error.code)
      || ['57P01','57P02','57P03','ECONNREFUSED','ECONNRESET','ETIMEDOUT'].includes(error.code))) return 'UPSTREAM_UNAVAILABLE';
    if (error.code==='HQ108') return 'QUOTA_EXCEEDED';
    if (error.code==='HQ109') return 'IDEMPOTENCY_CONFLICT';
    if (error.code==='HQ400') return 'VALIDATION_FAILED';
    if (error.code==='HQ404') return 'NOT_FOUND';
    if (error.code==='HQ403') return 'FORBIDDEN';
  }
  if (error instanceof Error && 'code' in error && error.code==='HQ106') return 'PLATFORM_DRAINING';
  if (error instanceof Error && 'code' in error && error.code==='HQ064') return 'MODEL_CHECK_REQUIRED';
  if (error instanceof Error && 'code' in error && error.code==='HQ062') return 'REVISION_CONFLICT';
  if (error instanceof Error && 'code' in error && error.code==='HQ051') return 'CAPABILITY_UNSUPPORTED';
  if (error instanceof ObjectStoreError) return 'UPSTREAM_UNAVAILABLE';
  if (error instanceof WorkbenchProblem || error instanceof RunStoreError) return error.code;
  // The Access and queue modules expose only these stable failure codes.
  if (error instanceof Error && 'code' in error
    && (error.code === 'UNAUTHENTICATED' || error.code === 'FORBIDDEN' || error.code === 'BUDGET_EXCEEDED'
      || error.code === 'QUOTA_EXCEEDED' || error.code === 'UPSTREAM_UNAVAILABLE')) return error.code;
  if (error instanceof Error && 'statusCode' in error
    && (error.statusCode === 400 || error.statusCode === 413 || error.statusCode === 415)) return 'VALIDATION_FAILED';
  return 'INTERNAL_ERROR';
}

function setResponseHeaders(reply: FastifyReply): void {
  reply.type('application/json').header('cache-control', 'no-store').header('x-content-type-options', 'nosniff');
}

function sendProblem(reply: FastifyReply, code: ProblemCode) {
  for (const header of ['content-length', 'content-range', 'content-disposition', 'etag', 'accept-ranges']) reply.removeHeader(header);
  const [status, message] = problems[code];
  const problem = {
    code, request_id: reply.request.id, message,
    retry_class: code === 'UPSTREAM_UNAVAILABLE' ? 'idempotent_transport'
      : (code === 'CURSOR_EXPIRED' || code === 'REVISION_CONFLICT') ? 'after_reconciliation' : 'never',
  };
  if (!validateProblem(problem)) throw new Error('invalid_workbench_problem');
  if (code === 'UNAUTHENTICATED') reply.header('www-authenticate', 'Bearer');
  setResponseHeaders(reply);
  return reply.code(status).send(problem);
}

function identifier(value: unknown): string {
  if (!validateIdentifier(value)) throw new WorkbenchProblem('VALIDATION_FAILED');
  return value;
}

function scopeFor(auth: Principal, params: RouteParams): ProjectPrincipal {
  const organizationId = identifier(params.organizationId);
  if (organizationId !== auth.organizationId) throw new WorkbenchProblem('FORBIDDEN');
  return { ...auth, projectId: identifier(params.projectId) };
}

function idempotencyKey(request: FastifyRequest): string {
  const value = request.headers['idempotency-key'];
  if (typeof value !== 'string' || !idempotencyPattern.test(value)) throw new WorkbenchProblem('VALIDATION_FAILED');
  return value;
}

function queryInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  const number = typeof value === 'string' && /^\d{1,16}$/u.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new WorkbenchProblem('VALIDATION_FAILED');
  return number;
}

function directoryFilter(query: Record<string,unknown>) {
  const {project_id,...rest} = query;
  return {project: project_id === undefined ? null : identifier(project_id), rest};
}

function idPage(query: Record<string, unknown>) {
  if (Object.keys(query).some(key => key !== 'cursor' && key !== 'limit')) throw new WorkbenchProblem('VALIDATION_FAILED');
  return {
    cursor: query.cursor === undefined ? null : identifier(query.cursor),
    limit: queryInteger(query.limit, 20, 1, 50),
  };
}

function streamPosition(query: Record<string, unknown>, header: string | string[] | undefined): number {
  if (Object.keys(query).some(key => key !== 'after')
    || (header !== undefined && (typeof header !== 'string' || !/^(0|[1-9]\d*)$/u.test(header)))) {
    throw new WorkbenchProblem('VALIDATION_FAILED');
  }
  const resumed = queryInteger(header, 0, 0, Number.MAX_SAFE_INTEGER);
  const after = queryInteger(query.after, resumed, 0, Number.MAX_SAFE_INTEGER);
  if (header !== undefined && after !== resumed) throw new WorkbenchProblem('VALIDATION_FAILED');
  return after;
}

async function readStreamPage(db: Kysely<unknown>, scope: ProjectPrincipal, runId: string, after: number) {
  const page = await readRunEvents(db, scope, runId, after, 8);
  if (!responseValidators.EventPage(page) || page.run_id !== runId
    || page.next_after !== (page.events.at(-1)?.seq ?? after) || (page.has_more && !page.events.length)) {
    throw new WorkbenchProblem('INTERNAL_ERROR');
  }
  for (const [index, event] of page.events.entries()) {
    if (event.run_id !== runId || event.seq !== after + index + 1) throw new WorkbenchProblem('INTERNAL_ERROR');
    const source = event.source;
    if (source && (source.run_id.toLowerCase() !== runId || source.scope.organization_id.toLowerCase() !== scope.organizationId
      || source.scope.project_id.toLowerCase() !== scope.projectId.toLowerCase())) throw new WorkbenchProblem('INTERNAL_ERROR');
  }
  return page;
}

function queryOptIn(query: Record<string, unknown>, name: string, allowed: readonly string[] = [name]): boolean {
  if (Object.entries(query).some(([key, value]) => !allowed.includes(key) || value !== 'true')) {
    throw new WorkbenchProblem('VALIDATION_FAILED');
  }
  return query[name] === 'true';
}

function readHistoryCursor(value: unknown, sessionId: string) {
  if (value === undefined) return;
  if (!validateHistoryCursor(value)) throw new WorkbenchProblem('VALIDATION_FAILED');
  const decoded = Buffer.from(value, 'base64url');
  const [session, acceptedAt, id, ...extra] = decoded.toString('utf8').split('|');
  if (decoded.toString('base64url') !== value || extra.length || session !== sessionId
    || !validateTimestamp(acceptedAt) || !validateIdentifier(id)) {
    throw new WorkbenchProblem('VALIDATION_FAILED');
  }
  return { acceptedAt, id };
}

function sendContract(reply: FastifyReply, definition: keyof typeof responseValidators, value: unknown, status = 200) {
  if (!responseValidators[definition](value)) throw new WorkbenchProblem('INTERNAL_ERROR');
  return reply.code(status).send(value);
}

export async function registerWorkbench(server: FastifyInstance, options: WorkbenchOptions): Promise<void> {
  const { db, authenticate, reserveAndEnqueue, platform } = options;
  if (!supportedPlatform(platform)
    || !semver.valid(platform.minimum_component_versions.desktop)
    || !semver.valid(platform.software_version)) throw new Error('invalid_workbench_platform');

  const member = options.canaryMember;
  if (member !== undefined && (member.split('/').length !== 2 || !member.split('/').every(id => validateIdentifier(id)))) {
    throw new Error('invalid_canary_member');
  }
  const authByRequest = new WeakMap<FastifyRequest, Principal>();
  const principal = (request: FastifyRequest) => {
    const auth = authByRequest.get(request);
    if (!auth) throw new WorkbenchProblem('UNAUTHENTICATED');
    return auth;
  };
  server.setGenReqId(() => randomUUID());
  const write = options.writeDiagnostic ?? console.log;
  server.setErrorHandler((error, request, reply) => {
    if (reply.raw.headersSent) { reply.raw.destroy(); return reply; }
    const code = problemCode(error);
    if (code === 'QUOTA_EXCEEDED' && error instanceof WorkbenchAccessError) {
      reply.header('x-harniqo-limit-scope', 'organization-requests');
    }
    requestFailure(write, request.id, problems[code][0], code);
    reply.header('x-request-id', request.id);
    return sendProblem(reply, code);
  });
  if (options.close) server.addHook('onClose', options.close);
  server.addHook('onRequest', async (request, reply) => {
    setResponseHeaders(reply);
    reply.header('x-request-id', request.id);
    if (request.protocol !== 'https') throw new WorkbenchProblem('UNAUTHENTICATED');
    const actor = await authenticate(request.headers.authorization);
    if (member !== undefined) {
      if (member !== actor.organizationId + '/' + actor.principalId) throw new WorkbenchProblem('FORBIDDEN');
      const route = request.method + ' ' + request.routeOptions.url;
      if (!['GET /v1/meta', 'POST /v1/handshakes', 'GET /v1/workbench/deployments'].includes(route)) {
        throw new WorkbenchProblem('UPSTREAM_UNAVAILABLE');
      }
      reply.header('x-harniqo-canary', 'restricted');
    }
    authByRequest.set(request, actor);
  });
  if (options.assets) await registerAssets(server, db, options.assets, request => authenticate(request.headers.authorization, 'recheck'));

  // Bound retained DB pages, sockets and outstanding reads on each API process.
  const streams = new Map<AbortController, string>();
  let closing = false;
  server.addHook('preClose', async () => {
    closing = true;
    for (const stream of streams.keys()) stream.abort();
  });

  server.get<{Querystring:Record<string,unknown>}>('/v1/workbench/audit',async(request,reply)=>{
    return sendContract(reply,'AuditPage',await readAudit(db,principal(request),request.query));
  });
  server.get<{Querystring:Record<string,unknown>}>('/v1/workbench/team',async(request,reply)=>{
    return sendContract(reply,'TeamPage',await readTeam(db,principal(request),request.query));
  });
  server.post<{Querystring:Record<string,unknown>}>('/v1/workbench/team',{bodyLimit:4096},async(request,reply)=>{
    if(Object.keys(request.query).length) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply,'TeamReceipt',await changeTeam(db,principal(request),idempotencyKey(request),request.body));
  });
  server.get('/v1/meta', async () => platform);
  server.post('/v1/handshakes', { bodyLimit: 8192 }, async (request) => {
    const handshake = request.body;
    if (!validateHandshake(handshake) || !semver.valid(handshake.software_version)) {
      throw new WorkbenchProblem('VALIDATION_FAILED');
    }
    if (!acceptsComponent(platform,'desktop',handshake.software_version,handshake.supported_contract_versions)) {
      throw new WorkbenchProblem('VERSION_INCOMPATIBLE');
    }
    return platform;
  });

  server.get<{Querystring:Record<string,unknown>}>('/v1/workbench/harness-releases',async(request,reply)=>{
    const {cursor,limit}=idPage(request.query);
    return sendContract(reply,'RuntimeCatalogPage',await runtimeCatalog(db,principal(request),cursor,limit));
  });
  const epoch=platform.platform_epoch;
  // SaaS APIs enqueue only. Dedicated workers own queue polling and Harbor.
  const local=options.site ? undefined : startDispatch(options,epoch);
  if (local) server.addHook('preClose',async()=>local.close());
  async function requireDispatcher(trial:boolean) {
    if (options.site ? !await workerAvailable(db) : trial && !local?.trials)
      throw new WorkbenchProblem('UPSTREAM_UNAVAILABLE');
  }
  const directory=options.mcpDirectory;
  if(directory) {
    let running:Promise<unknown>|undefined;
    const timer=setInterval(()=>{
      if(!running) running=cleanupMcp(db,directory,null)
        .catch(()=>console.error('MCP credential cleanup deferred.')).finally(()=>{running=undefined;});
    },15000);
    timer.unref();
    server.addHook('preClose',async()=>{clearInterval(timer);await running;});
  }
  server.post<ConfigurationRequest>(sessionRoute+'/mcp-authorizations',{bodyLimit:8192},async(request,reply)=>{
    if(Object.keys(request.query).length) throw new WorkbenchProblem('VALIDATION_FAILED');
    const scope=scopeFor(principal(request),request.params);
    return sendContract(reply,'McpConsentResult',await changeMcpConsent(db,directory,scope,identifier(request.params.sessionId),request.body));
  });
  server.get<ConfigurationRequest>(sessionRoute+'/capabilities',async(request,reply)=>{
    if (Object.keys(request.query).length) throw new WorkbenchProblem('VALIDATION_FAILED');
    const scope=scopeFor(principal(request),request.params);
    return sendContract(reply,'SessionCapabilities',await sessionCapabilities(db,scope,identifier(request.params.sessionId)));
  });

  async function tasks(request: FastifyRequest, reply: FastifyReply, query: TaskQuery, project: string | null) {
    const auth = principal(request);
    const {filter='all', text, limit=20} = query;
    const scope = createHash('sha256').update(JSON.stringify([auth.organizationId,auth.principalId,filter,text,...(project ? [project] : [])])).digest('base64url');
    const page = await taskPage(db,auth,filter,text,limit,readHistoryCursor(query.cursor,scope),project);
    const last = page.items[limit-1];
    const result = page.items.length>limit && last ? {...page,items:page.items.slice(0,limit),
      next_cursor:Buffer.from([scope,last.accepted_at,last.id].join('|')).toString('base64url')} : page;
    if (request.method==='GET') {
      // Re-read under today's grants even on a conditional poll.
      const tag = '"' + createHash('sha256').update(JSON.stringify([scope,result])).digest('hex') + '"';
      reply.header('etag',tag);
      if (request.headers['if-none-match']===tag) return reply.code(304).send();
    }
    return sendContract(reply,'TaskPage',result);
  }
  server.get<{Querystring:Record<string,unknown>}>('/v1/workbench/tasks',async (request,reply) => {
    const {project,rest}=directoryFilter(request.query);
    const {filter='all',cursor,limit}=rest;
    if (Object.keys(rest).some(k=>!['filter','limit','cursor'].includes(k))
      || typeof filter!=='string' || !['all','active','waiting','attention','completed','unread','archived'].includes(filter)
      || (cursor!==undefined && typeof cursor!=='string')) throw new WorkbenchProblem('VALIDATION_FAILED');
    return tasks(request,reply,{filter,text:'',limit:queryInteger(limit,20,1,50),...(cursor===undefined?{}:{cursor})},project);
  });
  server.post<{Querystring:Record<string,unknown>}>('/v1/workbench/tasks/search',{bodyLimit:4096},async (request,reply) => {
    const {project,rest}=directoryFilter(request.query);
    if (Object.keys(rest).length || !validateTaskSearch(request.body)
      || !request.body.text.trim() || /[\p{Cc}\p{Cs}]/u.test(request.body.text)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return tasks(request,reply,request.body,project);
  });
  server.post<ConfigurationRequest>(runRoute+'/disposition',{bodyLimit:1024},async (request,reply)=>{
    if(Object.keys(request.query).length) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply,'DispositionImpact',await taskDisposition(db,scopeFor(principal(request),request.params),
      identifier(request.params.runId),idempotencyKey(request),request.body));
  });
  server.post<ConfigurationRequest>(runRoute+'/read',{bodyLimit:1024},async (request,reply) => {
    if (Object.keys(request.query).length || !validateTaskRead(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply,'TaskReadReceipt',await markTaskRead(db,scopeFor(principal(request),request.params),
      identifier(request.params.runId),request.body.revision));
  });

  server.get<{ Querystring: Record<string, unknown> }>('/v1/workbench/input-requests', async (request, reply) => {
    const {project,rest}=directoryFilter(request.query);
    const { cursor, limit } = idPage(rest);
    return sendContract(reply, 'InputInbox', await interactionInbox(db, principal(request), cursor, limit, 'question', project));
  });
  server.post<{ Params: RouteParams }>(projectRoute + '/input-requests/:inputId/responses', { bodyLimit: 65536 }, async (request, reply) => {
    const scope = scopeFor(principal(request), request.params);
    const body = request.body;
    const readable = (text: string) => !!text.trim() && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(text.replace(/[\r\n\t]/gu, ''));
    if (!validateAnswer(body) || body.answers.length !== 1 || (body.takeover_reason !== undefined && !readable(body.takeover_reason))
      || body.answers.some(({ value }) => typeof value === 'string' ? !readable(value) : !Array.isArray(value) || !value.every(readable))) {
      throw new WorkbenchProblem('VALIDATION_FAILED');
    }
    const receipt = await respondInteraction(db, scope, identifier(request.params.inputId), idempotencyKey(request), body, 'question');
    return sendContract(reply, 'InteractionReceipt', receipt, 202);
  });

  server.get<{ Querystring: Record<string, unknown> }>('/v1/workbench/approvals', async (request, reply) => {
    const {project,rest}=directoryFilter(request.query);
    const { cursor, limit } = idPage(rest);
    return sendContract(reply, 'ApprovalInbox', await interactionInbox(db, principal(request), cursor, limit, 'approval', project));
  });
  server.post<{ Params: RouteParams }>(projectRoute + '/approvals/:approvalId/responses', { bodyLimit: 4096 }, async (request, reply) => {
    const scope = scopeFor(principal(request), request.params);
    if (!validateApproval(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    const receipt = await respondInteraction(db, scope, identifier(request.params.approvalId), idempotencyKey(request), request.body, 'approval');
    return sendContract(reply, 'InteractionReceipt', receipt, 202);
  });

  server.get<{ Querystring: Record<string, unknown> }>('/v1/workbench/deployments', async (request, reply) => {
    const {project,rest}=directoryFilter(request.query);
    const includeHistory = queryOptIn(rest, 'include_history');
    const deployments = await listRunTargets(db, principal(request), platform.platform_epoch, includeHistory, includeHistory, project);
    return sendContract(reply, 'WorkbenchDeploymentList', { deployments: deployments.map(({ has_previous_sessions, ...target }) => ({ ...target,
      ...(has_previous_sessions ? { has_previous_sessions: true } : {}),
      can_upload: Boolean(options.assets && target.can_upload) })) });
  });
  server.get<{ Querystring: Record<string, unknown> }>('/v1/workbench/deployment-projects', async (request, reply) => {
    const {project,rest}=directoryFilter(request.query);
    const { cursor, limit } = idPage(rest);
    return sendContract(reply, 'DeploymentProjectPage', await listDeploymentProjects(db, principal(request), cursor, limit, project));
  });
  server.get<{Querystring:Record<string,unknown>}>('/v1/workbench/evaluation-projects',async(request,reply)=>{
    const {project,rest}=directoryFilter(request.query);
    const {cursor,limit}=idPage(rest);
    return sendContract(reply,'EvaluationProjects',await evaluationProjects(db,principal(request),cursor,limit, project));
  });
  const experiments=projectRoute+'/experiments';
  server.get<{Params:RouteParams;Querystring:Record<string,unknown>}>(experiments,async(request,reply)=>{
    const {cursor,limit}=idPage(request.query);
    return sendContract(reply,'ExperimentPage',await listExperiments(db,scopeFor(principal(request),request.params),cursor,limit));
  });
  server.get<{Params:RouteParams}>(experiments+'/:experimentId',async(request,reply)=>{
    return sendContract(reply,'Experiment',await readExperiment(db,scopeFor(principal(request),request.params),
      identifier(request.params.experimentId)));
  });
  server.post<{Params:RouteParams}>(experiments+'/preview',{bodyLimit:32768},async(request,reply)=>{
    const scope=scopeFor(principal(request),request.params);
    idempotencyKey(request);
    if(!validateExperimentDraft(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply,'ExperimentManifest',await previewExperiment(db,scope,request.body,platform.platform_epoch));
  });
  server.post<{Params:RouteParams}>(experiments,{bodyLimit:32768},async(request,reply)=>{
    const scope=scopeFor(principal(request),request.params);
    if(!validateCreateExperiment(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply,'Experiment',await createExperiment(db,scope,idempotencyKey(request),request.body,platform.platform_epoch));
  });
  server.get<{Params:RouteParams;Querystring:Record<string,unknown>}>(experiments+'/:experimentId/usage',async(request,reply)=>{
    if(Object.keys(request.query).some(k=>k!=='after')) throw new WorkbenchProblem('VALIDATION_FAILED');
    const after=queryInteger(request.query.after,0,0,4095);
    return sendContract(reply,'ExperimentUsage',await experimentUsage(db,scopeFor(principal(request),request.params),
      identifier(request.params.experimentId),after));
  });
  server.get<{Params:RouteParams}>(experiments+'/:experimentId/report',async(request,reply)=>{
    return sendContract(reply,'ExperimentReport',await experimentReport(db,scopeFor(principal(request),request.params),
      identifier(request.params.experimentId),options.assets));
  });
  server.get<{Params:RouteParams}>(experiments+'/:experimentId/evidence/:verificationId',async(request,reply)=>{
    return sendContract(reply,'VerificationArchive',await verificationArchive(db,scopeFor(principal(request),request.params),
      identifier(request.params.experimentId),identifier(request.params.verificationId)));
  });
  const reviews=experiments+'/:experimentId/reviews';
  server.get<{Params:RouteParams;Querystring:Record<string,unknown>}>(reviews,async(request,reply)=>{
    if(request.query.ordinal===undefined || Object.keys(request.query).some(k=>k!=='ordinal' && k!=='before'))
      throw new WorkbenchProblem('VALIDATION_FAILED');
    const ordinal=queryInteger(request.query.ordinal,0,1,4096);
    const before=queryInteger(request.query.before,0,1,2147483647);
    return sendContract(reply,'TrialReviewPage',await trialReviews(db,scopeFor(principal(request),request.params),
      identifier(request.params.experimentId),ordinal,{before}));
  });
  server.post<{Params:RouteParams}>(reviews,{bodyLimit:8192},async(request,reply)=>{
    if(!validTrialReviewDraft(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply,'TrialReview',await trialReviews(db,scopeFor(principal(request),request.params),
      identifier(request.params.experimentId),request.body.ordinal,{key:idempotencyKey(request),body:request.body}));
  });
  const experimentExecutionPath=experiments+'/:experimentId/execution';
  server.get<{Params:RouteParams}>(experimentExecutionPath,async(request,reply)=>{
    return sendContract(reply,'ExperimentProgress',await experimentExecution(db,scopeFor(principal(request),request.params),
      identifier(request.params.experimentId),epoch));
  });
  server.post<{Params:RouteParams}>(experimentExecutionPath,{bodyLimit:8192},async(request,reply)=>{
    const scope=scopeFor(principal(request),request.params);
    if(!validateExperimentCommand(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    if(['start','resume'].includes(request.body.action)) await requireDispatcher(true);
    const progress=await experimentExecution(db,scope,identifier(request.params.experimentId),
      epoch,{key:idempotencyKey(request),body:request.body});
    if(progress.state==='running') local?.trials?.();
    return sendContract(reply,'ExperimentProgress',progress);
  });
  const datasets=projectRoute+'/datasets';
  server.get<{Params:RouteParams;Querystring:Record<string,unknown>}>(datasets,async(request,reply)=>{
    const {cursor,limit}=idPage(request.query);
    return sendContract(reply,'DatasetPage',await listDatasets(db,scopeFor(principal(request),request.params),cursor,limit));
  });
  server.get<{Params:RouteParams}>(datasets+'/:datasetId',async(request,reply)=>{
    return sendContract(reply,'DatasetDetail',await readDataset(db,scopeFor(principal(request),request.params),identifier(request.params.datasetId)));
  });
  server.post<{Params:RouteParams}>(datasets+'/preview',{bodyLimit:1048576},async(request,reply)=>{
    const scope=scopeFor(principal(request),request.params);
    idempotencyKey(request);
    if(!validateDataset(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply,'DatasetPreview',await previewDataset(db,scope,request.body));
  });
  server.post<{Params:RouteParams}>(datasets,{bodyLimit:1052672},async(request,reply)=>{
    const scope=scopeFor(principal(request),request.params);
    if(!validatePublishDataset(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply,'DatasetVersion',await publishDataset(db,scope,idempotencyKey(request),request.body));
  });
  server.post<{Params:RouteParams}>(projectRoute+'/execution-workspaces/preview',{bodyLimit:16384},async(request,reply)=>{
    const scope=scopeFor(principal(request),request.params);
    idempotencyKey(request);
    if(!validateWorkspaceRequest(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply,'WorkspaceAvailability',await previewWorkspaces(db,scope,request.body,platform.platform_epoch));
  });
  server.post<{Params:RouteParams}>(projectRoute+'/comparisons/preview',{bodyLimit:524288},async(request,reply)=>{
    const scope=scopeFor(principal(request),request.params);
    idempotencyKey(request);
    if(!validateComparisonDraft(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply,'ComparisonPlan',await previewComparison(db,scope,request.body,platform.platform_epoch));
  });
  server.post<{Params:RouteParams}>(projectRoute+'/comparisons',{bodyLimit:524288},async(request,reply)=>{
    const scope=scopeFor(principal(request),request.params);
    if(!validateCreateComparison(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply,'Comparison',await createComparison(db,scope,idempotencyKey(request),request.body,platform.platform_epoch));
  });
  server.get<{Params:RouteParams;Querystring:Record<string,unknown>}>(projectRoute+'/comparisons',async(request,reply)=>{
    const {cursor,limit}=idPage(request.query);
    return sendContract(reply,'ComparisonPage',await listComparisons(db,scopeFor(principal(request),request.params),cursor,limit));
  });
  server.get<{Querystring:Record<string,unknown>}>('/v1/workbench/comparisons',async(request,reply)=>{
    const {project,rest}=directoryFilter(request.query);
    const {cursor,limit}=idPage(rest);
    return sendContract(reply,'ComparisonDirectory',await comparisonDirectory(db,principal(request),cursor,limit, project));
  });
  server.get<{Params:RouteParams;Querystring:Record<string,unknown>}>(
    projectRoute+'/comparisons/:comparisonId/runs/:runId',async(request,reply)=>{
      const {before}=request.query;
      if(Object.keys(request.query).some(k=>k!=='before') || (before!==undefined &&
        (typeof before!=='string'||!/^[1-9][0-9]*$/.test(before)||!Number.isSafeInteger(Number(before)))))
        throw new WorkbenchProblem('VALIDATION_FAILED');
      return sendContract(reply,'ComparisonRun',await comparisonRun(db,scopeFor(principal(request),request.params),
        identifier(request.params.comparisonId),identifier(request.params.runId),before===undefined?null:Number(before)));
    });
  server.get<{Params:RouteParams;Querystring:Record<string,unknown>}>(projectRoute+'/comparison-presets',async(request,reply)=>{
    const {cursor,limit}=idPage(request.query);
    return sendContract(reply,'ComparisonPresets',await comparisonPresets(db,scopeFor(principal(request),request.params),cursor,limit));
  });
  server.post<{Params:RouteParams}>(projectRoute+'/comparison-presets',{bodyLimit:4096},async(request,reply)=>{
    const scope=scopeFor(principal(request),request.params);
    if(!validatePreset(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply,'ComparisonPreset',await publishComparisonPreset(db,scope,idempotencyKey(request),request.body));
  });
  server.get<{Params:RouteParams}>(projectRoute+'/comparisons/:comparisonId/report',async(request,reply)=>{
    return sendContract(reply,'ComparisonReport',await comparisonReport(db,scopeFor(principal(request),request.params),
      identifier(request.params.comparisonId)));
  });
  const reviewPath=projectRoute+'/comparisons/:comparisonId/reviews';
  server.get<{Params:RouteParams;Querystring:Record<string,unknown>}>(reviewPath,async(request,reply)=>{
    const {cursor,limit}=idPage(request.query);
    return sendContract(reply,'ComparisonAnalysis',await comparisonAnalysis(db,scopeFor(principal(request),request.params),
      identifier(request.params.comparisonId),cursor,limit));
  });
  server.post<{Params:RouteParams}>(reviewPath,{bodyLimit:32768},async(request,reply)=>{
    const scope=scopeFor(principal(request),request.params);
    if(!validComparisonReviewDraft(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply,'ComparisonReview',await reviewComparison(db,scope,identifier(request.params.comparisonId),
      idempotencyKey(request),request.body));
  });
  const executionPath=projectRoute+'/comparisons/:comparisonId/execution';
  server.get<{Params:RouteParams}>(executionPath,async(request,reply)=>{
    const scope=scopeFor(principal(request),request.params);
    const progress=await comparisonExecution(db,scope,identifier(request.params.comparisonId),epoch);
    return sendContract(reply,'ComparisonProgress',progress);
  });
  server.post<{Params:RouteParams}>(executionPath,{bodyLimit:8192},async(request,reply)=>{
    const scope=scopeFor(principal(request),request.params);
    if(!validateComparisonCommand(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    if(request.body.action==='start') await requireDispatcher(false);
    const progress=await comparisonExecution(db,scope,identifier(request.params.comparisonId),epoch,
      {body:request.body,key:idempotencyKey(request)});
    local?.compare();
    return sendContract(reply,'ComparisonProgress',progress);
  });
  server.get<{Params:RouteParams}>(projectRoute+'/comparisons/:comparisonId/rerun-receipt',async(request,reply)=>{
    return sendContract(reply,'Comparison',await lookupComparisonRerun(db,scopeFor(principal(request),request.params),
      identifier(request.params.comparisonId),idempotencyKey(request)));
  });
  server.get<{Params:RouteParams}>(projectRoute+'/comparisons/:comparisonId',async(request,reply)=>{
    return sendContract(reply,'Comparison',await readComparison(db,scopeFor(principal(request),request.params),identifier(request.params.comparisonId)));
  });

  server.route<{Params:RouteParams;Querystring:Record<string,unknown>}>({
    method:['GET','POST'],url:projectRoute+'/retention',
    async handler(request,reply) {
      const scope=scopeFor(principal(request),request.params);
      if(Object.keys(request.query).length) throw new WorkbenchProblem('VALIDATION_FAILED');
      const change=request.method==='POST'?{key:idempotencyKey(request),body:request.body}:undefined;
      return sendContract(reply,'RetentionSettings',await retentionSettings(db,scope,change));
    }
  });
  server.route<{Params:RouteParams;Querystring:Record<string,unknown>}>({
    method:['GET','POST'],url:projectRoute+'/usage-limits',
    async handler(request,reply) {
      const scope=scopeFor(principal(request),request.params);
      if(Object.keys(request.query).length) throw new WorkbenchProblem('VALIDATION_FAILED');
      const change=request.method==='POST'?{key:idempotencyKey(request),body:request.body}:undefined;
      return sendContract(reply,'UsageLimits',await usageLimits(db,scope,change));
    }
  });
  server.route<{Params:RouteParams;Querystring:Record<string,unknown>}>({
    method:['GET','POST'],url:projectRoute+'/mcp-installations/:installationId/credential',bodyLimit:4096,
    async handler(request,reply) {
      const scope=scopeFor(principal(request),request.params);
      if (Object.keys(request.query).length) throw new WorkbenchProblem('VALIDATION_FAILED');
      let change;
      if (request.method==='POST') {
        if (!validateRevokeMcpSecret(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
        change={key:idempotencyKey(request),revision:request.body.expected_revision};
      }
      return sendContract(reply,'McpSecretInfo',await manageMcpSecret(db,scope,identifier(request.params.installationId),change));
    }
  });
  server.route<{Params:RouteParams;Querystring:Record<string,unknown>}>({
    method:['GET','POST'],url:projectRoute+'/model-secrets/:secretRef',bodyLimit:4096,
    async handler(request,reply) {
      const scope=scopeFor(principal(request),request.params);
      if (Object.keys(request.query).length) throw new WorkbenchProblem('VALIDATION_FAILED');
      let change;
      if (request.method==='POST') {
        if (!validateRevokeModelSecret(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
        change={key:idempotencyKey(request),revision:request.body.expected_revision};
      }
      return sendContract(reply,'ModelSecretInfo',await manageModelSecret(db,scope,identifier(request.params.secretRef),change));
    }
  });
  server.get<{ Params: RouteParams; Querystring: Record<string, unknown> }>(projectRoute + '/budget', async (request, reply) => {
    const scope = scopeFor(principal(request), request.params);
    if (Object.keys(request.query).length) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply, 'ProjectRunBudget', await readProjectBudget(db, scope));
  });
  server.get<{ Params: RouteParams; Querystring: Record<string, unknown> }>(projectRoute + '/mcp-installations', async (request, reply) => {
    const scope = scopeFor(principal(request), request.params);
    const { cursor, limit } = idPage(request.query);
    return sendContract(reply, 'McpInstallationPage', await listMcpInstallations(db, scope, cursor, limit));
  });
  server.get<{ Params: RouteParams; Querystring: Record<string, unknown> }>(projectRoute + '/deployments', async (request, reply) => {
    const scope = scopeFor(principal(request), request.params);
    const { cursor, limit } = idPage(request.query);
    return sendContract(reply, 'ProjectDeploymentPage', await listProjectDeployments(db, scope, cursor, limit));
  });
  server.post<{ Params: RouteParams; Querystring: Record<string, unknown> }>(projectRoute + '/deployments', { bodyLimit: 4096 }, async (request, reply) => {
    const scope = scopeFor(principal(request), request.params);
    if (Object.keys(request.query).length || !validateDeploymentCreate(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply, 'CreatedProjectDeployment', await createProjectDeployment(db, scope, idempotencyKey(request), request.body.name));
  });
  const admissionRoute = projectRoute + '/deployments/:deploymentId/admission';
  server.get<{ Params: RouteParams; Querystring: Record<string, unknown> }>(admissionRoute, async (request, reply) => {
    const scope = scopeFor(principal(request), request.params);
    if (Object.keys(request.query).length) throw new WorkbenchProblem('VALIDATION_FAILED');
    const view = await readDeploymentAdmission(db, scope, identifier(request.params.deploymentId));
    return sendContract(reply, 'DeploymentAdmission', view);
  });
  server.put<{ Params: RouteParams; Querystring: Record<string, unknown> }>(admissionRoute, { bodyLimit: 4096 }, async (request, reply) => {
    const scope = scopeFor(principal(request), request.params);
    if (Object.keys(request.query).length || !validateAdmissionChange(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    const receipt = await setDeploymentAdmission(db, scope, identifier(request.params.deploymentId),
      idempotencyKey(request), request.body,platform.platform_epoch);
    return sendContract(reply, 'DeploymentAdmission', receipt);
  });
  const configurationRoute = projectRoute + '/deployments/:deploymentId/configuration';
  type ConfigurationRequest = { Params: RouteParams; Querystring: Record<string, unknown> };
  const managedOnly=async(request:FastifyRequest<ConfigurationRequest>)=>{
    await requireManagedDeployment(db,scopeFor(principal(request),request.params),identifier(request.params.deploymentId));
  };
  server.get<ConfigurationRequest>(projectRoute+'/deployments/:deploymentId/lifecycle',async(request,reply)=>{
    const includeConnection=queryOptIn(request.query,'include_connection');
    return sendContract(reply,'DeploymentLifecycle',await readDeploymentLifecycle(db,scopeFor(principal(request),request.params),
      identifier(request.params.deploymentId),platform.platform_epoch,includeConnection));
  });
  server.get<ConfigurationRequest>(configurationRoute + '/rollouts', {preHandler:managedOnly}, async (request, reply) => {
    if (Object.keys(request.query).length) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply, 'RolloutStatus', await deploymentRollout(db, scopeFor(principal(request),request.params),
      identifier(request.params.deploymentId), platform.platform_epoch));
  });
  server.post<ConfigurationRequest>(configurationRoute + '/rollouts', {bodyLimit:4096,preHandler:managedOnly}, async (request, reply) => {
    if (Object.keys(request.query).length || !validateRollout(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply, 'RolloutStatus', await deploymentRollout(db, scopeFor(principal(request),request.params),
      identifier(request.params.deploymentId), platform.platform_epoch, { key:idempotencyKey(request), body:request.body }));
  });
  server.get<ConfigurationRequest>(configurationRoute + '/options', {preHandler:managedOnly}, async (request, reply) => {
    const scope = { ...scopeFor(principal(request), request.params), platformEpoch: platform.platform_epoch };
    const { cursor, limit } = idPage(request.query);
    const page = await listConfigurationOptions(db, scope, identifier(request.params.deploymentId), cursor, limit);
    return sendContract(reply, 'ConfigurationOptionPage', page);
  });
  server.get<ConfigurationRequest>(configurationRoute, {preHandler:managedOnly}, async (request, reply) => {
    const scope = { ...scopeFor(principal(request), request.params), platformEpoch: platform.platform_epoch };
    if (Object.keys(request.query).length) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply, 'DeploymentConfiguration',
      await readDeploymentConfiguration(db, scope, identifier(request.params.deploymentId)));
  });
  server.put<ConfigurationRequest>(configurationRoute + '/draft', { bodyLimit: 4096, preHandler:managedOnly }, async (request, reply) => {
    const scope = { ...scopeFor(principal(request), request.params), platformEpoch: platform.platform_epoch };
    if (Object.keys(request.query).length || !validateDraft(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply, 'DeploymentConfiguration', await saveDeploymentDraft(db, scope,
      identifier(request.params.deploymentId), idempotencyKey(request), request.body));
  });
  server.post<ConfigurationRequest>(configurationRoute + '/checks', { bodyLimit: 4096, preHandler:managedOnly }, async (request, reply) => {
    const scope = { ...scopeFor(principal(request), request.params), platformEpoch: platform.platform_epoch };
    if (Object.keys(request.query).length || !validateDraft(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply, 'ModelCheck', await requestModelCheck(db, scope, identifier(request.params.deploymentId),
      idempotencyKey(request), request.body));
  });
  server.get<ConfigurationRequest>(configurationRoute + '/revisions', {preHandler:managedOnly}, async (request, reply) => {
    const { cursor, limit } = idPage(request.query);
    return sendContract(reply, 'ConfigurationHistoryPage', await configurationHistory(db, scopeFor(principal(request), request.params),
      identifier(request.params.deploymentId), cursor, limit));
  });
  server.post<ConfigurationRequest>(configurationRoute + '/retirements', { bodyLimit: 4096, preHandler:managedOnly }, async (request, reply) => {
    const scope = { ...scopeFor(principal(request), request.params), platformEpoch: platform.platform_epoch };
    if (Object.keys(request.query).length || !validateRetirement(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply, 'DeploymentConfiguration', await retireConfigurationOption(db, scope,
      identifier(request.params.deploymentId), idempotencyKey(request), request.body));
  });
  server.post<ConfigurationRequest>(configurationRoute + '/revisions', { bodyLimit: 4096, preHandler:managedOnly }, async (request, reply) => {
    const scope = { ...scopeFor(principal(request), request.params), platformEpoch: platform.platform_epoch };
    if (Object.keys(request.query).length || !validatePublish(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply, 'DeploymentConfiguration', await publishDeploymentRevision(db, scope,
      identifier(request.params.deploymentId), idempotencyKey(request), request.body));
  });
  const deploymentRoute = projectRoute + '/deployments/:deploymentId';
  const preparationsRoute = deploymentRoute + '/preparations';
  const preparationRoute = preparationsRoute + '/:preparationId';
  const preparationScope = (request: FastifyRequest<ConfigurationRequest>) => ({
    ...scopeFor(principal(request), request.params), platformEpoch: platform.platform_epoch,
  });
  server.get<ConfigurationRequest>(deploymentRoute + '/first-preparations', {preHandler:managedOnly}, async (request, reply) => {
    const { cursor, limit } = idPage(request.query);
    return sendContract(reply, 'PreparationMemberPage', await listFirstPreparationMembers(db, preparationScope(request),
      identifier(request.params.deploymentId), cursor, limit));
  });
  server.post<ConfigurationRequest>(deploymentRoute + '/first-preparations', { bodyLimit: 4096, preHandler:managedOnly }, async (request, reply) => {
    if (Object.keys(request.query).length || !validatePreparationCreate(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply, 'ManagedPreparation', await grantFirstPreparation(db, preparationScope(request),
      identifier(request.params.deploymentId), idempotencyKey(request), request.body));
  });
  server.get<ConfigurationRequest>(deploymentRoute + '/preparation-members', {preHandler:managedOnly}, async (request, reply) => {
    const { cursor, limit } = idPage(request.query);
    return sendContract(reply, 'PreparationMemberPage', await listPreparationMembers(db, preparationScope(request),
      identifier(request.params.deploymentId), cursor, limit));
  });
  server.get<ConfigurationRequest>(preparationsRoute, {preHandler:managedOnly}, async (request, reply) => {
    const { cursor, limit } = idPage(request.query);
    return sendContract(reply, 'ManagedPreparationPage', await listPreparations(db, preparationScope(request),
      identifier(request.params.deploymentId), cursor, limit));
  });
  server.get<ConfigurationRequest>(preparationRoute, {preHandler:managedOnly}, async (request, reply) => {
    if (Object.keys(request.query).length) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply, 'ManagedPreparation', await readPreparation(db, preparationScope(request),
      identifier(request.params.deploymentId), identifier(request.params.preparationId)));
  });
  server.post<ConfigurationRequest>(preparationsRoute, { bodyLimit: 4096, preHandler:managedOnly }, async (request, reply) => {
    if (Object.keys(request.query).length || !validatePreparationCreate(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply, 'ManagedPreparation', await createPreparation(db, preparationScope(request),
      identifier(request.params.deploymentId), idempotencyKey(request), request.body));
  });
  for (const action of ['retry', 'cleanup'] as const) {
    server.post<ConfigurationRequest>(preparationRoute + '/' + action, { bodyLimit: 4096, preHandler:managedOnly }, async (request, reply) => {
      if (Object.keys(request.query).length || !validatePreparationChange(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
      return sendContract(reply, 'ManagedPreparation', await changePreparation(db, preparationScope(request),
        identifier(request.params.deploymentId), identifier(request.params.preparationId), idempotencyKey(request), action, request.body));
    });
  }
  server.get<ConfigurationRequest>(runRoute + '/branch-inputs', async (request, reply) => {
    if (Object.keys(request.query).length) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply,'InputSnapshotResponse',await branchInputs(db,preparationScope(request),identifier(request.params.runId)));
  });
  server.post<ConfigurationRequest>(sessionRoute + '/branches', {bodyLimit: 64*1024}, async (request,reply)=>{
    if (Object.keys(request.query).length || !validateBranch(request.body) || !request.body.summary.isWellFormed())
      throw new WorkbenchProblem('VALIDATION_FAILED');
    if (!options.assets && request.body.file_ids.length) throw new WorkbenchProblem('CAPABILITY_UNSUPPORTED');
    return sendContract(reply,'SessionBranchReceipt',await createBranch(db,preparationScope(request),
      identifier(request.params.sessionId),idempotencyKey(request),request.body));
  });
  server.get<ConfigurationRequest>(deploymentRoute + '/branches', async (request,reply)=>{
    const {cursor,limit}=idPage(request.query);
    return sendContract(reply,'SessionBranchPage',await listBranches(db,preparationScope(request),
      identifier(request.params.deploymentId),cursor,limit));
  });
  server.get<ConfigurationRequest>(sessionRoute + '/branch', async (request,reply)=>{
    if (Object.keys(request.query).length) throw new WorkbenchProblem('VALIDATION_FAILED');
    return sendContract(reply,'SessionBranch',await readBranch(db,preparationScope(request),
      identifier(request.params.sessionId),Boolean(options.assets)));
  });
  server.post<{ Params: RouteParams }>(sessionRoute + '/runs', { bodyLimit: jsonLimit }, async (request, reply) => {
    const scope = scopeFor(principal(request), request.params);
    const session = identifier(request.params.sessionId);
    const key = idempotencyKey(request);
    const input = request.body;
    if (!validateSubmit(input) || !input.prompt.trim() || !input.prompt.isWellFormed()
      || input.prompt.includes('\0') || Buffer.byteLength(JSON.stringify(input.prompt)) > 65_300) {
      throw new WorkbenchProblem('VALIDATION_FAILED');
    }
    const accepted = await acceptRun(db, scope, session, key, input, reserveAndEnqueue, platform.platform_epoch);
    commandReceipt(write, request.id, 'submit', scope, accepted);
    return sendContract(reply, 'AcceptedRun', accepted, 202);
  });
  server.get<{ Params: RouteParams; Querystring: Record<string, unknown> }>(sessionRoute + '/runs', async (request, reply) => {
    const scope = scopeFor(principal(request), request.params);
    const session = identifier(request.params.sessionId);
    const includePrevious = request.query.include_deployment_history === 'true';
    if (Object.keys(request.query).some(key => key !== 'cursor' && key !== 'limit'
      && !(key === 'include_deployment_history' && includePrevious))) {
      throw new WorkbenchProblem('VALIDATION_FAILED');
    }
    const limit = queryInteger(request.query.limit, 20, 1, 50);
    const historyScope = includePrevious ? 'deployment/' + session : session;
    const position = readHistoryCursor(request.query.cursor, historyScope);
    const rows = await listSessionRuns(db, scope, session, limit, position, includePrevious);
    const runs = rows.slice(0, limit);
    const last = runs.at(-1);
    const next_cursor = rows.length > limit && last
      ? Buffer.from(`${historyScope}|${last.accepted_at}|${last.id}`).toString('base64url') : null;
    return sendContract(reply, 'RunHistoryPage', { runs, next_cursor });
  });
  server.get<{ Params: RouteParams }>(sessionRoute + '/run-submissions::lookup', async (request, reply) => {
    const scope = scopeFor(principal(request), request.params);
    const result = await lookupRunSubmission(db, scope, identifier(request.params.sessionId), idempotencyKey(request));
    commandReceipt(write, request.id, 'lookup', scope, result);
    return sendContract(reply, 'AcceptedRun', result);
  });
  server.post<ConfigurationRequest>(runRoute+'/rerun',{bodyLimit:1024},async (request,reply)=>{
    if (Object.keys(request.query).length || !validateRerun(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    const scope=scopeFor(principal(request),request.params);
    const receipt = await rerunFailed(db,scope,{
      runId:identifier(request.params.runId),revision:request.body.expected_run_revision,
    },idempotencyKey(request),reserveAndEnqueue,platform.platform_epoch);
    commandReceipt(write, request.id, 'rerun', scope, receipt);
    return sendContract(reply,'AcceptedRun',receipt,202);
  });
  server.post<{ Params: RouteParams }>(runRoute + '/stop', { bodyLimit: 8192 }, async (request, reply) => {
    const scope = scopeFor(principal(request), request.params);
    const runId = identifier(request.params.runId);
    const key = idempotencyKey(request);
    if (!validateStop(request.body)) throw new WorkbenchProblem('VALIDATION_FAILED');
    const receipt = await requestRunStop(db, scope, runId, key, request.body);
    commandReceipt(write, request.id, 'stop', scope, receipt);
    return sendContract(reply, 'StopReceipt', receipt, 202);
  });
  server.get<{ Params: RouteParams; Querystring: Record<string, unknown> }>(runRoute, async (request, reply) => {
    const scope = scopeFor(principal(request), request.params);
    const allowed = ['include_prompt', 'include_output'];
    const includePrompt = queryOptIn(request.query, 'include_prompt', allowed);
    const includeOutput = queryOptIn(request.query, 'include_output', allowed);
    return sendContract(reply, 'RunSnapshot', await readRunSnapshot(db, scope,
      identifier(request.params.runId), includePrompt, includeOutput));
  });
  server.get<{ Params: RouteParams; Querystring: Record<string, unknown> }>(runRoute + '/events', async (request, reply) => {
    const scope = scopeFor(principal(request), request.params);
    const { include_native, after: cursor, limit: count, ...extra } = request.query;
    if (Object.keys(extra).length || (include_native !== undefined && include_native !== 'true')) {
      throw new WorkbenchProblem('VALIDATION_FAILED');
    }
    const after = queryInteger(cursor, 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = queryInteger(count, 100, 1, 256);
    const result = await readRunEvents(db, scope, identifier(request.params.runId), after, Math.min(limit, 32), include_native === 'true');
    return sendContract(reply, 'EventPage', result);
  });
  server.get<{ Params: RouteParams; Querystring: Record<string, unknown> }>(runRoute + '/usage', async (request, reply) => {
    const scope = scopeFor(principal(request), request.params);
    const { cursor, limit } = idPage(request.query);
    return sendContract(reply, 'RunUsagePage', await readRunUsage(db, scope, identifier(request.params.runId), cursor, limit));
  });
  server.get<{ Params: RouteParams; Querystring: Record<string, unknown> }>(runRoute + '/stream', async (request, reply) => {
    const scope = scopeFor(principal(request), request.params);
    const runId = identifier(request.params.runId).toLowerCase();
    let after = streamPosition(request.query, request.headers['last-event-id']);
    // onRequest already verified this exact Bearer. Even clock-skew tolerance
    // for admission must not extend the lifetime of an open data stream.
    const tokenExpiry = decodeJwt(request.headers.authorization!.slice(7)).exp;
    if (!tokenExpiry || tokenExpiry * 1000 <= Date.now()) throw new WorkbenchProblem('UNAUTHENTICATED');
    if (closing) throw new WorkbenchProblem('UPSTREAM_UNAVAILABLE');
    const owner = scope.organizationId + '/' + scope.principalId;
    if (streams.size >= 128 || Array.from(streams.values()).filter(value => value === owner).length >= 16) {
      throw new WorkbenchProblem('QUOTA_EXCEEDED');
    }
    const controller = new AbortController();
    const { signal } = controller;
    const raw = reply.raw;
    const disconnect = () => controller.abort();
    const destroy = () => raw.destroy();
    raw.once('close', disconnect);
    signal.addEventListener('abort', destroy, { once: true });
    streams.set(controller, owner);
    let authorizationDeadline: NodeJS.Timeout | undefined;
    let checkedAt = -Infinity;
    let heartbeatAt = performance.now();
    try {
      while (!raw.destroyed && !signal.aborted) {
        // A blocked read/write must also close within the 5s revocation window.
        const started = performance.now();
        const refresh = started - checkedAt >= 1500;
        if (refresh && Number.isFinite(checkedAt)) {
          const current = await authenticate(request.headers.authorization, 'recheck');
          if (current.organizationId !== scope.organizationId || current.principalId !== scope.principalId) {
            throw new WorkbenchProblem('FORBIDDEN');
          }
        }
        const page = await readStreamPage(db, scope, runId, after);
        signal.throwIfAborted();
        if (refresh) {
          if (tokenExpiry * 1000 <= Date.now()) throw new WorkbenchProblem('UNAUTHENTICATED');
          const remaining = Math.min(4000 - (performance.now() - started), tokenExpiry * 1000 - Date.now());
          if (remaining <= 0) throw new WorkbenchProblem('UPSTREAM_UNAVAILABLE');
          clearTimeout(authorizationDeadline);
          authorizationDeadline = setTimeout(disconnect, remaining);
          checkedAt = started;
        }
        if (!raw.headersSent) {
          reply.hijack();
          raw.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store, no-transform',
            'x-content-type-options': 'nosniff', 'x-accel-buffering': 'no',
          });
          raw.write(': connected\n\n');
        }
        for (const event of page.events) {
          const frame = `id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`;
          if (Buffer.byteLength(frame) > 512 * 1024) throw new WorkbenchProblem('INTERNAL_ERROR');
          if (!raw.write(frame)) await once(raw, 'drain', { signal });
          after = event.seq;
        }
        if (page.events.length) heartbeatAt = performance.now();
        else if (performance.now() - heartbeatAt >= 3000) {
          if (!raw.write(': heartbeat\n\n')) await once(raw, 'drain', { signal });
          heartbeatAt = performance.now();
        }
        if (!page.has_more) await delay(500, undefined, { signal });
      }
    } catch (error) {
      if (!raw.headersSent && !raw.destroyed) throw error;
      // The client reconnects at its last applied id. Errors (including 410)
      // belong to the next HTTP handshake, never to the durable event ledger.
      raw.destroy();
    } finally {
      clearTimeout(authorizationDeadline);
      raw.off('close', disconnect);
      signal.removeEventListener('abort', destroy);
      streams.delete(controller);
    }
    return reply;
  });
}
