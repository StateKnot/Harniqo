import type { AssignmentIdentity } from './workbench-execution/index.ts';
import type { AcceptedRun, ProjectPrincipal } from './workbench-store/index.ts';

type Write = (line: string) => void;
type Operation = 'submit' | 'lookup' | 'rerun' | 'stop';

// Only identifiers from authorized database receipts and server-generated metadata.
// Never serialize a request, an Error or an execution identity wholesale.
function record(write: Write, fields: Record<string, string | number>) {
  try {
    write(JSON.stringify({time: new Date().toISOString(), ...fields}));
    return true;
  } catch {
    // A failing log destination must never turn a committed command into a retry.
    return false;
  }
}

export function commandReceipt(write: Write, requestId: string, operation: Operation,
  scope: ProjectPrincipal, receipt: Pick<AcceptedRun,'command_id'|'run_id'>) {
  record(write, { event:'command_receipt', request_id:requestId, operation,
    organization_id:scope.organizationId, project_id:scope.projectId,
    run_id:receipt.run_id, command_id:receipt.command_id });
}

export function requestFailure(write: Write, requestId: string, status: number, code: string) {
  record(write, { event:'workbench_error', request_id:requestId, status, code });
}

// One connector binding can be checked on every poll. A restart or eviction
// can emit the same association again, so these records are not start counts.
export function assignmentLog(write: Write) {
  const observed = new Set<string>();
  return (assignment: Readonly<AssignmentIdentity>) => {
    const { organizationId, projectId, runId, commandId, attemptId, runtimeInstanceId } = assignment;
    if (observed.has(attemptId)) return;
    if (record(write, { event:'execution_binding', organization_id:organizationId,
      project_id:projectId, run_id:runId, command_id:commandId, attempt_id:attemptId,
      runtime_instance_id:runtimeInstanceId })) {
      observed.add(attemptId);
      if (observed.size > 1024) observed.delete(observed.values().next().value!);
    }
  };
}
