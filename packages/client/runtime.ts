import {isHarness,type HarnessId} from '@harniqo/client/harness-id';
export { acceptsComponent, supportedPlatform, contractVersion } from '@harniqo/contracts/compatibility';
import { contractValidator as compileContract } from '@harniqo/contracts/validation';

// A new desktop process may only need a single receipt. Compile each schema
// when it first validates data, without retaining any payload or session.
function contractValidator<T=unknown>(definition:Parameters<typeof compileContract>[0]) {
  type Validator=ReturnType<typeof compileContract<T>>;
  let validate:Validator | undefined;
  const guard=(value:unknown):value is T => (validate ??= compileContract<T>(definition))(value);
  return Object.defineProperty(guard,'errors',{get:()=>validate?.errors}) as typeof guard & Pick<Validator,'errors'>;
}

export type RequiredCapability='new_session'|'native_resume'|'tool_approval'|'clarification'|'files'|'strong_stop'|'usage'|'workspace_memory'|'mcp_tools';
type FeatureName=Exclude<RequiredCapability,'strong_stop'>|'event_history'|'reliable_stop'|'artifacts'|'identity_attribution'
  |'checkpoint_resume'|'branching'|'model_configuration';
type Feature={status:'supported'|'unsupported'|'unknown';evidence_ids:string[];limitations:string[]};
export type RuntimeRelease={
  id:string; harness:string; harness_version:string; harness_release_id:string; harness_source:string; license:string;
  adapter_release_id:string; adapter_version:string; adapter_source:string; image_digest:string; image_source:string;
  integration_mode:'managed_native'|'external_native'|'delegated_composition'; profile:'dedicated'|'workspace_vm'|'external';
  stage:'stable'|'preview'|'incompatible'; configuration_schema:'ConfigurationOption';
  features:Record<Exclude<FeatureName,'workspace_memory'|'mcp_tools'>,Feature> & { workspace_memory?:Feature; mcp_tools?:Feature };
  stop_guarantee:'none'|'request_acknowledged'|'logical_turn'|'process_tree'|'workspace_vm';
  evidence:{id:string;report_sha256:string;tested_at:string;suite:string;passed:FeatureName[]}[];
};
export type McpPin={installation_id:string; manifest_sha256:string; name:string; version:string; tools:string[]};
const checkPins=contractValidator<McpPin[]>('McpPins');
export function validMcpPins(value:unknown):value is McpPin[] {
  return checkPins(value) && new Set(value.map(p=>p.installation_id)).size===value.length;
}
export type RolloutPhase='draining'|'awaiting_data'|'preparing';
export type RolloutCommand={action:'start';option_id:string;expected_revision:number}
  |{action:'recover';job_id:string;expected_state:'preparing';source_revision_id:string;target_revision_id:string}
  |{action:'advance'|'cancel';job_id:string;expected_state:RolloutPhase};
export type RolloutStatus={deployment_id:string;job:null|{
  id:string;state:RolloutPhase|'completed'|'cancelled';source_revision_id:string;option_id:string;configuration_sha256:string;
  recovery_of?:string;resumed_from?:string;
  rollback_revision_id:string|null;target_revision_id:string|null;members:number;ready_members:number;dependency_blocked?:true;
  requires_data_check:boolean;data_checked:boolean;
}};
export const validRolloutCommand=contractValidator<RolloutCommand>('RolloutCommand');
const checkRollout=contractValidator<RolloutStatus>('RolloutStatus');
export function validRolloutStatus(raw:unknown):raw is RolloutStatus {
  if(!checkRollout(raw)) return false;
  const j=raw.job;
  return !j || (j.ready_members<=j.members && (j.state==='preparing'||j.state==='completed')===(j.target_revision_id!==null)
    && (!j.recovery_of || (j.recovery_of!==j.id && j.source_revision_id!==j.rollback_revision_id))
    && (!j.resumed_from || (j.resumed_from!==j.id && j.target_revision_id!==null))
    && j.target_revision_id!==j.source_revision_id && (j.state!=='awaiting_data'||j.requires_data_check));
}

export type DeploymentLifecycle={
  deployment_id:string; kind:'managed'|'external'; mode:'accepting'|'draining'; revision:number;
  deployment_revision_id:string|null; external_release_id:string|null;
  active_runs:number; unreleased_attempts:number; enabled_targets:number; ready_targets:number; checked_at:string;
  connection?: Pick<RuntimeRelease,'harness_version'|'adapter_version'|'license'|'image_digest'|'stage'> & {
    harness:HarnessId; pending:boolean; assigned_to_me:boolean; missing:RequiredCapability[];
    status:'ready'|'disabled'|'offline'|'incompatible';
  };
};
const checkLifecycle=contractValidator<DeploymentLifecycle>('DeploymentLifecycle');
export function validDeploymentLifecycle(value:unknown):value is DeploymentLifecycle {
  if (!checkLifecycle(value) || value.ready_targets>value.enabled_targets) return false;
  const link=value.connection;
  return !link || (isHarness(link.harness) && (link.status!=='ready' ||
    (link.stage!=='incompatible' && !link.missing.length && value.ready_targets===1)));
}

export type SessionCapabilities={
  mcp?: McpPin[];
  mcp_authorizations?: {installation_id:string;scopes:string[];grant_id:string|null}[];
  memory_policy?: 'disabled'|'workspace';
  disabled_by_policy?: RequiredCapability[];
  deployment_revision_id:string;release:RuntimeRelease|null;required_capabilities:RequiredCapability[];missing:RequiredCapability[];
};
type Page={releases:RuntimeRelease[];configuration_schema_json:string;next_cursor:string|null};
const validPage=contractValidator<Page>('RuntimeCatalogPage');
const validSession=contractValidator<SessionCapabilities>('SessionCapabilities');
function consistent(release:RuntimeRelease) {
  const proofs=new Map(release.evidence.map(item=>[item.id,item.passed]));
  return proofs.size===release.evidence.length && Object.entries(release.features).every(([name,feature])=>
    feature.status==='supported' ? feature.evidence_ids.every(id=>proofs.get(id)?.includes(name as FeatureName))
      : !feature.evidence_ids.length);
}
export function validRuntimePage(value:unknown):value is Page {
  return validPage(value) && value.releases.every(consistent);
}
export function validSessionCapabilities(value:unknown):value is SessionCapabilities {
  return validSession(value) && value.required_capabilities.includes('new_session') &&
    (!value.mcp || (validMcpPins(value.mcp) && value.required_capabilities.includes('mcp_tools'))) &&
    (!value.mcp_authorizations || (new Set(value.mcp_authorizations.map(a=>a.installation_id)).size===value.mcp_authorizations.length
      && value.mcp_authorizations.every(a=>value.mcp?.some(p=>p.installation_id===a.installation_id)
        && (a.grant_id!==null || value.missing.includes('mcp_tools'))))) &&
    (value.memory_policy!=='workspace' || (value.required_capabilities.includes('workspace_memory')
      && !value.disabled_by_policy?.includes('workspace_memory'))) &&
    (value.release===null ? value.missing.includes('new_session') : consistent(value.release));
}

