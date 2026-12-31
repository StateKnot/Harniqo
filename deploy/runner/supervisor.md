# Outbound Runner

For desktop-managed VM workspaces see [managed host configuration](../workbench/managed-host.md#configure-the-linux-host). Enroll with an empty targets array first. Add managedWorkspaces after registration, using the same persistent identity.

Run the supervisor under a dedicated unprivileged Linux account using Node 24.22.1, the installed workspace dependencies and OpenSSL at `/usr/bin/openssl`. The Runner makes outbound HTTPS requests to the control plane’s Runner listener. The Harniqo desktop uses its existing HTTP or HTTPS workbench address. Provision the Runner with the control plane’s TLS root and expected platform, epoch, organization, project and target IDs. The control plane binds the one-time ticket to the target and pool.

Install the source checkout at `/opt/harniqo` and the pinned Node at `/opt/harniqo/node/bin/node`, or adjust the supplied [systemd unit](supervisor.service). The account needs read access to the config, ticket and connector credentials, and exclusive write access to its local state directory. Keep the config and token as private regular files owned by this account (0600). Use an owner-only physical directory for the SQLite ledger, on local durable storage. The service unit creates `/var/lib/harniqo-runner` with these permissions. Use a distinct directory and enrolled identity per Runner.

The private config takes the following fields. Substitute real UUIDs and absolute paths. The runtime IDs and connector certificates come from the eligible dedicated Hermes connectors on this host. Enable only targets dedicated to this Runner pool. The private connector control keys and the Runner platform identity stay on the host.

```json
{
  "platformOrigin": "https://runner.example.internal:10068",
  "platformCaFile": "/etc/harniqo-runner/platform-ca.pem",
  "platformId": "<platform UUID>",
  "platformEpoch": "<platform epoch UUID>",
  "organizationId": "<organization UUID>",
  "projectId": "<project UUID>",
  "executionTargetId": "<execution target UUID>",
  "stateDirectory": "/var/lib/harniqo-runner",
  "tokenFile": "/etc/harniqo-runner/ticket",
  "buildId": "<release build identifier>",
  "targets": [{
    "runtimeInstanceId": "<runtime instance UUID>",
    "origin": "https://127.0.0.1:10062",
    "caFile": "/etc/harniqo-runner/connector-ca.pem",
    "certFile": "/etc/harniqo-runner/controller.pem",
    "keyFile": "/etc/harniqo-runner/controller.key"
  }]
}
```

The registration ticket grants one enrollment, with exact-request replay for a lost reply. Initial enrollment and subsequent certificate rotations generate a P-256 key on the Runner. The SQLite transaction retains the pending key and CSR until the signed certificate is confirmed. Keep this ledger across restarts. Losing the ledger requires fencing/revoking the old registration and reconciling its writers before enrolling a replacement. Rotation needs network connectivity before certificate expiry. Remove the consumed ticket after successful enrollment. The supervisor continues using its own short-lived certificate.

After the scope and contract handshake, the supervisor advertises capacity and offers individual runtime IDs with the SHA-256 digest observed from each live connector. A Runner with an empty target list can enroll and heartbeat with zero capacity. Each claim is recorded locally, renewed and rechecked before the connector receives its matched prompt. Starts and terminal results are recoverable by exact Attempt and native Run. A failed or ambiguous native start remains held until the connector proves its identity. A definitive authorization failure or expired lease stops new execution and requests a verified stop for a known native writer. The connector’s independent host deadline covers supervisor crashes. Retain both ledgers for reconciliation. The dedicated backend supports text, attached inputs and verified text replies. Enable storage on the [Runner API](../workbench/runner-api.md) and apply all migrations from the matching control-plane checkout before upgrading the Supervisor. A v2 target verifies the frozen file list and each file digest before launch. Interrupted transfers resume from the connector’s confirmed offset. When a reply exceeds the output budget or RunOutput limit, contains a NUL, or cannot be encoded as Unicode, the Runner verifies writer exit and reports a failed Run with `native_reply_unrepresentable` (or `!` when the budget cannot fit the diagnostic). After writer exit the Supervisor declares the frozen output list. It streams only the files still missing and waits for the platform to confirm every publication. The dedicated backend acknowledges the exact manifest to the connector after the platform commits the result.

For a [workspace VM](workspace-vm.md), a cold offer identifies the provisioned slot. A live connector check follows launch. The Supervisor records publication and acknowledges the manifest before physical teardown. The reply requires a signed stop receipt. A cancelled or expired assignment cannot publish new files. A missing acknowledgement never authorizes cleanup. Configure storage before enabling file-producing tasks. Keep the same Runner ledger on restart to recover interrupted transfers.

The Supervisor checks the earlier of the assignment deadline and the VM lease deadline after the Broker replies and immediately before native start, approval or clarification. A late running observation does not authorize a start. If the deadline passes while the local start intent is being committed, the Supervisor retracts that intent only before calling the connector. Once the call begins, recovery must look up the original receipt. The diagnostics `assignment_lease_expired` and `vm_lease_expired` indicate a withheld dispatch. Check host time, local journal latency and renewal delivery. Confirm host shutdown separately before reassigning a slot.

When shutdown catches a lost native start response, the Supervisor makes one read-only lookup against the original guest journal with a 750 ms deadline. The lookup uses the original Attempt and request digest. It cannot start a writer or extend the execution lease. A guest that already stopped cannot be queried. The Supervisor keeps the receipt or uncertainty and retries the same signed stop report from its local ledger until the API acknowledges it. Conflicting observations require reconciliation. Preserve the ledger, guest disk and Broker journal. A physically interrupted Run has no resumable process. Only a verified terminal result can supply a final reply.

Use a stable source checkout and install the unit as `harniqo-runner.service`. After provisioning the operator ticket, private config and connector targets, start it with `systemctl enable --now harniqo-runner.service`. Check its local journal for bounded error categories and use the platform’s service registration state to observe successful negotiation and heartbeat. Renew the host’s connector certificates and platform trust roots through the deployment’s normal private configuration process.

## Running progress

On a connector advertising the native event protocol, the Supervisor follows the acknowledged native Run. Only preview text and tool completion metadata are sent. The application keeps one outstanding page per assignment in its private, synchronous SQLite transaction. Retain the original state directory on restart. A lost response causes the exact same page to be resent before another native read. The VM follows the same path while authorized. A revoked assignment stops execution and does not replay unacknowledged data under another lease.

The native cursor counts private frames too. The source sequence counts only delivered events. The preview stops at 32,768 native frames, 4,096 projected events or the smaller of 256 KiB and one quarter of the configured output limit. The terminal record distinguishes a closed stream, a gap, an unavailable stream and a limit. The final reply is always obtained independently.

## Full state volume

When SQLite cannot grow the ledger, the Supervisor reports `supervisor_storage_full`, cancels local scheduling and exits with status 73. The supplied units exclude this status from automatic restarts. A storage failure cannot confirm a writer exit. Keep the independent Broker running and reconcile its signed stop evidence for outstanding VM leases. Pending claims or committed batches may already be known to the platform.

Pause dispatch to the affected host. Stop any socket activation for a grading slot while recovering. Restore free space or quota on the same volume without deleting the database, WAL or shared memory files. Check the original directory ownership and deployment identity, then restart the original service with its configured sockets. Confirm the heartbeat, original claim IDs, event acknowledgements and VM status before resuming dispatch. A missing stop receipt remains pending reconciliation.

## Export a pending VM stop

When normal delivery is unavailable, fence the affected Runner and pause new dispatches. Check other assignments before stopping its Supervisor. As the dedicated service account on the original host, use the original configuration and the Run UUID shown in the workbench. Choose a new absolute output path in a private directory.

```sh
node apps/runner/supervisor/service.mjs "$RUNNER_CONFIG" --export-vm-stop "$RUN_ID" "$VM_STOP_JSON"
```

The command opens the existing SQLite ledger exclusively and keeps its assignments intact. It requires one matching pending stop, with no saved terminal result or platform acknowledgement. It rejects a busy ledger, a different deployment, a missing or inconsistent stop and an existing output file. It contacts neither the Broker nor the platform.

The mode-0600 file contains only the assignment ID, binding and signed stop. Keep the original ledger private. Preserve any unreported native observations for reconciliation. Export does not confirm a stop or deliver a reply. Follow [control-plane verification](../workbench/runner-api.md#recover-a-stopped-vm-after-losing-its-runner) before considering the Run resolved.
