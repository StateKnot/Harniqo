import {isHarness,isPluginHarness} from '@harniqo/client/harness-id';
import { createHash, randomUUID } from 'node:crypto';
import { contractVersion } from '@harniqo/client/runtime';
import { DESKTOP_TELEMETRY, type DiagnosticPreview, type HarnessDeployment, type HarnessRun } from '../shared/interface';
import { WorkbenchError } from './run-stream';

// Only validated enums, measurements and local release data. Never serialize
// a Run, backend error, log, tool name, task title or arbitrary extension.
export function diagnosticPreview(run:HarnessRun,harness:HarnessDeployment['harness'],
  build:{sourceCommit:string;appVersion:string},hasActivity:boolean):DiagnosticPreview {
  if (!isHarness(harness) || !/^[a-f0-9]{40}$/.test(build.sourceCommit)
    || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(build.appVersion)) throw new WorkbenchError('invalid_workbench_response');
  const outcomes={succeeded:0,failed:0,denied:0,cancelled:0};
  let slowestMs=0;
  for (const tool of run.tools??[]) {
    outcomes[tool.outcome]++;
    slowestMs=Math.max(slowestMs,tool.elapsedMs);
  }
  const json=JSON.stringify({
    format:'harniqo.diagnostic.v1',
    generated_at:new Date().toISOString(),
    desktop:{version:build.appVersion,commit:build.sourceCommit,platform:process.platform,arch:process.arch,
      electron:process.versions.electron??null,contract:contractVersion},
    telemetry:DESKTOP_TELEMETRY,
    execution:{harness:isPluginHarness(harness)?'external-plugin':harness,state:run.state,revision:run.revision,
      failure:run.recovery?.category??null,last_event_at:run.recovery?.lastEventAt??null,
      can_rerun:run.recovery?.canRerun??null,has_successor:!!run.recovery?.nextRunId,
      attempt_recorded:!!run.identity?.attemptId,native_receipt:!!run.identity?.nativeRunId,
      recovery_mode:run.identity?.native?.recovery??null},
    activity:hasActivity?{state:run.activityState??null,pruned:!!run.eventsPruned,has_earlier:!!run.hasEarlierTools,
      recent_tools:outcomes,slowest_recent_ms:run.tools?.length?slowestMs:null}:null,
  },null,2)+'\n';
  return {ticket:randomUUID(),json,sha256:createHash('sha256').update(json).digest('hex')};
}