export type McpConsentResult=
  | {status:'prepared';ticket:string;client_id:string;authorization_endpoint:string;resource:string;scopes:string[]}
  | {status:'authorized'|'revoked'|'cleanup_pending';grant_id:string};
export const validMcpConsentResult=contractValidator<McpConsentResult>('McpConsentResult');

export type ComparisonDraft={
  mode:'harness'|'configuration'; prompt:string; session_ids:string[]; input_snapshot_id:string|null;
  concurrency:number; require_approval:boolean;
};
export type ComparisonCandidate=Pick<RuntimeRelease,'harness'|'harness_version'|'adapter_version'|'harness_release_id'|
  'adapter_release_id'|'image_digest'|'integration_mode'|'profile'|'stage'|'stop_guarantee'> & {
  session_id:string; deployment_id:string; name:string; deployment_revision_id:string; configuration_revision_id:string;
  configuration_sha256:string; execution_target_id:string; release_id:string; model:string; endpoint_ref:string;
  limits:{vcpus:number;memory_mib:number;disk_mib:number;wall_time_seconds:number;max_output_bytes:number};
  tool_policy:{read_inputs:boolean;write_output:'approval'|'disabled';clarify:boolean}|null;
  memory_policy:'disabled'|'workspace'; skills:{name:string;version:string;sha256:string}[]; mcp:McpPin[]|null;
  environment_sha256:string; parameters_sha256:string; network_sha256:string; rate_version:string|null;
  required_capabilities:string[];disabled_by_policy:string[];capabilities:string[];approval_enabled:boolean;
};
export type ComparisonPlan={
  draft:ComparisonDraft; organization_id:string; project_id:string; platform_epoch:string;
  snapshot_sha256:string; input_sha256:string; initial_memory:'empty';
  files:{id:string;filename:string;size_bytes:number;sha256:string}[];
  candidates:ComparisonCandidate[]; differences:string[]; blockers:string[];
  budget:{budget_policy_id:string;run_limit:number;concurrent_limit:number;planned_runs:number;
    spend:null|{revision_id:string;currency:string;amount_limit:string;per_run_hold:string;planned_hold:string}};
};
export type Comparison={id:string;created_at:string;plan:ComparisonPlan;origin?:ComparisonOrigin};
export type WorkspaceAvailabilityRequest={
  platform_epoch:string;
  dataset_id?:string;
  candidates:Pick<ComparisonCandidate,'session_id'|'release_id'|'deployment_revision_id'|'configuration_revision_id'|'configuration_sha256'>[];
};
export type WorkspaceAvailability={
  organization_id:string;project_id:string;platform_epoch:string;
  grading?:{dataset_id:string;versions:{version_id:string;available:number}[]};
  items:({session_id:string;mode:'managed'|'unavailable'}|
    {session_id:string;mode:'dedicated';ready:number;files_ready:number})[];
};
export const validWorkspaceAvailability=contractValidator<WorkspaceAvailability>('WorkspaceAvailability');
export type ComparisonPage={items:{id:string;created_at:string;prompt_preview:string;candidates:number}[];next_cursor:string|null};
export const validComparisonDraft=contractValidator<ComparisonDraft>('ComparisonDraft');
export const validComparisonPlan=contractValidator<ComparisonPlan>('ComparisonPlan');
export const validComparison=contractValidator<Comparison>('Comparison');
export const validComparisonPage=contractValidator<ComparisonPage>('ComparisonPage');
export type ComparisonCommand=
  | {action:'start';snapshot_sha256:string}
  | {action:'cancel';snapshot_sha256:string;root_id:string;administrator_reason?:string};
export type ComparisonProgress={
  comparison_id:string;snapshot_sha256:string;can_control:boolean;can_delegate_stop?:true;
  items:{root_id:string;session_id:string|null;run_id:string|null;attempt_id:string|null;issue:string|null;
    state:'pending'|'preparing'|'accepted'|'queued'|'provisioning'|'running'|'waiting_approval'|'waiting_input'|
      'stopping'|'reconciling'|'succeeded'|'failed'|'cancelled'}[];
};
export const validComparisonCommand=contractValidator<ComparisonCommand>('ComparisonCommand');
export const validComparisonProgress=contractValidator<ComparisonProgress>('ComparisonProgress');
export type ComparisonDirectory={
  items:(ComparisonPage['items'][number]&{organization_id:string;project_id:string})[];next_cursor:string|null;
};
export type ComparisonRun={
  comparison_id:string;snapshot_sha256:string;root_id:string;session_id:string;run_id:string;workspace_id:string;
  deployment_revision_id:string;configuration_revision_id:string;input_snapshot_id:string;input_sha256:string;
  input_matches:boolean;is_owner:boolean;state:Exclude<ComparisonProgress['items'][number]['state'],'pending'|'preparing'>;
  revision:number;accepted_at:string;started_at:string|null;ended_at:string|null;attempt_id:string|null;
  served_model:string|null;output_text:string|null;preview:string|null;error:string|null;
  events:{seq:number;at:string;type:string;state?:string;reason?:string;call_id?:string;name?:string;
    outcome?:string;elapsed_ms?:number;attempt_id?:string}[];
  next_before:number|null;pruned_through:number;
  artifacts:{id:string;attempt_id:string;filename:string;size_bytes:number;sha256:string}[];more_artifacts:boolean;
};
export const validComparisonDirectory=contractValidator<ComparisonDirectory>('ComparisonDirectory');
export const validComparisonRun=contractValidator<ComparisonRun>('ComparisonRun');
export type ComparisonCost=
  | {precision:'unknown'}
  | {precision:'estimated';amount:string;currency:string;price_version:string}
  | {precision:'actual';amount:string;currency:string;settlement_id:string};
