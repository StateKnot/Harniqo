# Dedicated OpenClaw Gateway for M4-02

This development profile serves one pre-bound Session per identity and workspace on a trusted Linux amd64 host. Production admission still needs real Gateway, model, isolation and recovery evidence. A shared administrator Gateway, an unattended approval responder and deployment through the Hermes image publisher are unsupported.

## Model response validation

Provision from a pinned checkout. The execution container uses two additional read-only files, `openclaw-model-guard.mjs` and `model-stream.mjs`. Drain old deployments before switching versions and preserve their original state for recovery. The connector rejects an old mount layout. Use a fresh dedicated target and validate its route before reopening admission.

Both Gateway fetch paths check the configured chat endpoint and the exact model label in each SSE data event. The guard holds up to 2 MiB per response until the final `[DONE]`, so first output is delayed. Keep upstream calls on the reviewed OpenAI-compatible streaming route. A group label only identifies a route. The guard records a rejected turn with an empty marker in the deployment's private evidence directory. The connector matches that marker to the native turn even when the Gateway strips the error text. Keep this directory with the private ledger.

## Provision the target

1. Drain new work, apply [bootstrap](README.md) through migration 055 and upgrade the API, worker, connector and client together. For a fresh personal target set `profile.harness` to `openclaw` and set an identifiable display name in the complete private seed. Keep the actual organization, project, principal and budget. Allocate fresh target, workspace, Session, deployment and revision identities. Use the installed release ID. An existing Hermes Session cannot switch Harness.
2. Use the verified OpenClaw 2026.10.8 linux/amd64 image. Match its release manifest digest `sha256:eba17fa04b4ac5616496c2ce374a95afb6db6ff52d8bf73bf87dc8c7b8656cad` and Docker image config ID `sha256:27b4542156d3701cbfd013c538ec2548545973c13cc714144350ae80125d425c`. Keep image archives under `images/`. Reserve a free loopback port between 10000 and 10100 excluding 10023 and use a different port for mTLS.
3. Use the same non-root service account for preparation and the connector. Use a fresh absolute, physical 0700 directory outside the checkout. Put the following single-link, owner-only 0600 files there. Keep the CA signing key elsewhere.

| File | Purpose |
| --- | --- |
| `seed.json` | Complete pre-bound seed used by bootstrap, including the submitting principal |
| `model.json`, `model-api-key` | Approved HTTPS provider prefix in `base_url`, a bare `model` ID, and its credential in the separate key file |
| `ca.pem`, `connector.pem`, `connector.key`, `worker.pem`, `worker.key` | Distinct server and client certificates issued directly by this CA and matching keys. Include IP SAN 127.0.0.1 on the server. |
| `deployment.json` | Exactly `imageId`, `networkId`, `nativePort` and `connectorPort`. Use the full release ID reported by the local Docker image store (either pinned ID above), the full 64-hex ID of a dedicated bridge restricted by host egress controls to the approved provider, and two different loopback ports. |

For an HTTPS model gateway with a private CA, add `gateway_ca_pem` to `model.json` before preparing the deployment. Supply one PEM-encoded public CA certificate with standard line wrapping. Keep the signing key outside the deployment. The complete model file (up to 16 KiB) is covered by the deployment digest. Changing the CA requires a fresh deployment. The Gateway child process loads this additional CA from its private container tmpfs. It applies to the process, so keep the bridge egress restriction to the approved provider. The host trust store and Worker mTLS configuration stay unchanged.

## Prepare and register

Run from the repository root on the Linux amd64 host using the repository Node toolchain and installed control-plane dependencies. Set `private` to the dedicated directory above and `registry` to the Worker's existing private `managedTargetsDirectory`. The worker and connector share this host. A separate installation needs distinct credentials and an independent directory.

```sh
node deploy/workbench/openclaw-provision.mjs prepare "$private"
```

