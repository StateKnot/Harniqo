# Dedicated OpenClaw Gateway for M4-02

This development profile serves one pre-bound Session per identity and workspace on a trusted Linux amd64 host. Production admission still needs real Gateway, model, isolation and recovery evidence. A shared administrator Gateway, an unattended approval responder and deployment through the Hermes image publisher are unsupported.

## Provision the target

1. Drain new work, apply [bootstrap](README.md) through migration 055 and upgrade the API, worker, connector and client together. For a fresh personal target set `profile.harness` to `openclaw` and set an identifiable display name in the complete private seed. Keep the actual organization, project, principal and budget. Allocate fresh target, workspace, Session, deployment and revision identities. Use the installed release ID. An existing Hermes Session cannot switch Harness.
2. Use the verified OpenClaw 2026.10.8 linux/amd64 image. Match its release manifest digest `sha256:eba17fa04b4ac5616496c2ce374a95afb6db6ff52d8bf73bf87dc8c7b8656cad` and Docker image config ID `sha256:27b4542156d3701cbfd013c538ec2548545973c13cc714144350ae80125d425c`. Keep image archives under `images/`. Reserve a free loopback port between 10000 and 10100 excluding 10023 and use a different port for mTLS.
3. Under a new private absolute physical directory prepare `home`, `workspace`, `evidence` and `connector-state` with mode 0700. Use the non-root service user's UID and GID. Supply single-link 0600 files `model.json` (HTTPS provider prefix in `base_url` and one bare ID in `model`), `model-api-key` and a unique random base64url `native-api-token` of 32–128 characters. Keep this directory outside the checkout and restrict egress to the approved provider. Never share the Gateway token, device database, state or mounts between principals.

## Create the stopped container

From the repository root set `private` to the dedicated directory, `port` to the reserved port and `model` to the approved model ID. Set the four identity variables to match the seed. Use a host where only this connector can access that loopback endpoint. This command creates the container without starting it.

```sh
docker --host unix:///var/run/docker.sock create --pull never --restart no \
  --label "org.harniqo.organization-id=$organizationId" --label "org.harniqo.project-id=$projectId" \
  --label "org.harniqo.workspace-id=$workspaceId" --label "org.harniqo.runtime-instance-id=$runtimeInstanceId" \
  --label org.harniqo.file-protocol=1 --user "$(id -u):$(id -g)" --init --read-only \
  --cap-drop ALL --security-opt no-new-privileges --ipc private --pids-limit 128 \
  --memory 4g --memory-swap 4g --cpus 2 --tmpfs /tmp:rw,noexec,nosuid,nodev,size=256m,mode=1777 \
  --publish "127.0.0.1:$port:18789" --entrypoint node \
  --mount "type=bind,src=$private/home,dst=/data/openclaw" \
  --mount "type=bind,src=$private/workspace,dst=/data/workspace" \
  --mount "type=bind,src=$private/evidence,dst=/data/evidence" \
  --mount "type=bind,src=$private/model.json,dst=/run/config/model.json,readonly" \
  --mount "type=bind,src=$private/model-api-key,dst=/run/secrets/model-api-key,readonly" \
  --mount "type=bind,src=$private/native-api-token,dst=/run/secrets/api-token,readonly" \
  --mount "type=bind,src=$PWD/deploy/qualification/openclaw/entrypoint.mjs,dst=/opt/harniqo/deploy/qualification/openclaw/entrypoint.mjs,readonly" \
  --mount "type=bind,src=$PWD/deploy/workbench/openclaw-entrypoint.mjs,dst=/opt/harniqo/deploy/workbench/openclaw-entrypoint.mjs,readonly" \
  sha256:27b4542156d3701cbfd013c538ec2548545973c13cc714144350ae80125d425c \
  /opt/harniqo/deploy/workbench/openclaw-entrypoint.mjs "$model"
```

## Bind the connector and worker