export type ComparisonMeasurement={
  root_id:string;run_id:string|null;attempt_id:string|null;
  wait_ms:number|null;startup_ms:number|null;execution_ms:number|null;
  active_phase:'waiting'|'starting'|'executing'|null;
  tool_starts:number|null;tool_completions:number|null;tool_failures:number|null;events_pruned:boolean;
  decisions:number|null;answers:number|null;input_tokens:number|null;output_tokens:number|null;
  total_tokens?:number|null; // Pre-139 reports contain only the two directional counters.
  environment_ms:number|null;model_cost:ComparisonCost;environment_cost:ComparisonCost;
  billing:'reserved'|'awaiting_bill'|'released'|'settled'|null;
};
export type ComparisonReviewDraft={
  snapshot_sha256:string;root_id:string;run_id:string|null;kind:'choice'|'note';task_scope:string;reason:string;
};
export type ComparisonReview={
  id:string;comparison_id:string;author_id:string;created_at:string;review:ComparisonReviewDraft;
};
export type ComparisonAnalysis={
  comparison_id:string;snapshot_sha256:string;can_review:boolean;measured_at:string;
  metrics:ComparisonMeasurement[];items:ComparisonReview[];next_cursor:string|null;
};
export const validComparisonReviewDraft=contractValidator<ComparisonReviewDraft>('ComparisonReviewDraft');
export const validComparisonReview=contractValidator<ComparisonReview>('ComparisonReview');
export const validComparisonAnalysis=contractValidator<ComparisonAnalysis>('ComparisonAnalysis');
export type ComparisonOrigin={comparison_id:string;snapshot_sha256:string}&(
  {kind:'copy'|'rerun'}|{kind:'preset';preset_id:string});
export type PublishComparisonPreset={
  name:string;comparison_id:string;snapshot_sha256:string;root_id:string;previous_id:string|null;
};
export type ComparisonPreset={
  id:string;version:number;created_at:string;author_id:string;source:PublishComparisonPreset;
  deployment_id:string;deployment_revision_id:string;configuration_sha256:string;release_id:string;
};
export type ComparisonPresets={items:ComparisonPreset[];can_publish:boolean;can_submit:boolean;next_cursor:string|null};
export type ComparisonReport={
  format:'harniqo.comparison.v1';report_id:string;created_at:string;organization_id:string;project_id:string;
  comparison_id:string;snapshot_sha256:string;input_sha256:string;origin:ComparisonOrigin|null;
  items:{root_id:string;deployment_id:string;deployment_revision_id:string;configuration_sha256:string;
    release_id:string;harness:string;integration_mode:ComparisonCandidate['integration_mode'];
    state:'not_started'|ComparisonProgress['items'][number]['state'];run_id:string|null;attempt_id:string|null;
    output_sha256:string|null;artifact_count:number;artifacts_sha256:string|null;choices:number;notes:number;
    metrics:ComparisonMeasurement|null}[];
};
export const validComparisonPreset=contractValidator<ComparisonPreset>('ComparisonPreset');
export const validComparisonPresets=contractValidator<ComparisonPresets>('ComparisonPresets');
export const validComparisonReport=contractValidator<ComparisonReport>('ComparisonReport');
export type EvaluationProject={organization_id:string;project_id:string;can_publish:boolean;can_submit:boolean};
export type EvaluationProjects={items:EvaluationProject[];next_cursor:string|null};
type DatasetFile={filename:string;size_bytes:number;sha256:string};
type DocumentCheck={op:'rows'|'tables'|'sheets'|'slides';count:number}
  |{op:'cell';row:number;column:number;expected:string}
  |{op:'sheet';name:string}|{op:'cell'|'formula';sheet:string;address:string;expected:string}
  |{op:'paragraph';contains:string}|{op:'table_cell';table:number;row:number;column:number;expected:string}
  |{op:'slide_text';slide:number;contains:string};
export type DocumentVerifier={kind:'file';format:'csv'|'docx'|'xlsx'|'pptx';filename:string;checks:DocumentCheck[]};
export type CodeVerifier={kind:'code';runtime:'python3.12';filename:string;cases:{stdin:string;expected:string}[]};
export type CodeVerdict='passed'|'wrong_output'|'runtime_error'|'time_limit'|'output_limit';
export type BrowserVerifier={kind:'browser';page_sha256:string;checks:(
  {op:'title';expected:string}|{op:'value'|'text';id:string;expected:string}|
  {op:'visible'|'checked';id:string;expected:boolean})[]};
export type JudgeVerifier={kind:'judge';profile_id:string;model:string;rubric:string[]};
type VerifierSpec=JudgeVerifier|BrowserVerifier|CodeVerifier|DocumentVerifier|{kind:'exact_text';expected:string}|{kind:'artifact_sha256';filename:string;sha256:string}
  |{kind:'code'|'file'|'browser'|'judge'|'human';version_id:string;sha256:string};
