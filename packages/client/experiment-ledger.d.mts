import type { FaultObservation, ExperimentManifest, ExperimentProgress, ExperimentUsage, ExperimentTrialUsage, ReportTrial, VerificationCharge } from './runtime.ts';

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
export function reconcileLedger(document:unknown):void;
