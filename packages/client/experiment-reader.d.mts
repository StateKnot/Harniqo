import type { ExperimentManifest, ExperimentReport, ExperimentUsage, ReportTrial, TrialVerification, VerificationEvidence } from './runtime.ts';

export type UsageTotals=Pick<ExperimentUsage,'as_of'|'planned'|'admitted'|'currency'|'billing'|'usage'|'estimates'> &
  {grading:Omit<ExperimentUsage['grading'],'items'>};
export type LocalTrace={
  pruned:number;
  events:{
    seq:number;at:string;origin:'platform'|'first'|'retry';
    type:'run.status_changed'|'attempt.result_observed'|'text.delta'|'text.preview_delta'|'tool.started'|'tool.completed'|
      'approval.requested'|'input.requested'|'artifact.ready'|'native.observed'|'usage.recorded'|'subtask.updated'|'other';
    state:'accepted'|'queued'|'provisioning'|'running'|'waiting_approval'|'waiting_input'|'stopping'|'reconciling'|'succeeded'|'failed'|'cancelled'|null;
    outcome:'succeeded'|'failed'|'denied'|'cancelled'|'started'|'completed'|'timeout'|'unknown'|null;
    link:number|null;elapsed_ms:number|null;characters:number|null;
  }[];
};
export type LocalEvidence=Pick<VerificationEvidence,'verification'|'score'|'program_sha256'|'rule_sha256'|'output_sha256'> & {
  sha256:string;stop:VerificationEvidence['stop']['method'];model_sha256?:string;
};
export type LocalReport={
  sourceManifest?:string;source?:LocalReport;
  purpose:ExperimentManifest['draft']['purpose'];asOf:string;manifest:string;hasLedger:boolean;
  summary:ExperimentReport['summary'];usage:ExperimentUsage['usage'];tasks:number;repetitions:number;
  accounting:{
    totals:UsageTotals;
    maxSpend:string|null;
    bills:{item:ExperimentUsage['items'][number];grades:ExperimentUsage['grading']['items']}[];
  }|null;
  candidates:({harness:string;stage:string;model_sha256:string;parameters_sha256:string;environment_sha256:string;network_sha256:string}|null)[];
  rows:(Pick<ReportTrial,'ordinal'|'task'|'candidate'|'repetition'|'first'|'final'|'delivery'|'archived'|
    'wait_ms'|'startup_ms'|'execution_ms'|'human_ms'|'grading_ms'> & {
    trace?:LocalTrace;evidence?:LocalEvidence;judgeEvidence?:LocalEvidence;
    verifier:ExperimentManifest['tasks'][number]['verifier'];verification:string|null;
    grade:TrialVerification['state']|null;judge:TrialVerification['state']|null;
  })[];
};
export function inspectGradeFiles(doc:unknown,paths:ReadonlyMap<string,string>):Promise<number>;
export function readLocalReport(paths:string|readonly string[]):Promise<LocalReport>;
export function readAuditFolder(directory:string):Promise<LocalReport>;
export function read(path:string):Promise<unknown>;
export function inspect(doc:unknown,trace?:unknown):Pick<LocalReport,'purpose'> &
  Pick<ExperimentReport['summary'],'first'|'final'> & {events?:number;pruned_through?:number};