type TaskDefinition={id:string;prompt:string;success_condition:string;require_approval:boolean};
type DatasetInfo={name:string;license:string;confidential:boolean};
export type DatasetImport=DatasetInfo & {tasks:(TaskDefinition & {files:(DatasetFile & {base64:string})[];verifier:VerifierSpec;judge?:JudgeVerifier})[]};
type DatasetSummary=DatasetInfo & {organization_id:string;project_id:string;sha256:string;version:number;previous_id:string|null;task_count:number};
export type DatasetVersion=DatasetSummary & {id:string;created_at:string;author_id:string};
export type DatasetPage={items:DatasetVersion[];next_cursor:string|null};
export type DatasetSample=TaskDefinition & {judge_sha256?:string;judge?:JudgeVerifier;files:DatasetFile[];verifier:VerifierSpec['kind'];input_sha256:string;verifier_sha256:string};
export type DatasetPreview=DatasetSummary & {existing_id:string|null;tasks:DatasetSample[]};
export type DatasetDetail={version:DatasetVersion;tasks:DatasetSample[]|null};
export type PublishDataset={dataset:DatasetImport;sha256:string;previous_id:string|null};
export const validEvaluationProjects=contractValidator<EvaluationProjects>('EvaluationProjects');
export const validDatasetImport=contractValidator<DatasetImport>('DatasetImport');
export const validDatasetVersion=contractValidator<DatasetVersion>('DatasetVersion');
export const validDatasetPage=contractValidator<DatasetPage>('DatasetPage');
export const validDatasetDetail=contractValidator<DatasetDetail>('DatasetDetail');
export const validDatasetPreview=contractValidator<DatasetPreview>('DatasetPreview');
export type FaultPoint='agent_execution'|'runner_pre_dispatch'|'runner_after_start'|'verifier_execution'|'run_cancel';
export type FaultSamples=Partial<Record<FaultPoint,number[]>>;
export type FaultObservation={ordinal:number;point:FaultPoint;observation:'observed'|'pending'|'not_observed'|'unavailable';
  reconciliation_seq:number|null;started_seq?:number};

// Older unmarked reliability plans remain readable. New plans must name
// executable samples before they can be confirmed.
export function validFaultTargets(draft:ExperimentDraft,trials:PlannedTrial[]) {
  const groups=draft.injections;
  if(!groups) return draft.purpose!=='reliability';
  if(draft.purpose!=='reliability'||(groups.runner_pre_dispatch&&!draft.retry_undispatched)) return false;
  const used=new Set<number>();
  for(const samples of Object.values(groups)) for(const ordinal of samples) {
    const t=trials[ordinal-1];
    if(!t||t.ordinal!==ordinal||used.has(ordinal)||t.issues.length) return false;
    used.add(ordinal);
  }
  return used.size>0;
}

export function observeFaults(samples:FaultSamples|undefined,items:ReportTrial[],progress:ExperimentProgress,
  transitions:Record<number,number>):FaultObservation[] {
  const observations:FaultObservation[]=[];
  for(const point of Object.keys(samples??{}) as FaultPoint[]) for(const ordinal of samples![point]!) {
    const item=items[ordinal-1]!,t=progress.items[ordinal-1]!;
    const seq=point==='runner_after_start'?transitions[ordinal]??null:null;
    // A terminal receipt can backfill started_at from authorization time.
    // Only the retained running transition proves the platform observed execution.
    const cancelled=point==='run_cancel'&&item.final==='cancelled'&&!!t.run_id;
    const start=cancelled&&item.execution_ms!==null?transitions[ordinal]:undefined;
    const matched=point==='agent_execution'?item.final==='execution_error':
      point==='runner_pre_dispatch'?!!t.retry:
      point==='verifier_execution'?item.final==='verifier_error'&&item.archived:
      point==='run_cancel'?start!==undefined:seq!==null;
    const waiting=['pending','grading'].includes(item.final)||t.state==='reconciling';
    const missing=(cancelled&&item.execution_ms!==null)||(point==='runner_after_start'&&item.pruned)||
      ['missing','unknown'].includes(item.final);
    observations.push({ordinal,point,reconciliation_seq:seq,...(start!==undefined&&{started_seq:start}),
      observation:matched?'observed':waiting?'pending':missing?'unavailable':'not_observed'});
  }
  return observations.sort((a,b)=>a.ordinal-b.ordinal);
}

export type ExperimentDraft={
  injections?:FaultSamples;
  rerun_of?:{experiment_id:string;sha256:string};
  retry_undispatched?:boolean;
  experiment_id:string;dataset_id:string;session_ids:string[];repetitions:number;concurrency:number;
  purpose:'baseline'|'exploratory'|'reliability';require_approval:boolean;max_runs:number;max_spend:string|null;
  estimate:{input_tokens:number;output_tokens:number;seconds:number}|null;
};
export type ExperimentTask={
  judge?:{profile_id:string;model:string;criteria:number;verifier_sha256:string;version_id:string;version_sha256:string};
  position:number;id:string|null;input_sha256:string;verifier_sha256:string;
  verifier:DatasetSample['verifier'];version_id:string|null;version_sha256:string|null;
  files:number;require_approval:boolean;
};
export type TrialIssue='configuration'|'draining'|'capability'|'files'|'approval'|'release'|'verifier'|'budget_policy';
export type ExperimentCandidate={
  session_id:string;deployment_id:string;pin:ComparisonCandidate|null;accepts_files:boolean;issues:TrialIssue[];
  estimate:{currency:string;model:string|null;environment:string|null}|null;
};
export type PlannedTrial={ordinal:number;task:number;candidate:number;repetition:number;issues:TrialIssue[]};
export type ExperimentBudget={
  budget_policy_id:string;project_remaining:number;organization_remaining:number;concurrent_limit:number;
  spend:{revision_id:string;currency:string;remaining:string;per_run_hold:string;planned_hold:string;per_verification_hold?:string;verification_count?:number}|null;
};
export type ExperimentManifest={
  format:'harniqo.experiment.v1';draft:ExperimentDraft;platform_epoch:string;initial_memory:'empty';
  dataset:DatasetVersion;tasks:ExperimentTask[];candidates:ExperimentCandidate[];trials:PlannedTrial[];
  eligible:number;budget:ExperimentBudget;blockers:('no_eligible'|'concurrency'|'quota'|'max_runs'|'spend'|'unpriced_budget'|'source_platform'|'source_tasks'|'source_candidates'|'source_matrix'|'source_budget')[];
  sha256:string;
};
export type CreateExperiment={draft:ExperimentDraft;sha256:string};
export type Experiment={created_at:string;author_id:string;manifest:ExperimentManifest};
export type ExperimentPage={items:{id:string;created_at:string;dataset_id:string;sha256:string;
  purpose:ExperimentDraft['purpose'];planned:number;eligible:number}[];next_cursor:string|null};
