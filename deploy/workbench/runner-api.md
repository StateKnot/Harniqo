# Register a Linux Runner and route a dedicated Hermes Session

Use this service when the execution host connects outbound to the control plane. The normal desktop entry remains the platform's configured HTTP or HTTPS address. Runner enrollment uses server-authenticated HTTPS. Registered Runners use mutual TLS. Only the control-plane service opens a database connection.

## Control plane

1. Apply the workbench bootstrap from this checkout to install all matching migrations, through 055 for workspace limits, execution references, native logs and isolated branches. The bootstrap provisions independent `runner_api.database-url` and `runner_operator.database-url` credentials. The latter grants scoped revocation to the optional operator endpoint.
2. Install a TLS server certificate that covers the name Runners use. Supply a dedicated Runner client CA and matching protected signing key. Ensure its validity covers the full next 24 hours. The service verifies a P-256 signing request and assigns the registered Runner ID as the leaf subject. The one-day leaf permits client authentication. The operator's enrollment ticket expires after five minutes. The [OpenSSL x509 manual](https://docs.openssl.org/3.0/man1/openssl-x509/) describes the underlying CSR signature check.
3. Configure an owner-only `runner-api.env` alongside the usual workbench files. Use the same `platform` metadata file as the desktop-facing API. Private key files and database URL files must be owned by the service account with mode 0600. Use physical absolute paths for certificate inputs. The OpenSSL executable must implement the OpenSSL 3 x509 options.

```ini
HARNIQO_WORKBENCH_FILE=/absolute/private/workbench/workbench.json
HARNIQO_TLS_CERT_FILE=/absolute/private/workbench/tls/runner-api.pem
HARNIQO_TLS_KEY_FILE=/absolute/private/workbench/tls/runner-api.key
HARNIQO_RUNNER_CA_FILE=/absolute/private/workbench/tls/runner-issuer.pem
HARNIQO_RUNNER_CA_KEY_FILE=/absolute/private/workbench/tls/runner-issuer.key
HARNIQO_RUNNER_API_DB_FILE=/absolute/private/workbench/runner_api.database-url
HARNIQO_RUNNER_API_HOST=127.0.0.1
HARNIQO_RUNNER_API_PORT=10068
```

Select a reachable private interface for remote execution hosts. Keep the connection end-to-end TLS or use a TCP passthrough proxy so the API can verify the peer certificate. Provision the issuer separately from guest images and execution credentials.

Render and enable the unit from the control-plane checkout.

```sh
python3 deploy/workbench/render-units.py --repository "$REPOSITORY" --node "$NODE" \
  --directory "$PRIVATE_DIRECTORY" --unit harniqo-runner-api.service
systemctl --user enable --now "$PRIVATE_DIRECTORY/systemd/harniqo-runner-api.service"
```

## Operator enrollment and revocation

