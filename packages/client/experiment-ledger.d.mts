import type { ExperimentManifest, ExperimentProgress, ExperimentUsage, ExperimentTrialUsage, ReportTrial, VerificationCharge } from './runtime.ts';

export function reconcileExecution(items:ReportTrial[],execution:ExperimentProgress['items'],
  totals:Pick<ExperimentUsage,'admitted'|'usage'>):void;
export function reconcileTrial(manifest:ExperimentManifest,row:ReportTrial,status:ExperimentProgress['items'][number],
  bill:ExperimentTrialUsage,fees:VerificationCharge[]):void;
export function reconcileLedger(document:unknown):void;