export const validExperimentDraft=contractValidator<ExperimentDraft>('ExperimentDraft');
export const validExperimentManifest=contractValidator<ExperimentManifest>('ExperimentManifest');
export const validExperiment=contractValidator<Experiment>('Experiment');
export const validExperimentPage=contractValidator<ExperimentPage>('ExperimentPage');
export type ExperimentCommand={action:'start'|'pause'|'resume'|'cancel';sha256:string;revision:number;administrator_reason?:string};
export type TrialVerification={id:string;state:'pending'|'running'|'passed'|'failed'|'verifier_error';reason?:string;checks?:boolean[];verdicts?:CodeVerdict[]};
export type VerificationEvidence={
  format:'harniqo.verification.v1';organization_id:string;project_id:string;experiment_id:string;manifest_sha256:string;
  ordinal:number;task:number;candidate:number;repetition:number;trial_id:string;run_id:string;agent_attempt_id:string;
  input_sha256:string;output_sha256:string;artifact_sha256:string|null;
  verifier:'exact_text'|'artifact_sha256'|'file'|'code'|'browser'|'judge';verifier_revision_id:string;
  program_sha256:string;rule_sha256:string;environment_sha256:string;
  verification:TrialVerification;score:0|1|null;
  judge?:{profile_id:string;model:string;criteria:number;usage:{prompt_tokens:number;completion_tokens:number}|null};
  requested_at:string;issued_at:string;recorded_at:string;finished_at:string;
  stop:{method:'libvirt_absent_after_confirmed_start'|'libvirt_absent_without_dispatch'|'libvirt_destroy_then_absent';
    confirmed_at:string;proof_sha256:string};
};
export type VerificationArchive={document:string;sha256:string};
export const validVerificationArchive=contractValidator<VerificationArchive>('VerificationArchive');
const validEvidence=contractValidator<VerificationEvidence>('VerificationEvidence');
export function verificationDocument(document:string):VerificationEvidence|null {
  let value:unknown;
  try {value=JSON.parse(document);} catch {return null;}
  if(!validEvidence(value)) return null;
  const {verification:v,judge}=value;
  if(new Set([v.id,value.trial_id,value.agent_attempt_id]).size!==3) return null;
  if(value.stop.method==='libvirt_absent_without_dispatch' && value.score!==null) return null;
  if(!gradeMatches(value.verifier,v,judge?.criteria)||
     !artifactMatches(value.verifier,v,value.artifact_sha256)) return null;
  return value;
}
export type TrialReviewDraft={ordinal:number;evidence_sha256:string;revision:number;decision:'pass'|'fail'|'uncertain';reason:string};
export type TrialReview=TrialReviewDraft & {id:string;author_id:string;created_at:string};
export type TrialReviewEvidence={
  experiment_id:string;sha256:string;ordinal:number;trial_id:string;run_id:string;agent_attempt_id:string;
  verification:TrialVerification;judge?:TrialVerification;policy?:JudgeVerifier;
  prompt:string;success_condition:string;output:string;output_sha256:string;artifact_sha256:string|null;
};
export type TrialReviewPage={evidence:TrialReviewEvidence;evidence_sha256:string;revision:number;records:TrialReview[];next_before:number|null};
export const validTrialReviewPage=contractValidator<TrialReviewPage>('TrialReviewPage');
export const validTrialReview=contractValidator<TrialReview>('TrialReview');
export const validTrialReviewDraft=contractValidator<TrialReviewDraft>('TrialReviewDraft');
export type ExperimentProgress={
  can_review?:boolean;
  experiment_id:string;sha256:string;revision:number;can_control:boolean;can_delegate_stop?:true;
  state:'planned'|'running'|'paused'|'cancelling'|'cancelled'|'finished';
  items:{ordinal:number;review_count?:number;verification?:TrialVerification;judge?:TrialVerification;state:ComparisonProgress['items'][number]['state']|'incompatible';
    retry?:{first_attempt_id:string;attempt_id:string;reason:'never_authorized'|'not_dispatched';first_environment_ms:number};
    session_id:string|null;run_id:string|null;attempt_id:string|null;issue:string|null}[];
};
export const validExperimentCommand=contractValidator<ExperimentCommand>('ExperimentCommand');
export const validExperimentProgress=contractValidator<ExperimentProgress>('ExperimentProgress');

type ExperimentCosts={model:string|null;environment:string|null};
export type ExperimentAttemptUsage=ExperimentCosts & {
  attempt_id:string;retry:boolean;input_tokens:number|null;output_tokens:number|null;total_tokens:number|null;environment_ms:number|null;
  estimate:(ExperimentCosts & {currency:string;price_version:string})|null;
};
export type ExperimentTrialUsage={
  ordinal:number;run_id:string|null;billing:'no_run'|'unpriced'|'reserved'|'awaiting_bill'|'released'|'settled';
  held:string|null;amount:string|null;settlement_id:string|null;previous_amount:string|null;attempts:ExperimentAttemptUsage[];
};
export type VerificationCharge=ExperimentCosts & {
  ordinal:number;judge:boolean;verification_id:string|null;billing:Exclude<ExperimentTrialUsage['billing'],'no_run'>;
  held:string|null;amount:string|null;previous_amount:string|null;settlement_id:string|null;
  input_tokens:number|null;output_tokens:number|null;
};
export type ExperimentUsage={
  report_removed?:true;
  grading:ExperimentCosts & {reserved:number;awaiting_bill:number;released:number;settled:number;corrected:number;unpriced:number;
    held:string|null;amount:string|null;combined_amount:string|null;combined_held:string|null;items:VerificationCharge[]};
  experiment_id:string;sha256:string;as_of:string;planned:number;admitted:number;currency:string|null;
  billing:ExperimentCosts & {reserved:number;awaiting_bill:number;released:number;settled:number;corrected:number;unpriced:number;
    held:string|null;pending_hold:string|null;amount:string|null;over_limit:boolean|null};
  usage:{attempts:number;retries:number;input_tokens:string|null;output_tokens:string|null;total_tokens:string|null;
    environment_ms:string|null;inputs_known:number;outputs_known:number;tokens_known:number;duration_known:number};
  estimates:(ExperimentCosts & {currency:string;models:number;environments:number})[];
  items:ExperimentTrialUsage[];
};
export const validExperimentUsage=contractValidator<ExperimentUsage>('ExperimentUsage');
export type TrialOutcome='passed'|'task_failed'|'verifier_error'|'infrastructure_error'|'execution_error'|
  'skipped'|'incompatible'|'cancelled'|'unknown'|'missing'|'pending'|'grading';