For a [private workspace host](../private/execution.md#首次登记), use `runner-enroll-private` and the enrollment receipt as documented there. The Supervisor itself still consumes a raw ticket.

Select an existing organization/project, a specific target and pool, the platform's current epoch, and the maximum number of concurrently admitted assignments. The destination directory for the ticket must already exist with mode 0700. Use an unused file name.

```sh
node deploy/workbench/bootstrap.mjs "$PRIVATE_DIRECTORY" runner-enroll \
  "$ORG_ID" "$PROJECT_ID" "$TARGET_ID" "$POOL_ID" "$EPOCH" "$MAX_CAPACITY" "$TICKET_FILE"
```

The JSON receipt identifies the Runner and expiry. Deliver the protected ticket file to that Runner. Start the [Supervisor service](../runner/supervisor.md) with its private state directory, trusted API address, expected platform/target identities, and mTLS connection details for each dedicated Hermes connector. It generates its private key locally and persists pending certificate requests and assignment receipts. Configure service startup with the same state directory after a restart. One active registration represents one Supervisor installation. If the identity is lost or its certificate expires, revoke that registration and issue a new ticket to a fresh state directory. Reconcile any unresolved assignment on its original runtime before making that workspace available to a new writer.

Revoke from the operator CLI with the same scope and the Runner ID from enrollment.

```sh
node deploy/workbench/bootstrap.mjs "$PRIVATE_DIRECTORY" runner-revoke \
  "$ORG_ID" "$PROJECT_ID" "$TARGET_ID" "$POOL_ID" "$EPOCH" "$RUNNER_ID"
```

For remote operator automation, configure `HARNIQO_RUNNER_OPERATOR_CA_FILE`, `HARNIQO_RUNNER_OPERATOR_CERT_FILE` and `HARNIQO_RUNNER_OPERATOR_DB_FILE`. Install the operator's exact public client certificate and issuing CA in the API service, and keep its private key with the operator. With that TLS credential, POST the five scope IDs to `/runner/v1/registrations/{runner_id}/revoke` as `organization_id`, `project_id`, `execution_target_id`, `pool_id`, `platform_epoch`. HTTP 204 confirms the registration is revoked. A live connection and a previously negotiated build both lose authorization when the database records revocation.

## Send a workbench instruction

Use a fresh personal Session bound to the current published deployment revision via the existing [configuration binding command](README.md#bind-a-published-hermes-configuration-to-a-private-session). Configure the dedicated connector with that exact runtime, image and configuration digest. Route the Session to its authorized pool before accepting its first Run.

```sh
node deploy/workbench/bootstrap.mjs "$PRIVATE_DIRECTORY" runner-route \
  "$ORG_ID" "$PROJECT_ID" "$SESSION_ID" "$POOL_ID" "$EPOCH"
```

The Supervisor authenticates, negotiates the contract, reports capacity and offers the exact runtime and observed configuration digest. Once the target is available, the member selects the deployment and submits a text instruction from the existing workbench. The Runner retrieves the frozen input over mTLS, calls the scoped connector, and reports the terminal result with its writer-exit evidence. The client reads the Run through its usual history API. A running assignment whose writer cannot be confirmed stays in reconciliation. Existing legacy worker Sessions keep their original dispatch path. For pre-provisioned workspace VMs follow the next section. For attachments, configure `HARNIQO_ASSETS_FILE` on the Runner API with the private object store configuration used by the workbench. Keep it off Runner and guest hosts. Without storage the API strips the file capability from offers. A compatible Supervisor reports file protocol v2 per target. The platform checks the frozen snapshot and active lease for each input request and streams only the bound bytes over mTLS. A Runner receives neither a storage URL nor an object key.
If the connection drops during staging, the next pass takes the byte count from the connector for that Attempt and snapshot. For a partially written file the Supervisor sends `X-Harniqo-Input-Offset` on the same authenticated POST. The API checks the current lease, reads and verifies the entire stored object, then completes the stream only after the final authorization check. It echoes the offset and streams only the remaining bytes to the Runner. A missing echo means a full response from an older API. The Supervisor then skips the staged prefix locally. An unexpected or changed echo aborts the transfer. The connector verifies the assembled file before sealing it. This saves Runner traffic without reducing object store reads.

For generated files the Runner declares a frozen manifest after the native start receipt. Each binary POST includes its declared length and build, platform epoch and lease generation. The API reserves an immutable object key before PUT and verifies the downloaded bytes before publishing a reference in the original Run and Attempt. If the storage receipt is lost the API checks the previous key first. Incomplete declarations block a successful Run. The workbench lists and downloads published artifacts through the existing project routes. A failed transfer can be retried while the lease is current. The normal object cleanup procedure covers abandoned unreferenced keys.

### Bind a sealed workspace VM

Enroll the Supervisor, publish the inner Hermes image as the deployment option and use a fresh personal Session. The inner runtime has 1 vCPU, 1024 MiB RAM and 8192 MiB for HOME and workspace. The [outer workspace VM](../runner/workspace-vm.md) has 2 vCPUs, 4096 MiB RAM and a 16 GiB raw disk. Keep the Broker issuer key (32 raw bytes) accessible only to that Broker and the trusted Runner API. The Broker uses a separate local journal key. The Supervisor forwards signed leases to the Broker. The guest receives only its execution scope and slot-specific model capability.

Set `HARNIQO_VM_BROKER_KEYS_FILE` on the Runner API to a private JSON file containing an array of absolute private issuer key file paths. Protect each file with mode 0600 and make the API service user its owner. The route's `issuer_id` is the lowercase SHA-256 digest of the corresponding 32 bytes. After changing this manifest, restart the Runner API. Retain the keys of unresolved assignments so their physical stop receipts can be verified.

Create a mode-0600 route descriptor with the following fields and run the operator command.

```sh
node deploy/workbench/bootstrap.mjs "$PRIVATE_DIRECTORY" runner-vm-route "$VM_ROUTE_JSON"
```

| Descriptor fields | Value |
|---|---|
| organization_id, project_id, session_id, pool_id, platform_epoch, runner_id | IDs from the published binding and enrollment |
| resource_id, template_id, configuration_sha256 | Physical Broker resource UUID, template identifier, and hash of the sealed Broker descriptor |
| image_digest | Published Hermes container image ID including the `sha256:` prefix. The separate VM base digest is bound by the Broker descriptor. |
| issuer_id | Broker issuer key fingerprint |
| recovery_generation | Positive integer for this Broker state epoch. Start at 1 for a fresh workspace. |
| model_limits | Optional object with all three positive integers `max_requests`, `max_request_tokens` and `max_output_tokens`. The defaults are 32, 4096 and 65536 respectively. The same object may include `max_tool_steps` (1–10000, default 32) and `max_input_tokens` (1–1000000000, default 4194304). |

Each accepted VM Run freezes these gateway limits for its full lifetime. The operator can configure 1–10000 requests, 1–1048576 output tokens per request and a total output reservation up to 1000000000 tokens, at least as large as the per-request ceiling. Reusing a route with different limits fails. Use a new route to change policy. The platform counts gateway calls separately from Harness tool steps.

The gateway permits one completion per request. It adds a missing `max_tokens` or tightens the supplied `max_tokens` or `max_completion_tokens` to the per-request and remaining Run allowance. It refuses conflicting caps and multiple candidates. Each dispatch consumes the maximum output reserved, even when the response is shorter, interrupted or lost. The receipt counts transport completion, including upstream error responses. Native usage and price estimates are tracked separately. These limits apply to managed workspace chat completions only. These limits exclude direct BYOK traffic and cannot guarantee the final provider bill.

Migration 036 adds a cumulative input allowance measured as one estimated token per normalized UTF-8 JSON request byte before output clamping. This covers tool definitions and conversation history. Provider tokenization and additional provider context can differ. The actual receipt remains separate. Each registered Hermes tool needs one grant before invocation, including parallel calls. The private guest endpoint `POST /harniqo/v1/tool-steps` takes just a fresh UUID in `step_id` under the active Attempt credential. Only HTTP 204 permits execution. Lost grants stay charged. The first exhausted limit blocks further grants for that Run. Already authorized operations can finish.

Before applying 036, stop intake, drain VM Runs and stop old gateways. Rebuild the Hermes image and guest base together, publish updated digests and provision replacement routes and workspaces with the matching gateway. The guest requires `tool_step_protocol: 1` in its sealed model file and v2 Attempt credentials. Retain older workspaces and their history under the original access controls. Do not reuse old image bindings. Pre-upgrade history omits tool and input counters.

For migration 031, drain VM Runs and stop old workspace gateways first. The migration refuses active VM Runs. It assigns the documented defaults to pre-existing slots and retires the old scope read function. Start the matching gateway binary before resuming intake. Previously finished Runs keep their existing usage without retroactive gateway counters.

The route becomes available after the authorized Supervisor offers that exact slot and deployment hash. A launch allocates a physical generation in PostgreSQL. Renewals and later Runs advance it, including across Supervisor restarts. Lease expiry keeps the writer reserved. Native completion also requires the Broker's signed observation of physical absence.

Apply migration 033 and upgrade the Runner API before the Supervisor. Follow the drain procedure for migration 031 above when upgrading from an earlier release. The existing signed stop request remains valid. When a VM stops without a terminal result, the upgraded Supervisor reports a known native Session and Run together, or an unconfirmed start intent. PostgreSQL commits the matching start observation, signed host stop and final interruption state together. A replay has to agree with the first observation. An observed cancellation requires a stop command. Unexpected loss of the guest ends the Run as failed after proof. No new Attempt is scheduled automatically.

### Recover a stopped VM after losing its Runner

Prefer the original Supervisor's normal receipt delivery. If the Runner is revoked or unavailable, first check that no result or native start receipt still needs delivery. To recover an interruption, use the original Run UUID and the [offline Supervisor export](../runner/supervisor.md#export-a-pending-vm-stop). Transfer only its mode-0600 JSON file through the trusted administration channel. If the Supervisor ledger is unavailable, the file requires the original `assignment_id`, `binding` and Broker-signed `proof` from the trusted host. Never substitute a guest acknowledgement or elapsed time for host evidence.

On the trusted API host, configure `HARNIQO_VM_BROKER_KEYS_FILE` as for the Runner API. The command verifies the signature and exact assignment and resource before resolving the interruption. A missing or mismatched proof keeps the reservation.

```sh
node deploy/workbench/bootstrap.mjs "$PRIVATE_DIRECTORY" runner-vm-recover "$VM_STOP_JSON"
```

Check the returned Run and Attempt IDs against the affected task. Replaying the same file is safe. For a started Run, expect failure or cancellation according to the recorded stop request. The writer and concurrency slot are released. A pending invoice still holds funds. A late gateway response can clear the missing response alert but cannot settle a bill. Use [project reconciliation](README.md#project-spending-and-reconciliation) for actual charges.

## Live workbench events

For native clarification use `POST /runner/v1/assignments/{assignment_id}/question` over mTLS with the assignment binding and native Run ID. Submit the observed prompt, verify its ID and generation before applying a returned dispatch once, then send the received command ID only after native confirmation. A poll without a prompt or receipt clears a vanished question. Never spool the answer or infer delivery from the Run resuming.

Apply migrations through 055 and upgrade the Runner API before pairing the v3 Supervisor and Hermes connector. Drain existing work before switching peers. Output approval uses `POST /runner/v1/assignments/{assignment_id}/approval` with the current mTLS identity, lease binding and observed native Run. A prompt reports the current request, a receipt acknowledges one dispatched command, and an empty observation clears a stale wait. The supervisor persists only the need to reconcile. Upgrade peers together before enabling the updated output tool.

POST `/runner/v1/events:batch` over mTLS with a single active assignment per batch. Use the assignment ID as the stream ID. Sequence numbers start at one and advance only for visible progress. A native cursor, if supplied, also counts filtered frames. The allowlist covers `text.preview_delta` for this Attempt, `tool.started` with `parameters_observed=false`, `tool.completed` without file references and `subtask.updated` with an ID and status. A start observation never grants tool permission. Final replies and stop evidence use the existing completion operation and a separate Attempt stream.

An optional `native_logs` array carries exactly one redacted source record per visible event. The original Hermes Run must match the start receipt and sequence numbers must ascend within the committed cursor window. Each record is stored in a separate column with the same retention and row access rules. Only authorized event pages requested with `include_native=true` return them. Default pages and live streams omit them.

A committed receipt covers the exact contiguous batch. Reuse its ID and content on transport failure. A sequence gap, changed replay, wrong owner or stale binding rolls back the batch. The API commits event rows, counters, Run sequence and a digest receipt together. Existing workbench history and SSE readers consume these rows.

## Attempt model usage

Migration 027 records an optional model and attributable Hermes token counters in the terminal transaction. Only counters observed for the same native Run are eligible. The connector ignores unverified session totals and placeholder zeros. If the writer stops during cancellation, the Supervisor checks the frozen cancellation record for available counters. Missing dimensions and prices remain unknown. A conflicting report aborts the transaction. The authenticated workbench usage route returns the existing Attempt receipt on replay.

### Managed MCP dispatch

Migration 069 binds MCP installations into configuration digest v5. The guest receives public pins and uses its current Attempt credential on the existing TLS gateway. There is no additional public port. List reads the local pins after a tool-step grant. Describe and call use `POST /harniqo/v1/mcp` with `step_id`, `installation_id`, `tool` and `action`. Only call takes an `arguments` object. The normalized envelope is limited to 24 KiB.

The gateway resolves a current Run grant through `workspace_mcp_authority` and reserves a single step with `reserve_workspace_mcp`. A charged step records the installation, operation and tool on `workspace_tool_steps`. The record proves authorization only. It contains no input or response. The immutable deployment snapshot and installation manifest identify the dependency and credential versions. Active scope, credential projection, service identity, descriptor digest and revocation are checked before sending a tool call. Lost grants remain charged. A new step ID is a new action.

A denied request returns HTTP 403. A failed discovery or unavailable projection yields `mcp_unavailable`. If the operation may have been sent but a verified response cannot be returned, the broker returns `mcp_result_unconfirmed`. There is no automatic retry. The private installation and gateway profiles are described in the [operator guide](README.md#bind-mcp-tools-to-a-managed-hermes-vm).

## Execution component upgrade

This pre-release change requires a coordinated rollout. Drain new claims and let active attempts finish or reconcile before switching. Rebuild the Guest from the same revision as the connector, including the root package manifest and the selected adapter. Upgrade dedicated connectors too. Update the Runner and its API together before resuming claims. For direct Workers, configure `HARNIQO_WORKBENCH_FILE` with the API's current `platform` object and restart the Worker. Roll back to the matching set if admission fails.

The Runner requests `x-harniqo-component-handshake: 1` on the mTLS readiness probe. The response identifies the execution agent and bundled adapter by module digest, software release and supported contracts. This supplements the pinned configuration, runtime, adapter release and VM checks. A warm target with an incompatible handshake is withheld. A cold VM is checked after boot and before any prompt or file request. The Runner API independently checks both input routes. A lease alone can no longer retrieve input. Check for `version_incompatible` before reopening traffic. A stop still requires the original writer or host proof.
