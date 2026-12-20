# Dedicated OpenClaw Gateway for M4-02

This development profile serves one pre-bound Session per identity and workspace on a trusted Linux amd64 host. Production admission still needs real Gateway, model, isolation and recovery evidence. A shared administrator Gateway, an unattended approval responder and deployment through the Hermes image publisher are unsupported.

## Provision the target

1. Drain new work, apply [bootstrap](README.md) through migration 053 and upgrade the API, worker, connector and client together. For a fresh personal target set `profile.harness` to `openclaw` and set an identifiable display name in the complete private seed. Keep the actual organization, project, principal and budget. Allocate fresh target, workspace, Session, deployment and revision identities. Use the installed release ID. An existing Hermes Session cannot switch Harness.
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
- Use the same [binding fields](../../apps/control-plane/workbench-worker/managed-targets.ts) on both sides, with `instanceGeneration` equal to 1 for the new seed. Set `harness` to `openclaw` on the worker target alongside its connector HTTPS origin and mTLS paths. Only the connector communicates with the native Gateway. It requests exactly operator.read and operator.write. A failed pairing or privilege mismatch requires investigation. Never reuse an administrator device.
- [Register genuine evidence and link the pre-bound Session](runtime-catalog.md) with mode `managed_native` and profile `dedicated`. Leave traffic drained until authorized. The profile rejects mandatory tool approval, clarification and strong stop. Enable file intake only with the worker's asset service configured.
- In the client, select the OpenClaw deployment, send a prompt and follow up in the same Session. The native key is `agent:main:harniqo-<session UUID>`. For attachments the connector supplies a per-attempt manifest, inputs and a flat outputs directory under the workspace. The native read/write tools are workspace-only. The connector freezes output bytes before publication.
- Retain the Gateway home and all ledgers between turns. Lost start receipts and missing final events can require reconciliation. An idle socket or successful reconnection cannot prove task completion. An unconfirmed writer retains workspace exclusion. Usage requires complete per-turn native token receipts.