- Initialize both [persistent connector ledgers](../../apps/runner/hermes-connector/README.md) once. Use the returned full container ID, image config ID, `workspaceDirectory`, `stateDirectory`, `nativeOrigin` of `http://127.0.0.1:<port>`, `nativeTokenFile` pointing at `native-api-token`, `runDeadlineMs` of 120000, and `openclawModel` equal to the approved ID. Omit `configurationProfile` and `workspaceModelKeyFile`. Keep the connector TLS fields and controller fingerprint. The deadline includes cold startup.
- Use the same [binding fields](../../apps/control-plane/workbench-worker/managed-targets.ts) on both sides, with `instanceGeneration` equal to 1 for the new seed. Set `harness` to `openclaw` on the worker target alongside its connector HTTPS origin and mTLS paths. Only the connector communicates with the native Gateway. The standard profile requests exactly operator.read and operator.write. A failed pairing or privilege mismatch requires investigation. Never reuse an administrator device.
- [Register genuine evidence and link the pre-bound Session](runtime-catalog.md) with mode `managed_native` and profile `dedicated`. Leave traffic drained until authorized. The standard profile rejects mandatory tool approval. Both profiles reject mandatory clarification and strong stop. Enable file intake only with the worker's asset service configured.
- In the client, select the OpenClaw deployment, send a prompt and follow up in the same Session. The native key is `agent:main:harniqo-<session UUID>`. For attachments the connector supplies a per-attempt manifest, inputs and a flat outputs directory under the workspace. Standard read/write tools are workspace-only. The approval profile replaces write with the protected output tool described below. The connector freezes output bytes before publication.
- Retain the Gateway home and all ledgers between turns. For a lost start receipt the connector checks the same physical session's input receipts using the original Run ID. For a missing final event it requests a nonblocking [agent.wait](https://github.com/openclaw/openclaw/blob/dc2523e5a5c7a309517fd7fa834add938231d526/src/gateway/agent-turn/agent-wait.ts) when advertised and cross-checks the consumed input, [user turn key](https://github.com/openclaw/openclaw/blob/dc2523e5a5c7a309517fd7fa834add938231d526/src/sessions/user-turn-transcript.metadata.ts), session, model and last transcript turn. If the job cache is gone, recovery requires an explicitly Run-tagged stopped assistant reply tied to that input. Gaps remain visible as truncated streams. Unverifiable outcomes stay in reconciliation without resubmitting the prompt. An idle socket or successful reconnection cannot prove task completion. An unconfirmed writer retains workspace exclusion. Usage requires complete per-turn native token receipts.

## Opt in to output approvals

Use this profile for a dedicated Session that requires a person to authorize downloadable UTF-8 text files. Its only approval capability is `harniqo_write_output`. Arbitrary commands, permanent approvals, generic writes and edits remain disabled.

1. Allocate a fresh target and connector state. Add `"outputApproval": true` to the seed profile, worker target and persistent connector configuration. Omit the field on standard targets. The protected mTLS command path is `/connector/v1/openclaw/approved`. A worker or connector using the standard path cannot renew or operate this assignment.
2. In the container creation command add the following mount before the image ID. Append `--approve-outputs` immediately after `"$model"`. Retain both entrypoint mounts. Keep all three sources on the trusted host outside the workspace, read-only inside the container.

```sh
--mount "type=bind,src=$PWD/deploy/workbench/openclaw-output,dst=/opt/harniqo/harniqo-output,readonly"
```

3. Configure the worker asset service and assign an authorized reviewer to the project. Verify the dedicated device has exactly operator.read, operator.write and operator.approvals. The adapter checks the native plugin approval methods and the tool owner in `tools.catalog` before using the Gateway. Import evidence for this protected release including `tool_approval`. Activation requires genuine evidence for the pinned plugin and its native integration.
4. In **工具审批** check the target, filename, byte count, MIME type and SHA-256. A decision applies to one pending request only. The plugin requires the corresponding native resolution before writing and consumes the grant once. The connector checks the frozen bytes against the acknowledged approval before publication. The model receives a blocked tool result on denial. A lost acknowledgement never permits resending an allow or downloading unconfirmed bytes.
5. For consolidated acceptance run the installed client against the pinned native Gateway. Cover a real read and protected output, denial, one-time approval, lost receipt, expiry, revocation, changed content and wrong project. Cross-check the inbox delivery state, durable event order, downloaded bytes and the native transcript. Live progress includes tool identity, outcome and elapsed time when the Gateway supplies suitable events. Arguments and raw results stay out of the tool timeline.

The implementation targets the pinned [plugin approval protocol](https://github.com/openclaw/openclaw/blob/dc2523e5a5c7a309517fd7fa834add938231d526/packages/gateway-protocol/src/schema/plugin-approvals.ts), [before-tool hook](https://github.com/openclaw/openclaw/blob/dc2523e5a5c7a309517fd7fa834add938231d526/src/plugins/hook-before-tool-call-result.ts) and [agent event routing](https://github.com/openclaw/openclaw/blob/dc2523e5a5c7a309517fd7fa834add938231d526/src/gateway/server-chat.ts). Controlled protocol tests do not establish live support.
