# AC-15 and AC-16 integration checks

Run the same checks on each candidate, preview and Octop full service using the installed desktop and an isolated test project. Include both external and managed deployments. Pin versions, image, configuration, actual model, permissions, source commit, server epoch and test accounts with the private record. Use approved test endpoints and bounded budgets. Keep original event streams, artifacts, terminal receipts, fault and recovery evidence under access control.

## Shared cases

| Case name | Procedure and pass condition |
| --- | --- |
| new_session | Create a fresh session. Submit a unique instruction and retry its command key after losing the response. Observe one accepted Run and one native invocation with the expected output. |
| event_history | Exit during execution, sign back in, reopen the same task and page through events. Check the persisted output and history with the read-only tool below. |
| reliable_stop | Stop an active writer. Verify the bound terminal stop receipt and no later writes before starting a new task. Record the exact guarantee. Request acknowledgement alone fails this case. |
| artifacts | Generate a known file, download and compare its digest. Confirm another principal cannot read it. |
| identity_attribution | Match the signed-in member, project, workspace, release, native session and Attempt against the provider record and persisted Run. |
| model_configuration | Verify the requested and served model agree using provider observations. Record the exact endpoint and configuration privately. |
| authorization_denied, foreign_session_denied | Repeat with a revoked account and a different project member. Neither can submit or fetch protected data. Confirm no extra native invocation. |
| wrong_model_rejected | Use a controlled mismatched response. Require a visible failure and no silently substituted reply. |
| disconnect_no_duplicate, restart_reconciled | Interrupt transport after dispatch. Restart the adapter with its original state. Confirm there is no resend and the outcome matches the original native receipt, or remains explicitly uncertain pending reconciliation. A reconnect alone cannot prove native resume. |
| fault_isolated | While another deployment completes a known instruction, interrupt only the subject adapter. Preserve both Run IDs and verify the healthy result independently. Restore the failed adapter and check the first outcome again. |
| approval_required_blocked | On profiles without tool approval, require it on a new Run. Require 422 before enqueue and no native action. Repeat with the project-level requirement and an empty client request. |
| approval_denied, approval_expired, approval_revoked, approval_replay_denied | Where approval exists, deny, expire, revoke and replay a prior grant in separate attempts. No protected effect may occur. For tool_approval also demonstrate one authorized effect for the exact approved arguments. |
| external_management_denied | Attempt preparation and configuration publication against an external connection. Require refusal and verify the provider process was unchanged after draining Harniqo. |

For each supported optional capability include an independent case of that name. Verify original session continuity for native_resume, exact checkpoint and writer identity for checkpoint_resume, answer attribution for clarification, digest and permission checks for files, isolated child state for branching, provider counters and precision for usage, cross-session retention and cross-member isolation for workspace_memory, and exact tool grants and revocation for mcp_tools. Verify unsupported and unknown capabilities are blocked when required. Record Octop full service, underlying Harness and delegated combinations separately under [the Octop procedure](../../deploy/workbench/octop.md). Keep the delegation's extra calls, transformations and outer and inner usage separate. Document blocked candidates and previews even when no Run can start.

## Installed acknowledgement and timeline check

Use two fresh private profiles of the same packaged build on a dedicated test deployment.
Use the same submitting member and `HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID` in both.
Use a unique marker consisting of `ACK`, the target code (`HE`, `CL`, or `CO`) and ten random lowercase hexadecimal digits.
Keep the response pending long enough for the second sign-in.

1. Set `HARNIQO_SMOKE_ACK_DRILL=submit`, `HARNIQO_SMOKE_HARNESS_EXIT_AFTER_ACCEPT=1` and
   `HARNIQO_SMOKE_HARNESS_PROMPT=Return only the code <marker>`. The smoke transport consumes a real 202
   before the workbench sees it. The UI retries the original command. Its receipt lookup must match
   the original session, key, Run and command. A second POST fails the check. Preserve the receipt at running.
2. Relaunch immediately with `HARNIQO_SMOKE_ACK_DRILL=read`, `HARNIQO_SMOKE_HARNESS_RESTORE_RUN_ID=<run>`
   and `HARNIQO_SMOKE_HARNESS_EXPECT_REPLY=<marker>` instead of the submit options.
   Require running after login, the exact final reply, zero submissions and at least two timeline pages back to event 1.
3. Match the UI event count with the terminal read below and independently verify one command, Attempt,
   native invocation and provider request per marker. A controlled provider tests recovery only.

## Installed stop and delayed output

Use the installed cancellation drill on an isolated, pinned deployment with a delayed test responder.
Set `HARNIQO_SMOKE_STOP_WITNESS=1` and use a fresh eight-digit lowercase hex tag for each target.
Use `HARNIQO_SMOKE_HERMES_DRILL=cancel-<tag>` for Hermes or `HARNIQO_SMOKE_STOP_DRILL=<harness>-<tag>`
for OpenClaw and OpenCode. The private driver has 60 seconds per checkpoint. It must read the Run ID
from the installed process and echo the text following `HARNIQO_STOP_WITNESS=` only after these checks.

