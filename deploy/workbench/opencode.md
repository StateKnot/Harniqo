# OpenCode Server 1.19.5 connection profiles

M4-03 supports text commands, same-session follow-up, visible text and tool events, and native message totals. A separate opt-in profile accepts attachments and requests one-time approval for each new output. Branching and strong stop remain disabled. The [pinned runtime](../qualification/opencode/README.md) and host process fencing still need consolidated Linux and model acceptance.

## Connect an existing provider-operated Server

Use this path for a running, authenticated OpenCode 1.19.5 provider on Linux amd64. The provider owns the process, model configuration, network boundary, runtime limits and writer fencing. Reserve an isolated workspace at `/data/workspace` and a single writer per Session. The native abort API acts on the entire Session. Do not share the Session with another connector or interactive user. The provider-side connector needs no Docker socket.

### Provider requirements

Use the pinned image and the [existing read-only input mounts](../qualification/opencode/README.md) on the provider host. The provider must enable response validation **before** enrollment. With this repository checked out at a reviewed commit, add these three read-only binds to the provider's container definition. Use the same image and keep its existing resource, identity, TLS and workspace restrictions.

```sh
--mount "type=bind,src=$PWD/deploy/workbench/opencode-provider.py,dst=/opt/harniqo/opencode-provider.py,readonly" \
--mount "type=bind,src=$PWD/deploy/workbench/opencode-model-guard.mjs,dst=/opt/harniqo/opencode-model-guard.mjs,readonly" \
--mount "type=bind,src=$PWD/deploy/workbench/model-stream.mjs,dst=/opt/harniqo/model-stream.mjs,readonly" \
--entrypoint python3 "$image" /opt/harniqo/opencode-provider.py
```

The provider keeps its own `model.json` and credentials. Use a dedicated upstream that returns the exact configured model in every OpenAI-compatible SSE data chunk and ends with `[DONE]`. The hook buffers at most 2 MiB per response before releasing text or tool calls. This delays first output. Unexpected group labels, missing model IDs, incomplete streams and mixed model responses fail closed. An unavailable plugin leaves the upstream route disabled. Enrollment and authorization check the provider's active configuration. Keep this HTTP API private to the provider-side account.

The configuration marker is a compatibility check within a trusted operator boundary. Record the image, the three mounted file hashes and independent upstream evidence for release review. A configured group ID can only confirm the group label. Matching model labels cannot prove model weights, billing or upstream cancellation. The managed profile installs the same guard during preparation.

### Enroll the connector

Use a fresh 0700 private directory on the provider host. Use the same non-root service account, 0600 seed input, certificates, Worker identity and model key as in the table below. Omit `outputApproval` and `opencodeSessionId` from the input profile. Supply the existing OpenCode password in `native-api-token` (32–256 letters, digits, underscores or hyphens). Keep the model key local for output filtering. Omit `model.json`. Write only the following three fields to `deployment.json`, adjusting the ports and configured model for this provider.

```json
{"nativePort":10016,"connectorPort":10078,"model":"qwen3.8-flash"}
```

Use distinct ports in 10000–10100 excluding 10023. Keep the native HTTP listener on loopback. Run the enrollment command once.

```sh
node deploy/workbench/opencode-provision.mjs connect "$private"
```

This checks the Server version and authentication, creates a new read-only Session for the member, then saves the seed, connector configuration and Worker target. Existing conversations stay separate. If interrupted, reconcile the private state and provider Session before continuing. A second invocation refuses an initialized directory.

