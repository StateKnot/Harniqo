import type { ExperimentManifest, ExperimentReport, ExperimentUsage, ReportTrial, TrialVerification } from './runtime.ts';

export type LocalReport={
  purpose:ExperimentManifest['draft']['purpose'];asOf:string;manifest:string;hasLedger:boolean;
  summary:ExperimentReport['summary'];usage:ExperimentUsage['usage'];tasks:number;repetitions:number;
  candidates:({harness:string;stage:string;model_sha256:string;parameters_sha256:string;environment_sha256:string}|null)[];
  rows:(Pick<ReportTrial,'ordinal'|'task'|'candidate'|'repetition'|'first'|'final'|'delivery'|'execution_ms'|'grading_ms'> & {
    verifier:ExperimentManifest['tasks'][number]['verifier'];verification:string|null;
    grade:TrialVerification['state']|null;judge:TrialVerification['state']|null;
  })[];
};
export function readLocalReport(path:string):Promise<LocalReport>;
export function read(path:string):Promise<unknown>;
export function inspect(doc:unknown,trace?:unknown):Pick<LocalReport,'purpose'> &
  Pick<ExperimentReport['summary'],'first'|'final'> & {events?:number;pruned_through?:number};