* For `active <run>`, independently match an in-flight native request, deployment, tag, Run and active Attempt.
  The client rechecks the running state and exact prompt before clicking Stop.
* For `released <run>`, verify the terminal stop proof against the same writer and assignment, release
  and cancelled state. Compare the output, events and workspace before and after the delayed response.
  Confirm that no subsequent task started during the observation. Only then allow the follow-up.

Preserve the independent observations. The desktop checkpoint alone only establishes ordering.
Recheck both terminal Runs, session continuity, the delayed marker's absence, and no overlapping writers.
Record logical turn, process tree and VM stop guarantees separately.

## Check project access for the same Runs

Use the submitting member for the terminal recheck below. Record each Run and its session, project, workspace, native identifiers, release, provider request and Attempt before revoking access. Confirm the submission and restore receipts refer to the same Run. Preserve the first check and the results after the permission change separately.

For a shared project, use **任务中心 → 查看同一会话** with a second member who has only Viewer access. The task search for `session:<id>` must return the shared task with its original submitter. Verify its reply and events and confirm that the Viewer cannot submit. The deployment history route `GET .../sessions/{id}/runs` is scoped to the submitting principal. Its 404 for another member cannot establish that project sharing works or that access was revoked.

Use a member who has access only to a different project for `foreign_session_denied`. For `authorization_denied`, first show that the test member can read the target, then remove the project grant. In both cases the shared search must return no matching tasks, and the project API must deny the snapshot, events, history and submission. Check the command, Attempt and provider records for extra work. Distinguish test identities used in the route suite from actual browser sign-ins. Keep live subscriptions, downloads and cross-organization checks in their respective acceptance cases.

## Recheck terminal Runs

Before retiring a release or pruning events, use a private mode 0600 JSON plan with `origin`, a short-lived project member `bearer` and `runs`. Each entry contains `organizationId`, `projectId`, `sessionId`, `runId`, `releaseId`, `harness` and expected `state` of succeeded, failed or cancelled. Inspect dedicated test sessions while the Run is still among their last 50 entries. Use the exact origin without a trailing slash. Use HTTP only on an approved isolated network because it exposes the token to network observers.

```sh
umask 077
node scripts/qualification/runtime_runs.mjs "$origin" "$plan" > "$private/run-checks.json"
```

The tool only issues GET requests. It verifies project, release, session, output, history and contiguous events under the same assertions as the four [CI fixture integrations](../../.github/workflows/runtime-matrix.yml). A failed target does not skip the remaining targets. A nonzero exit requires investigation. A successful read cannot prove model identity, absence of duplicate external effects or physical stop. Retain independent evidence for those cases. Review the complete evidence before producing the [release matrix](../../deploy/workbench/runtime-catalog.md#multi-harness-release-matrix).

## Offline OpenClaw adapter regression (M4-02)

On the Linux amd64 qualification host, follow [the dedicated Gateway check](../../deploy/workbench/openclaw.md#offline-native-regression).
Run `bash scripts/qualification/openclaw_native.sh` from a checkout that matches the adapter pin. The native Gateway and file approval plugin run against a scripted provider with external networking disabled. Keep this result separate from the model-bound release evidence.

## Offline OpenCode adapter regression (M4-03)

Run on a Docker host with Linux amd64 support, Python 3.11+ and the offline
Debian filesystem used by [the file recovery check](../../docs/operations/m102-paired-files-2026-12-23.json).
Use the OpenCode 1.19.5 baseline npm archive pinned by `prepare_opencode.py`
and the Node archive pinned by `deploy/private/bundle.py`. The command checks
both archives locally. It never pulls images or uses model credentials.

```sh
df -h .
python3 -I -B scripts/qualification/opencode_native.py \
  --package .state/qualification/opencode/opencode-linux-x64-baseline-1.19.5.tgz \
  --node images/toolchains/node/v24.22.1/node-v24.22.1-linux-x64.tar.xz
```

For a locally cached official image use
`--image postgres@sha256:d13db94ae661d517c5ed57c509a578d5ea64aae639871ba25294f4f42d83de28`.
Only Node and OpenCode run. Container loopback ports 10075–10077 have no
host mapping. The adapter must recover a dropped prompt acknowledgement
without resubmitting and retain context and event cursors across a server
restart. The proxy temporarily omits the last assistant reply and the
adapter must refuse a follow-up before another native POST. With the full
history restored, it must continue, allow a native write, recover across a
second server restart, deny another write, continue after the denial and
stop only the active request.
The model stream is scripted. Keep this diagnostic separate from the release
matrix, target model, production image, VM and installed desktop evidence.
