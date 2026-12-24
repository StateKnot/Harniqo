import type { ExperimentManifest, ExperimentProgress, ExperimentTrialUsage, ReportTrial, VerificationCharge } from './runtime.ts';

export function reconcileTrial(manifest:ExperimentManifest,row:ReportTrial,status:ExperimentProgress['items'][number],
  bill:ExperimentTrialUsage,fees:VerificationCharge[]):void;
export function reconcileLedger(document:unknown):void;