export type ReportTrial={
  ordinal:number;trial_id:string;candidate:number;task:number;repetition:number;
  first_attempt_id:string|null;pruned:boolean;answers:number;decisions:number;
  wait_ms:number|null;startup_ms:number|null;execution_ms:number|null;human_ms:number|null;grading_ms:number|null;
  artifact_id:string|null;delivery:'not_passed'|'verified'|'unavailable'|'unknown';
  archived:boolean;first:TrialOutcome;final:TrialOutcome;
};
export type ExperimentReport={
  reliability?:FaultObservation[];
  format:'harniqo.report.v1';progress:ExperimentProgress;usage:ExperimentUsage;items:ReportTrial[];
  summary:ReturnType<typeof experimentSummary>;
};
// Keep the desktop export and the offline preflight on the same allowlist.
// Hash model identifiers, including the judge, without exposing private names.
export function exchangeManifest(plan:ExperimentManifest,digest:(value:string)=>string) {
  const {draft,dataset,budget}=plan;
  const {spend}=budget;
  return {
    draft,platform_epoch:plan.platform_epoch,initial_memory:plan.initial_memory,
    dataset:{id:dataset.id,sha256:dataset.sha256,version:dataset.version,confidential:dataset.confidential},
    tasks:plan.tasks.map(t=>({
      position:t.position,input_sha256:t.input_sha256,files:t.files,require_approval:t.require_approval,
      verifier:t.verifier,verifier_sha256:t.verifier_sha256,version_id:t.version_id,version_sha256:t.version_sha256,
      judge:t.judge?{profile_id:t.judge.profile_id,model_sha256:digest(t.judge.model),criteria:t.judge.criteria,
        verifier_sha256:t.judge.verifier_sha256,version_id:t.judge.version_id,version_sha256:t.judge.version_sha256}:null,
    })),
    candidates:plan.candidates.map(({pin:p,deployment_id,issues,accepts_files,estimate})=>({
      deployment_id,issues,accepts_files,estimate,
      pin:p?{
        harness:isHarness(p.harness)?p.harness:'other',
        harness_release_id:p.harness_release_id,adapter_release_id:p.adapter_release_id,release_id:p.release_id,
        integration_mode:p.integration_mode,profile:p.profile,stage:p.stage,stop_guarantee:p.stop_guarantee,
        deployment_revision_id:p.deployment_revision_id,configuration_revision_id:p.configuration_revision_id,
        configuration_sha256:p.configuration_sha256,model_sha256:digest(p.model),image_digest:p.image_digest,
        parameters_sha256:p.parameters_sha256,network_sha256:p.network_sha256,environment_sha256:p.environment_sha256,
        limits:p.limits,approval_enabled:p.approval_enabled,tool_policy:p.tool_policy,memory_policy:p.memory_policy,
        skills:p.skills.map(s=>s.sha256),mcp:p.mcp?.map(m=>m.manifest_sha256)??null,
      }:null,
    })),
    budget:{budget_policy_id:budget.budget_policy_id,spend:spend?{
      revision_id:spend.revision_id,currency:spend.currency,planned_hold:spend.planned_hold,
      per_run_hold:spend.per_run_hold,per_verification_hold:spend.per_verification_hold??null,
      verification_count:spend.verification_count??null,
    }:null},
    eligible:plan.eligible,trials:plan.trials,
  };
}

export const validExperimentExchange=contractValidator('ExperimentExchange');
export const validTrialTrace=contractValidator('TrialTrace');
export const validExperimentReport=contractValidator<ExperimentReport>('ExperimentReport');

type Status=ExperimentProgress['items'][number];
// Both report formats carry the frozen scoring policy. Only live responses
// and evidence archives include reasons, individual checks and test verdicts.
function gradeMatches(kind:ExperimentTask['verifier'],v:TrialVerification,criteria?:number) {
  if(v.state==='pending'||v.state==='running') return true;
  if(v.state==='verifier_error') return kind==='judge'||!v.reason?.startsWith('JUDGE_');
  const pass=v.state==='passed';
  switch(kind) {
    case 'exact_text':return !v.checks&&!v.verdicts&&(pass||v.reason==='text_mismatch');
    case 'artifact_sha256':return !v.checks&&!v.verdicts&&(pass||v.reason==='artifact_missing'||v.reason==='artifact_mismatch');
    case 'code':return pass?!!v.verdicts:['tests_failed','artifact_missing','source_limit'].includes(v.reason!);
    case 'file':return pass?!!v.checks:['structure_mismatch','artifact_missing','invalid_document'].includes(v.reason!);
    case 'browser':return pass?!!v.checks:['state_mismatch','invalid_actions','action_unavailable'].includes(v.reason!);
    case 'judge':return !!v.checks && v.checks.length===criteria && (pass||v.reason==='rubric_mismatch');
    case 'human':return false;
  }
}

function artifactMatches(kind:ExperimentTask['verifier'],v:TrialVerification,artifact:string|null) {
  if(!['artifact_sha256','file','code'].includes(kind)) return !artifact;
  if(v.state==='passed') return !!artifact;
  // Redacted failures omit the reason and can represent either a missing or a wrong file.
  if(v.state==='failed'&&v.reason) return (v.reason==='artifact_missing')===!artifact;
  return true;
}

export function matchesTrialGrading(task:ExperimentTask,status:Status,row?:ReportTrial) {
  const {verification:v,judge}=status;
  if(!v) return !judge&&!row?.archived&&!row?.artifact_id;
  const policy=task.judge,primary=task.verifier==='judge';
  if(!task.version_id||!task.version_sha256||task.verifier==='human'||
    !!judge!==(!primary&&!!policy)) return false;
  if(primary&&(!policy||task.version_id!==policy.version_id||task.version_sha256!==policy.version_sha256||
    task.verifier_sha256!==policy.verifier_sha256)) return false;
  if(row) {
    if(row.archived&&(v.state==='pending'||v.state==='running')) return false;
    if(!artifactMatches(task.verifier,v,row.artifact_id)) return false;
  }
  return true;
}