Preparation validates the seed, pinned local image and network, initializes the ledgers and generates a dedicated token and Ed25519 device. A temporary container with networking disabled connects to the Gateway over its own loopback interface. Its standard streams carry only native enrollment frames and, when enabled, the approval tool catalog. Device signing stays in the host connector. No model job is submitted. A scope mismatch, pairing rejection or untrusted plugin prevents creation of the execution container. No device table edits, shared administrator identity or automatic tool approvals are involved.

The command creates a stopped container and verifies the exact container, device, model digest, workspace, private mounts, network and ports before writing `connector.json` and `worker-target.json`. The connector checks these bindings again on admission. Preserve the complete directory and run from the same pinned source location. Do not overwrite an existing installation. On interruption inspect the exact container name `harniqo-openclaw-<runtimeInstanceId>`, the private `container-id` if present and the original ledgers. Keep traffic drained. Do not provision a second writer for the same workspace. An older manual container without device and network labels must be drained and migrated before upgrading. It cannot satisfy this admission check.

Start the connector under the service manager using this command.

```sh
HARNIQO_CONNECTOR_FILE="$private/connector.json" node apps/runner/hermes-connector/main.ts
```

After the service starts, register it from a second shell.

```sh
node deploy/workbench/openclaw-provision.mjs publish "$private" "$registry"
```

Publication checks the original seed, approval profile and mTLS readiness with the specific worker certificate. The registry refuses a different entry under the same identity or a retired target. Publishing the same target again is safe. A stopped container passing inspection proves host readiness only. Actual Gateway authentication and tool scope checks run again on task admission.

## Continuing a session

Upgrade the control-plane worker and the OpenClaw connector together. A cold `sessions.create` can use the remaining time in the 25-second assignment window. Ordinary Gateway calls keep the 8-second limit. A shorter configured connector timeout or cancellation still takes precedence. If a start is unconfirmed, check its original Run and native receipt before resubmitting.

The connector checks every locally recorded turn against Gateway history during resume, attachment and before a new send. Older pages use the offset supplied by the same physical session. Input receipts from the latest turn cannot identify earlier turns. Polling a running task reads only through its own user message. It requires the original physical session, matching input and turn evidence, and for a completed turn the recorded reply, valid final state and matching provider and model across every assistant step, including intermediate tool calls. An empty or rolled-back transcript can retain both session identifiers. The connector refuses that continuation. A compacted or truncated transcript without sufficient evidence also requires an explicit new session. Keep the existing history for inspection. A new connection alone cannot establish continuity.

## Offline native regression

On a Linux amd64 host with the pinned image already present, run `bash scripts/qualification/openclaw_native.sh` as a non-root user from the repository. It starts the Gateway and production adapter in a disposable network-disabled container. Only loopback ports 10071 and 10072 are used inside the container. The scripted HTTPS provider verifies the exact tool list, including the explicit output tool. The run covers repeated instructions across a Gateway and adapter restart with the same ledger and workspace, restoration one message per page, refusal of a missing earlier reply, a lost start response, approval denial and one-time approval, output bytes and cancellation. It uses synthetic data. Keep its logs private. This does not qualify the installed client, the production provider, device provisioning on a bridge, or isolation between real deployments.

## Acceptance

- [Register genuine evidence and link the pre-bound Session](runtime-catalog.md) with mode `managed_native` and profile `dedicated`. Leave traffic drained until authorized. The standard profile rejects mandatory tool approval. Both profiles reject mandatory clarification and strong stop. Enable file intake only with the worker's asset service configured.
- In the client, select the OpenClaw deployment, send a prompt and follow up in the same Session. The native key is `agent:main:harniqo-<session UUID>`. For attachments the connector supplies a per-attempt manifest, inputs and a flat outputs directory under the workspace. Standard read/write tools are workspace-only. The approval profile replaces write with the protected output tool described below. The connector freezes output bytes before publication.
- Retain the Gateway home and all ledgers between turns. For a lost start receipt the connector checks the same physical session's input receipts using the original Run ID. For a missing final event it requests a nonblocking [agent.wait](https://github.com/openclaw/openclaw/blob/dc2523e5a5c7a309517fd7fa834add938231d526/src/gateway/agent-turn/agent-wait.ts) when advertised and cross-checks the consumed input, [user turn key](https://github.com/openclaw/openclaw/blob/dc2523e5a5c7a309517fd7fa834add938231d526/src/sessions/user-turn-transcript.metadata.ts), session, model and last transcript turn. If the job cache is gone, recovery requires an explicitly Run-tagged stopped assistant reply tied to that input. Gaps remain visible as truncated streams. Unverifiable outcomes stay in reconciliation without resubmitting the prompt. An idle socket or successful reconnection cannot prove task completion. An unconfirmed writer retains workspace exclusion. Usage requires complete per-turn native token receipts.

