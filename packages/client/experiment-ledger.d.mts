import type { FaultObservation, ExperimentManifest, ExperimentProgress, ExperimentUsage, ExperimentTrialUsage, ReportTrial, VerificationCharge } from './runtime.ts';

export class TrialBillingConflict extends Error {
  readonly ordinal:number;
  readonly reason:'run_release'|'grade_release'|'grade_stop'|'judge_usage';
  constructor(ordinal:number,reason:TrialBillingConflict['reason']);
}
export function reconcilePlanBudget(manifest:ExperimentManifest):void;
export function reconcileTrace(row:ReportTrial,status:ExperimentProgress['items'][number],
  trace:{last_seq:number;pruned_through:number;state:string;events:Array<{
    seq:number;type:string;state:string|null;attempt_id:string|null;link:number|null
  }>},sample?:FaultObservation):void;
export function reconcileProgress(execution:ExperimentProgress['items'],items?:ReportTrial[]):{runs:number;attempts:number};
export function reconcileExecution(items:ReportTrial[],execution:ExperimentProgress['items'],
  totals:Pick<ExperimentUsage,'admitted'|'usage'>):void;
export function validAttemptUsage(attempts:ExperimentTrialUsage['attempts']):boolean;
export function reconcileUsagePage(manifest:ExperimentManifest,page:ExperimentUsage):void;
export function reconcileTrial(manifest:ExperimentManifest,row:ReportTrial,status:ExperimentProgress['items'][number],
  bill:ExperimentTrialUsage,fees:VerificationCharge[]):void;
export type CandidateCosts={
  admitted:number;settled:number;pending:number;unpriced:number;released:number;
  model:string|null;environment:string|null;retry:string|null;grading:string|null;amount:string|null;held:string|null;
};
export function reconcileLedger(document:unknown):CandidateCosts[];