export function matchesLiveGrading(task:ExperimentTask,status:Status,row?:ReportTrial) {
  return matchesTrialGrading(task,status,row) &&
    (!status.verification||gradeMatches(task.verifier,status.verification,task.judge?.criteria)) &&
    (!status.judge||gradeMatches('judge',status.judge,task.judge?.criteria));
}

export function trialOutcome(status:Status,row:Pick<ReportTrial,'archived'|'execution_ms'>):TrialOutcome {
  switch(status.state) {
    case 'incompatible':case 'cancelled':return status.state;
    case 'reconciling':return 'unknown';
    case 'failed':
      if(!status.run_id) return 'skipped';
      return row.execution_ms===null?'infrastructure_error':'execution_error';
    case 'succeeded': {
      const grade=status.verification?.state;
      if(!grade) return 'missing';
      if(grade==='running'||grade==='pending') return 'grading';
      if(!row.archived) return 'unknown';
      return grade==='failed'?'task_failed':grade;
    }
    default:return 'pending';
  }
}

// One planned Trial remains one observation even if its first Attempt could
// never dispatch. A secondary Judge or review cannot override the primary grade.
export function experimentSummary(items:ReportTrial[],progress:ExperimentProgress) {
  function measure(rows:ReportTrial[],field:'first'|'final') {
    const groups=new Map<string,{valid:number;passed:number}>();
    let passed=0,valid=0,delivered=0;
    for(const r of rows) {
      if(r[field]!=='passed' && r[field]!=='task_failed') continue;
      const key=r.task+'-'+r.candidate;
      const pair=groups.get(key)??{valid:0,passed:0};
      pair.valid++;valid++;
      if(r[field]==='passed') {
        passed++;pair.passed++;
        if(r.delivery==='verified') delivered++;
      }
      groups.set(key,pair);
    }
    const repeated=[...groups.values()].filter(g=>g.valid>1);
    return {planned:rows.length,valid,passed,delivered,repeated:repeated.length,
      mixed:repeated.filter(g=>g.passed>0&&g.passed<g.valid).length};
  }
  function both(rows:ReportTrial[]) {
    return {first:measure(rows,'first'),final:measure(rows,'final')};
  }
  return {...both(items),candidates:[...new Set(items.map(r=>r.candidate))].sort((a,b)=>a-b)
    .map(candidate=>({candidate,...both(items.filter(r=>r.candidate===candidate))})),
    retries:progress.items.filter(i=>i.retry).length,
    assisted:items.filter(r=>r.answers+r.decisions>0).length,
    reviewed:progress.items.filter(i=>i.review_count).length,
    conflicts:items.filter(r=>{
      const judge=progress.items[r.ordinal-1]?.judge?.state;
      return (r.final==='passed' && judge==='failed') || (r.final==='task_failed' && judge==='passed');
    }).length};
}

type Funds={currency:string;amount_limit:string;held:string;settled:string;available:string};
type Statement=Funds & {
  revision_id:string;per_run_hold:string;per_verification_hold:string|null;awaiting_bills:number;
  unpriced_runs:string;unpriced_grades:string;reserved:string;pending_hold:string;billed:string;
  settled_count:string;corrected_count:string;model:string;environment:string;storage:string|null;grading:string;retry_included:string;
  held_delta:string;settled_delta:string;count_delta:string;alerts:string[];
};
type LimitValues={run_limit:number;concurrent_limit:number;storage_limit:string|null;revision:number};
type CurrentLimits<T>=LimitValues & {storage_used:string;admitted_runs:number;active_reservations:number;money:T|null};
export type UsageLimits={
  organization_id:string;project_id:string;observed_at:string;organization_storage_exhausted:boolean;
  organization_funds_exhausted:boolean;project:CurrentLimits<Statement>;organization:(CurrentLimits<Funds>&{currencies:{currency:string;held:string;settled:string;pending_hold:string;awaiting_bills:string}[]})|null;
  history:{scope:'organization'|'project';actor_id:string;reason:string;revision:number;changed_at:string}[];
};
type Price={currency:string;amount_limit:string};
export type UsageLimitsChange=LimitValues & {reason:string} & (
  {scope:'organization';money:Price|null} |
  {scope:'project';money:(Price & {previous_revision_id:string|null;per_run_hold:string;per_verification_hold:string})|null}
);
export const validUsageLimits=contractValidator<UsageLimits>('UsageLimits');
export const validUsageLimitsChange=contractValidator<UsageLimitsChange>('UsageLimitsChange');

export type RetentionCategory='inputs'|'history'|'traces'|'artifacts'|'reports'|'audit';
export type RetentionPolicy={hold:boolean;days:Record<RetentionCategory,number|null>};
export type RetentionChange=RetentionPolicy & {
  scope:'project'|'organization'; project_revision:number; organization_revision:number;
  reason:string; confirmation:string|null;
};
export type RetentionSettings={
  organization_id:string; project_id:string; can_manage_organization:boolean; can_manage_project:boolean;
  organization:RetentionPolicy & {revision:number}; project:RetentionPolicy & {revision:number};
  effective:RetentionPolicy; committed_revision:number|null;
  preview:null|{
    scope:RetentionChange['scope']; confirmation:string; effective:RetentionPolicy;
    impact:{projects:number; active_runs:number; uncertain_runs:number; unsettled_runs:number;
      categories:Record<RetentionCategory,{total:number; protected:number; due:number}>};
  };
};
export const validRetentionSettings=contractValidator<RetentionSettings>('RetentionSettings');
export const validRetentionChange=contractValidator<RetentionChange>('RetentionChange');