If `inputReceipts` is empty for a completed immediate turn, the adapter requires an idle session, matching user event key, exact submitted text, and a stopped assistant reply with the same Run ID, provider and model. An explicit conflicting receipt prevents this fallback. The ledger stores separate hashes for the original prompt and the text sent to OpenClaw. Existing turns retain their original hash. The Gateway receives a literal task header so command-like user messages such as `/stop` reach the model. Use the client's cancellation action to stop a task.

For the follow-up check, repeat the same prompt twice and retain distinct native Run IDs and per-turn usage. Delay the second history update until after its final event. Verify that the first reply and its usage never appear on the second Run. A final event identifies the Run but does not establish which transcript is visible. The latest turn must match the prompt and carry a matching Run tag, user turn key or consumed input event ID. An explicitly contradictory receipt cannot be ignored. While evidence is missing, keep the original assignment and restore the Gateway history before reconciling. Do not resubmit the command or replace the device ledger. Cross-check the private trace against both Run IDs before recording the result.

## Opt in to output approvals

Use this profile for a dedicated Session that requires a person to authorize downloadable UTF-8 text files. Its only approval capability is `harniqo_write_output`. Arbitrary commands, permanent approvals, generic writes and edits remain disabled.

1. Set `"outputApproval": true` on the fresh seed profile before preparation. Omit it on standard targets. Preparation propagates it to the worker and connector, mounts the protected plugin read-only and selects `--approve-outputs`.
2. The protected mTLS command path is `/connector/v1/openclaw/approved`. A worker or connector using the standard path cannot renew or operate this assignment.
3. Configure the worker asset service and assign an authorized reviewer to the project. Verify the dedicated device has exactly operator.read, operator.write and operator.approvals. The protected profile advertises `plugin-approvals` to receive plugin decisions and disables deferred tool search. The adapter checks the native plugin approval methods and the tool owner in `tools.catalog` before using the Gateway. Import evidence for this protected release including `tool_approval`. Activation requires genuine evidence for the pinned plugin and its native integration.
4. In **工具审批** check the target, filename, byte count, MIME type and SHA-256. A decision applies to one pending request only. The plugin requires the corresponding native resolution before writing and consumes the grant once. The connector checks the frozen bytes against the acknowledged approval before publication. The model receives a blocked tool result on denial. A lost acknowledgement never permits resending an allow or downloading unconfirmed bytes.
5. For consolidated acceptance run the installed client against the pinned native Gateway. Cover a real read and protected output, denial, one-time approval, lost receipt, expiry, revocation, changed content and wrong project. Cross-check the inbox delivery state, durable event order, downloaded bytes and the native transcript. Live progress includes tool identity, outcome and elapsed time when the Gateway supplies suitable events. Arguments and raw results stay out of the tool timeline.

The implementation targets the pinned [plugin approval protocol](https://github.com/openclaw/openclaw/blob/dc2523e5a5c7a309517fd7fa834add938231d526/packages/gateway-protocol/src/schema/plugin-approvals.ts), [before-tool hook](https://github.com/openclaw/openclaw/blob/dc2523e5a5c7a309517fd7fa834add938231d526/src/plugins/hook-before-tool-call-result.ts) and [agent event routing](https://github.com/openclaw/openclaw/blob/dc2523e5a5c7a309517fd7fa834add938231d526/src/gateway/server-chat.ts). Controlled protocol tests do not establish live support.