Apply `seed.json` while admission is closed. Follow [external registration](runtime-catalog.md#connect-a-provider-operated-service) with the matching external release and logical turn stop guarantee. Start the connector under a service manager and publish its mTLS target to the Worker.

```sh
HARNIQO_CONNECTOR_FILE="$private/connector.json" node apps/runner/hermes-connector/main.ts
# In a separate operator shell after the connector is listening
node deploy/workbench/opencode-provision.mjs publish "$private" "$registry"
```

Confirm the pinned release and readiness before reopening admission. Draining blocks new submissions. Cancellation requires an idle Session and a matching native cancellation record. If completion wins the race, inspect the resulting reply. The connector never stops the provider process. Keep file writes, attachments and strong stop disabled. A native model label alone cannot establish the actual upstream model.

## Prepare a managed dedicated Server

Preparation adds the three [provider files](#provider-requirements) from this checkout as read-only mounts and checks the running guard before creating a Session. Keep the release checkout at its original absolute path. Both startup and execution depend on it. Use the same exact-model streaming requirements for tool and text responses.

Drain pre-guard deployments on their original revision before updating the connector. The new managed profile refuses to run a legacy container with the previous entrypoint or missing guard mounts. Preserve the original pinned checkout, container and state for recovery. Provision a new deployment, verify its release and model route, and reopen admission only after validation. Do not rebind an existing Session to a new container.

### Choose the file policy

Keep `profile.outputApproval` absent for text-only operation. To use files, add `"outputApproval": true` to the new seed profile. Use a Worker with its approved object store configuration (`HARNIQO_ASSETS_FILE`) and grant the project Approver permission to a designated member. The release needs verified tool approval and file capabilities. A change of policy requires a fresh deployment with a separate Session. Each policy has its own mTLS route.

* The connector seals the inputs and supplies the native `read` tool with a manifest path for this Attempt. Uploaded names are data.
* OpenCode requests an edit permission for a native `write`. The adapter correlates it to the Session, user turn, assistant message, call, exact output directory and content digest. It accepts requests for new files directly under `harniqo-run-<attempt>/outputs/` up to 2 MiB each. It rejects other changes, links, replacements and wildcard paths. Approvers can allow once or reject. No standing grant is issued.
* A missing approval receipt prevents publication. After writer exit the connector verifies frozen file hashes against confirmed approvals before handing the bytes to the artifact publisher.
* Visible message deltas and tool start and completion events are derived from the bound message history. The private SQLite ledger supplies replay cursors. Rewrites mark a gap. Tool arguments, internal reasoning and raw permission metadata stay out of these events.

## Verify a continuation

Before a follow-up, Harniqo checks every accepted turn against the native session. Completed turns, confirmed write denials, and verified native cancellations or failures store a digest of assistant messages and file operations in the same SQLite update as the outcome. For native errors this includes the error class. The connector does not copy error details into the digest record. Keep the connector ledger and the native session database together across upgrades. Existing ledgers gain a nullable digest column on first open. For older completed turns the connector checks the recorded reply, model and file grants against the native transcript. After an accepted failure or cancellation without a verifiable digest, including a rejected model or file boundary, start a new conversation. You can still read the old result. An explicit refusal before native acceptance does not add a turn.

If the transcript is incomplete or has changed, restore the matching session and ledger or explicitly start a new conversation. The previous result stays available in history. Reconnection on its own does not establish that the previous context is available.

### Prepare a single target

Use Linux amd64, the repository Node toolchain, installed control-plane dependencies and a trusted non-root service account. Drain assignments before upgrading. Apply all [bootstrap migrations](README.md) supplied with the selected release to the service database. Keep the API, connector, worker and desktop on compatible revisions. HTTP and HTTPS discovery are unchanged. The native HTTP port is loopback-only. The worker communicates with the connector over mTLS.

Set `private` to a fresh physical directory with mode 0700 outside the checkout. Place these single-link 0600 files there, owned by the service account.

| Input | Required contents |
| --- | --- |
| `seed-input.json` | Complete bootstrap seed for a new personal deployment. Use `profile.harness = "opencode"`, a fresh platform Session UUID, deployment, runtime, target, revisions and workspace. Omit `opencodeSessionId`. Preparation obtains it from Server. |
| `model.json` | Approved HTTPS provider prefix in `base_url` and bare model ID in `model`. The image enforces the [provider constraints](../qualification/opencode/entrypoint.py). |
| `model-api-key` | Private provider credential. |
| `ca.pem`, `connector.pem`, `connector.key`, `worker.pem`, `worker.key` | Distinct certificates signed by this CA and matching keys. Include IP SAN 127.0.0.1 on the connector. Keep the CA signing key elsewhere. |
| `deployment.json` | Required fields are `imageId`, `networkId`, `nativePort`, `connectorPort`. Optionally set `gatewayCaSha256` as described below. Use `sha256:ef392b1148602b61ad4ea1e9dcca9b05337adc3c7ef9fc97434d632c69b8373c` from the local image store, a dedicated 64-hex Docker bridge ID with egress restricted to the provider, and distinct free ports in 10000–10100 excluding 10023. |

For a private HTTPS provider, put one public CA certificate in `gateway-ca.pem` (OpenSSL PEM format, 0600) beside `deployment.json`. Set `gatewayCaSha256` in the deployment file to the lowercase SHA-256 of those exact file bytes. Keep the signing key off the runtime. This profile replaces the container's system CA bundle with a read-only bind mount for OpenCode 1.19.5. Keep the bridge egress restriction to the approved provider. Preparation checks the pin, then the connector checks the mount and combined model and CA digest. Reprovision to rotate the CA. Omit the field to retain the original image trust and model digest.

Run from the repository root.

```sh
node deploy/workbench/opencode-provision.mjs prepare "$private"
```

Preparation checks the pinned image and network and creates a dedicated container. It starts Server, tests enforced authentication, creates one Session and reads back its scope, directory, model and permissions without submitting a prompt. It verifies the stopped container before writing `seed.json`, `connector.json` and `worker-target.json`. Preserve the entire directory and container. After interruption keep traffic drained and reconcile the exact container ID and native Session. Repeating preparation in an initialized directory is refused.

## Register the bound Session

Apply the generated `seed.json` with the existing bootstrap procedure. Link the personal target to the matching [evidence-backed runtime release](runtime-catalog.md) using the same version and digest. Keep unproven capabilities disabled. Start the connector under the service manager.

```sh
HARNIQO_CONNECTOR_FILE="$private/connector.json" node apps/runner/hermes-connector/main.ts
```

With `registry` set to the Worker's private managed targets directory, publish the target.

```sh
node deploy/workbench/opencode-provision.mjs publish "$private" "$registry"
```

The worker checks target identity and readiness. Each command uses the original Session. The adapter commits a message ID before sending the prompt. A lost acknowledgement can be reconciled against the matching native input. Missing evidence must never trigger automatic resubmission or Session replacement.

Before resuming, the adapter follows the original Session's message cursors back to the first recorded turn. It compares user messages in order and checks each stored reply digest, including approved writes. Older completed turns without a digest retain the text, model, parent and file checks. A missing earlier turn blocks the next prompt even when the latest answer is present. Check the native history and the original ledger together before retrying. Polling an active turn reads back only as far as its own user message.

Stop requests use native abort where possible and require host-side writer exit. Before shutdown, the connector uses the remaining abort deadline to check for an idle, bound native cancellation record. An acknowledgement or forced exit alone cannot establish that the transcript is safe to resume. Missing native token totals stay unknown.

## Failure handling and consolidated checks

Read the failure on the task and reopen it from history. For Server authorization failures check the dedicated connector and Server credential pair. For provider authorization failures check the deployment's model credential. For model mismatch drain the target and reconcile the pinned provider, model and native Session before submitting again. For file scope failures verify the workspace, requested operation and approved output. Never include native error bodies or file paths in the failure category.

For consolidated acceptance use the [native qualification commands](../qualification/opencode/README.md) with the approved model, then run the installed desktop against matching disposable targets. Retain a private evidence set for each release, configuration and target.

1. Send two distinct prompts, check the second uses the same native Session and verify actual model and response against the native transcript. Cancel a running command and check writer exit before reuse.
2. Attach a test file, approve a new output once and verify its bytes from the desktop. Deny a separate write and verify it publishes nothing.
3. On separate disposable targets exercise Server rejection, provider rejection, an actual model change and a path outside the workspace. Compare each final status event to the reopened task using the [contract categories](../../packages/contracts/README.md). Check rejected content is absent from downloads and replies.
4. Change the Session model, permissions or directory after submission while leaving the assistant metadata unchanged. Confirm the task shows a model or file policy failure. Check that an out-of-workspace read reported as successful and a completed write with changed tool input cannot supply a reply or a downloadable file. Verify the same result after reopening the task. These transcript checks supplement the native permission rules and host isolation. They cannot undo a tool operation already executed by Server.
5. Drop a prompt acknowledgement. Confirm the original message is recovered at most once and an unverifiable outcome stays under reconciliation. A confirmed HTTP refusal can only release the target after the host retires the assignment. Repair the credential and submit a fresh command.