export type DispositionCommand={scope:'run'|'session'} & (
  {action:'preview';confirmation:null}|{action:'archive'|'restore'|'delete_traces'|'delete_inputs'|'delete_artifacts'|'delete_history'|'delete_audit'|'delete_reports';confirmation:string}
);
export type DispositionImpact={
  organization_id:string;project_id:string;run_id:string;session_id:string;
  scope:DispositionCommand['scope'];confirmation:string;trace_confirmation?:string;
  inputs_confirmation?:string;artifacts_confirmation?:string;history_confirmation?:string;audit_confirmation?:string;
  reports_confirmation?:string;report_selection?:{kind:'comparison'|'experiment';id:string;runs:number;reviews:number}[];
  file_removals?:{pending:number;deleted:number};
  committed:{action:'archive'|'restore'|'delete_traces'|'delete_inputs'|'delete_artifacts'|'delete_history'|'delete_audit'|'delete_reports';changed:number}|null;
  runs:number;archived:number;active_runs:number;uncertain_runs:number;pending_writers:number;
  unsettled_runs:number;managed_instances:number;branches:number;effective:RetentionPolicy;
  categories:Record<RetentionCategory,{total:number;linked:number;within_retention:number;retain_until:string|null}>;
};
export const validDispositionCommand=contractValidator<DispositionCommand>('DispositionCommand');
export const validDispositionImpact=contractValidator<DispositionImpact>('DispositionImpact');

export type TaskExportRequest=Pick<DispositionImpact,'scope'|'confirmation'>;
export type TaskExportReceipt=TaskExportRequest & {
  format:'harniqo.tasks.v1';run_id:string;session_id:string;runs:number;pruned_runs:number;entries:number;sha256:string;
};
export const validTaskExportRequest=contractValidator<TaskExportRequest>('TaskExportRequest');
export const validTaskExportReceipt=contractValidator<TaskExportReceipt>('TaskExportReceipt');

// Canonical USTAR subset shared by the writer and the desktop verifier. Only
// regular files at generated paths. Original user filenames stay in JSON.
const archiveId='[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}';
const archivePath=new RegExp(`^(?:(?:manifest|receipt)[.]json|runs/${archiveId}/(?:record|events-[0-9]+)[.]json|(?:inputs|artifacts)/${archiveId}[.]bin|reports/(?:comparison|experiment)-${archiveId}[.]json)$`,'u');
export function taskTarHeader(name:string,size:number) {
  if(!archivePath.test(name)||name.length>99||!Number.isSafeInteger(size)||size<0||size>0o77777777777)
    throw Error('invalid_archive_member');
  const header=new Uint8Array(512);
  const put=(offset:number,value:string)=>header.set(new TextEncoder().encode(value),offset);
  put(0,name);
  put(100,'0000600\0'+'0000000\0'+'0000000\0');
  put(124,size.toString(8).padStart(11,'0'));
  put(136,'00000000000');
  put(148,'        0');
  put(257,'ustar\0'+'00');
  put(148,header.reduce((a,b)=>a+b,0).toString(8).padStart(6,'0')+'\0 ');
  return header;
}

export type OrganizationRole='owner'|'admin'|'member';
export type ProjectRole='maintainer'|'operator'|'approver'|'viewer';
export type AuditValues = Partial<{
  enabled:boolean; can_read:boolean; can_submit:boolean; can_manage_deployments:boolean; can_approve:boolean; revoked:boolean;
  draft_option_id:string; published_deployment_revision_id:string; deployment_id:string; option_id:string; installation_id:string; principal_id:string; recipient:string; deployment_revision_id:string;
  revision:number; secret_version:number; authority:OrganizationRole; mode:'accepting'|'draining';
  state:'pending'|'accepted'|'revoked'|'draining'|'awaiting_data'|'preparing'|'completed'|'cancelled';
  roles:('member'|'admin'|ProjectRole)[];
}>;
export type AuditEvent = {
  id:string; recorded_at:string; actor_id:string|null; source:'member'|'operator'|'service';
  kind:'identity'|'organization_role'|'project_access'|'invitation'|'deployment'|'admission'|'option'|'template'|'rollout'|'mcp_installation'|'mcp_grant'|'model_credential'|'mcp_credential'|'budget_access'|'retention_access'|'quota'|'retention';
  target_id:string; before:AuditValues|null; after:AuditValues|null;
};
export type AuditQuery = {project_id:string|null; after?:string};
export type AuditPage = {organization_id:string;principal_id:string;project_id:string|null;items:AuditEvent[];next:string|null};
export const validAuditPage = contractValidator<AuditPage>('AuditPage');

export type TeamQuery={section:'projects'|'members'|'invitations';project_id?:string;after?:string};
type TeamContext={organization_id:string;principal_id:string;revision:number};
export type TeamAction=
  | {action:'create_project';name:string;run_limit:number;concurrent_limit:number}
  | {action:'invite_org';subject:string;roles:['member'|'admin']}
  | {action:'set_org';target_id:string;roles:['member'|'admin'|'removed']}
  | {action:'transfer';target_id:string}
  | {action:'invite_project'|'set_project';target_id:string;project_id:string;roles:ProjectRole[]}
  | {action:'accept'|'revoke';invitation_id:string};
export type TeamChange=TeamContext & TeamAction;
export type TeamReceipt={revision:number;project_id:string|null;invitation_id:string|null};
export type TeamMember={id:string;authority:OrganizationRole;roles:(ProjectRole|'deployment_manager')[]};
export type TeamPage=TeamContext & {name:string;authority:OrganizationRole|'guest';next:string|null} & (
  | {section:'projects';project_id:null;items:{id:string;name:string;manage:boolean;roles:TeamMember['roles']}[]}
  | {section:'members';project_id:string|null;items:TeamMember[]}
  | {section:'invitations';project_id:null;items:{id:string;name:string;sender:string;recipient:string;project_id:string|null;
      roles:('member'|'admin'|ProjectRole)[];expires_at:number}[]});
export const validTeamPage=contractValidator<TeamPage>('TeamPage');
export const validTeamChange=contractValidator<TeamChange>('TeamChange');
export const validTeamReceipt=contractValidator<TeamReceipt>('TeamReceipt');

export type RunInputs = {
  scope:{organization_id:string;project_id:string};
  run_id:string;
  snapshot:{id:string;files:{file_object_id:string;filename:string;size_bytes:number;media_type:string;sha256:string}[]};
};
export const validRunInputs=contractValidator<RunInputs>('RunInputs');
