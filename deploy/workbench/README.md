# Persistent workbench

[Register a service or process plugin](plugins.md) · [外部 Harness 接入指南](plugins.md)


Before updating an existing site, check the [component version window and database migration plan](upgrade.md).

Migration 147 includes one-use grading inventory when previewing a dataset. Apply it before upgrading the API, then the desktop. The estimate excludes existing claims and subtracts waiting grades by revision. Check the [grading Runner](../runner/grading.md) and its issuer configuration separately. The mixed installed drill requires both text grading slots before starting.

Migration 146 makes text-only comparisons and experiment trials prefer live text-only instances. If none are free, they can still use an instance with file support. Requests with attachments or a file capability requirement continue to require file support. Existing assignments stay in place.

Migration 145 adds a live workspace inventory for comparison and experiment previews. Upgrade the API and Worker together, then the desktop. Older servers can still accept plans, but the new panel cannot show counts until the read endpoint is available.

Migration 144 requires the control plane and dedicated Workers from the same release. Drain and seal the site using the [upgrade procedure](upgrade.md) before applying the migration. While Harbor prepares a trial, its Run stays accepted without holding a workspace lease. A restarted Worker picks it up after authorization.

Upgrade the desktop and API together for migration 139. Older clients can reject the new comparison measurement field. Archived exports without a total remain readable.

Apply migrations in order through `147-grading-availability.sql`, including the access migrations 103 and 104. Apply 105 before generating backups for the new [recovery process](../private/recovery.md). It adds a recovery-only mapping between retired personal sessions and freshly provisioned replacements. Ordinary deactivation does not grant recovery eligibility. Upgrade the control plane, preparer, VM model gateway and desktop together. Existing published snapshots and Runs remain usable. Publishing a new draft requires a [model check](#verify-a-saved-model-draft).

Migration 073 requires a managed rollout for every publication after the first. Upgrade the API and desktop together. In **项目部署管理 → 部署运行配置**, save an approved option, or select **保存为回退草稿** on an eligible history entry. Check the saved model, then choose **暂停接单并开始切换**. The server persists the job across disconnects. Refresh configuration to inspect the latest job. Advance it after the active Run and unreleased execution counts reach zero. Repeat the model check if its authorization expires before publication.

Each replacement publishes a new immutable revision and queues instance preparation for authorized existing members. Inspect **托管实例** for errors. Retry failed preparation there. Verify all member bindings, finish the switch and explicitly resume admission. Cancelling before publication keeps the previous revision and leaves admission paused. Completed history keeps its original Session, Workspace and Run identities.

If **版本切换** reports unavailable dependencies, check the enabled configuration, pinned runtime catalog entry and MCP installations. A matching version string cannot replace the catalog entry covered by a migration check. Even a deployment with zero members must pass this check.

If preparation stalls after publishing, open **部署运行配置 → 回退到切换前版本**. Confirm the two revisions and select **确认创建回退作业**. The server uses the original approved snapshot, keeps admission paused and rejects late bindings for the superseded revision. Recheck the model on the recovery draft and complete the new rollout. To abandon recovery before publication, use **取消回退并继续准备原版本**. Refresh to see the new preparation job ID. Retry failed preparations as needed. Old command receipts cannot advance the new job.

For a changed Harness release, Adapter release or image, follow the [same-format compatibility check](runtime-catalog.md#check-a-managed-version-change) before advancing. For different formats, [preserve offline workspace exports and stage a restore copy](runtime-catalog.md#back-up-offline-workspace-exports). For dedicated and workspace VM Hermes, [qualify the layout change or recovery](runtime-catalog.md#qualify-a-managed-hermes-transfer) before advancing. Other incompatible profiles remain blocked. Cancel an uncommitted job to keep the old version. Never manually mark such a job compatible or override the admission lock.

Migration 063 adds publication history and permanent, deployment-local option retirement. Replace the current publication and any draft using that option first. In the desktop deployment configuration, select **查看发布历史** to review the changes, then **弃用此组合** and **确认弃用组合**. This preserves runtime bindings and historical snapshots. To stop new commands use deployment draining.

Migration 062 serializes first Run admission with cross-Harness reservations. Managed deployments provision a separate child. A dedicated deployment can receive one handoff on its unused personal Session with an independent workspace and matching runtime evidence. A reserved Session retains its source Run and selected input snapshot across sign-in. Confirm the handoff with the updated desktop before submitting the first turn. Prepare another dedicated target to start a different handoff.

Migration 056 adds [dedicated OpenCode Server preparation](opencode.md), immutable native Session bindings and per-turn usage. Migration 057 adds opt-in OpenCode output approvals and workspace file admission. Migration 058 restores OpenCode failure categories when viewing historical tasks. Migration 059 adds [dedicated Octop service targets](octop.md) with immutable thread bindings. Migration 060 enables opt-in Octop input snapshots and native single-file approvals. Migration 061 adds per-turn usage for the Octop service.

For the OpenClaw development profile, see [dedicated Gateway setup](openclaw.md). Migrations 052 and 053 bind the Harness to each personal target and enforce runtime-specific admission and usage attribution. Existing targets retain Hermes. Migrations 054 and 055 add the immutable OpenClaw output approval profile and require matching evidence for it.

The dedicated deployment uses a persistent PostgreSQL 17 volume and separate user services for the HTTPS API, trusted control worker and dedicated Hermes connector. The existing HTTP discovery and identity service can serve the same desktop client. Use the approved server port range and an immutable source checkout for all three services.

Run these commands on the deployment host from the pinned source checkout. Substitute its absolute paths. The private directory must be new. The image reference must come from the verified PostgreSQL archive or registry metadata.

```sh
python3 deploy/workbench/prepare.py \
  --directory /absolute/private/workbench \
  --database-image postgres@sha256:REPLACE_WITH_VERIFIED_DIGEST \
  --database-port 10052
docker compose -p harniqo-workbench \
  --env-file /absolute/private/workbench/database.env \
  -f deploy/workbench/compose.yaml up -d --wait
```

The prepare command writes private role password and connection-URL files, a stable `profile.json`, a native API token and empty workspace/state directories. It refuses an existing private directory. The database only publishes a loopback port. Preserve the Compose project name and its `workbench-data` volume across upgrades.

**Upgrade gate for migration 051.** Prepare verified manifests and reports before upgrading. After bootstrap, [register the installed release and link pre-bound Sessions](runtime-catalog.md) before reopening submissions. An empty catalog blocks publication and new Runs.

## Explicit identity and project seed

Read the actual user subject from the configured identity provider. Write a private `seed.json` with the following fields.

- For a pre-bound Session, `profile` is the complete object from the generated `profile.json`. To start with an empty project use [project-only initialization](#start-with-an-empty-project).
- `identities` contains exact `issuer`, `subject`, `principalId`, `canRead` and `canSubmit` values. A pre-bound primary principal requires submit access. A second denied identity can explicitly have both permissions set to false.
- `budget` contains positive integer `organizationRunLimit`, `projectRunLimit` and `concurrentLimit` values. These limits apply to admitted Runs and outstanding reservations. Monetary accounting retains its own integration requirements.

```sh
node deploy/workbench/bootstrap.mjs \
  /absolute/private/workbench \
  /absolute/private/workbench/seed.json
```

Bootstrap creates separate migration, API and worker roles with no superuser or RLS-bypass privileges. It checks PostgreSQL 17, installs the locked pg-boss schema and applies all numbered store/access/queue/execution migrations in one transaction. A checksum ledger and advisory lock preserve the applied migration identity. The explicit seed inserts frozen bindings and project access. A rerun accepts the same records and rejects drift, preserving existing grant and budget state.

The initial execution binding has no readiness deadline. A trusted worker must obtain a current authenticated connector readiness response before renewing that deadline and advertising the target to desktop users.

## Start with an empty project

Use migration 023 and the same bootstrap command above. Set the seed's `profile` object to exactly `organizationId`, `projectId` and `budgetPolicyId`, all UUIDs. Keep the identity and budget lists. Include a readable Maintainer and a member with submission access. Both can be the same account. Project-only initialization never inserts a deployment, Session or execution binding. Reapplying it checks the same memberships and budget without overwriting later deployment permissions.

1. [Grant deployment management](#assign-a-deployment-manager) to a readable Maintainer. This does not grant personal submission rights.
2. Prepare the approved [configuration option](#approve-deployment-configuration-options) with this project's budget policy. Use the literal scope `project` in place of the deployment UUID to share it with deployments created from the desktop in this project. A deployment-specific approval stays local. Project withdrawal removes the inherited option from new submissions while retaining existing revisions and history.
3. Register the target's [managed execution host and slots](managed-host.md), start the provisioner and shared worker, and confirm the execution target, image and epoch agree with the option. An approved project template permits host registration before the first deployment exists.

```sh
node deploy/workbench/bootstrap.mjs "$PRIVATE_DIRECTORY" \
  configuration-option approve "$ORG_ID" "$PROJECT_ID" project "$OPTION_FILE"
node deploy/workbench/bootstrap.mjs "$PRIVATE_DIRECTORY" \
  preparation-host grant "$ORG_ID" "$PROJECT_ID" "$EXECUTION_TARGET_ID" "$HARNIQO_PLATFORM_EPOCH"
```

In the desktop, open **项目部署管理**, select the project, give the Hermes deployment a unique name and choose **创建部署**. Select an approved configuration, save the draft, run **测试草稿模型连接** and publish after success. The new deployment opens **为新成员授权**. Select a project member and choose **授权并准备实例**. On reopening an existing deployment the same control is under **部署运行配置 → 托管实例**. Only enabled identities with project submission rights and no prior Session for this deployment qualify for first access. Existing authorized members use **准备当前版本的实例**. Reuse a pending request on a missing receipt. A queued preparation appears in the member's catalog but remains unavailable until the matching host and runtime prove readiness.

To withdraw a project template use `configuration-option withdraw "$ORG_ID" "$PROJECT_ID" project "$OPTION_ID"` with the same bootstrap prefix. Once withdrawn, only a new project approval can restore that template. The deployment-specific command cannot enable it.

## Answer a running Harness

Apply migrations through 067. Upgrade the control plane, worker or Runner, connector, desktop and pinned Hermes image together after draining active writers. The image enables the metered native `clarify` tool. Its private profile differs from older images. Start a new deployment with a fresh dedicated home or migrate an offline backed-up profile to the exact new configuration before resuming. Preserve original homes, workspaces and history. A mismatched profile fails startup.

Open **Harness 工作台 → 运行提问**. Match the project, Run and Attempt before answering. The submitter may answer directly. Project maintainers answering on behalf of a submitter must enter an audited reason. An approval grant alone cannot answer. The question uses the Run's existing input snapshot. Attach new files to a new instruction. Pending cards can be read again after reconnect. Unsent answers stay in desktop memory during transient failures and expire with the prompt or sign-out.

The platform allows at most 55 seconds from observation. Native timeout, stopping, permission changes and lease expiry may end the window earlier. **平台已接收** means the response was stored. **执行端已接收回答** requires the native receipt. If delivery is unconfirmed, check the Run before doing anything else. Never replay an ambiguous native write. The inbox includes recent outcomes for five minutes after expiry.

## Approve output files

Apply migrations through 067 before upgrading the API, worker, connector, desktop and Hermes image. Drain old writers before switching images. Earlier tool versions publish files without a prompt. Keep approval-dependent tasks off those images. New images deny publication if no responder is available.

Project maintainers and holders of the legacy deployment management grant can decide.
Revoking only `approval-permission` leaves file approval available through that legacy grant.
Check both grants before assuming a member can no longer decide. In the team roster,
saving project roles replaces the legacy grant. Choose Operator for a member who
should submit tasks without approving files or managing deployments.
To grant a separate approver access to the project inbox without giving them session or deployment management rights, use the existing bootstrap on the deployment host.

```sh
node deploy/workbench/bootstrap.mjs /absolute/private/workbench \
  approval-permission grant "$ORG_ID" "$PROJECT_ID" "$PRINCIPAL_ID"
```

Use `revoke` to remove the separate grant. Removing project read access clears both grants. In **Harness 工作台 → 工具审批**, check the Run, target, content digest and deadline. Choose **拒绝** or **仅允许本次写入**. The platform accepts a single decision within 40 seconds of first observation. The native tool enforces its own 45 second timeout. An unconfirmed dispatch is never retried automatically. A delivery receipt confirms the decision, while the Run's artifacts show published files. The inbox shows recent outcomes for five minutes after expiry. The database retains the decision and audit history.

## Assign a deployment manager

Apply migration 014 with the existing bootstrap command before granting deployment management. The initial value of `project_memberships.can_manage_deployments` is false for existing and newly seeded accounts. A deployment administrator grants this permission to the designated project Maintainer using the private workbench directory on the deployment host. Take the organization and project UUIDs from the installed profile and the principal UUID from the verified identity mapping for the intended member.

```sh
node deploy/workbench/bootstrap.mjs /absolute/private/workbench \
  deployment-permission grant "$ORG_ID" "$PROJECT_ID" "$PRINCIPAL_ID"
node deploy/workbench/bootstrap.mjs /absolute/private/workbench \
  deployment-permission revoke "$ORG_ID" "$PROJECT_ID" "$PRINCIPAL_ID"
```

Run the first command to grant access. Run the second to withdraw an existing grant. Each command locks the exact membership and returns its three identifiers, `canManageDeployments` and the `changed` flag after commit. Capture the JSON receipt in the deployment administrator's operations log. A grant requires project read access and an enabled OIDC identity for that principal in the same organization. Revocation also works after the identity has been disabled. Repeating either operation is idempotent.

The operator command reads the private `migrator.database-url` file created by `prepare.py`. Keep that file with the deployment administrator. The authorized Maintainer uses their ordinary Harniqo login to drain or resume a provisioned project deployment. Command submission uses the separate `can_submit` permission. Registering a runner, changing a host, or allocating a new execution target requires platform operations access.

Draining closes admission for new instructions. Already accepted Runs keep their recorded target binding and can still start, continue, or receive an authorized stop. Resuming admission allows new commands once the target satisfies its normal readiness and identity checks.

## Approve deployment configuration options

After migrating through 067, the deployment administrator imports an executable combination for a specific project deployment. Prepare an owner-only JSON file such as `/absolute/private/workbench/option.json`. Its fields are `option_id`, `execution_target_id`, `harness_release_id`, `adapter_release_id`, `image_digest`, `model`, `endpoint_ref`, `secret_ref`, `budget_policy_id` and `limits`. The IDs and references are UUIDs. Use the verified image digest in `sha256:<64 lowercase hex digits>` format and the connector's exact model identifier. Endpoint and credential references identify the corresponding operator-owned configuration. The five integer limits are `vcpus`, `memory_mib`, `disk_mib`, `wall_time_seconds` and `max_output_bytes`. The current Hermes connector accepts a whole-second deadline of 1–120 seconds. Supply the active budget policy UUID provisioned for this organization and project. Approval, draft changes and publication check this policy. The deployable option schema and limits are in the [API contract](../../packages/contracts/openapi.json).

```sh
node deploy/workbench/bootstrap.mjs /absolute/private/workbench \
  configuration-option approve "$ORG_ID" "$PROJECT_ID" "$DEPLOYMENT_ID" /absolute/private/workbench/option.json

node deploy/workbench/bootstrap.mjs /absolute/private/workbench \
  configuration-option withdraw "$ORG_ID" "$PROJECT_ID" "$DEPLOYMENT_ID" "$OPTION_ID"
```

### Limit tools on a managed Hermes deployment

Add an optional `tool_policy` object to the approved option or project template. For example, to allow input inspection and require a separate decision on every output while preventing clarification prompts, use the following field.

```json
{
  "tool_policy": { "read_inputs": true, "write_output": "approval", "clarify": false }
}
```

All three keys are required when specifying a policy. Set `write_output` to `disabled` to prohibit publishing files. There is no automatic approval mode. Explicit policies exclude synthetic qualification tools. A policy that conflicts with deployment requirements or lacks matching release evidence blocks publication.

For a new policy, use a fresh option ID and the digest of a rebuilt Hermes image with this entrypoint. Upgrade the preparer, connector, VM guest and desktop together. In **项目部署管理** select the approved combination, inspect **工具与审批**, save the draft, run the model check and publish. Start a new preparation for the intended member. The deployment history shows which settings changed. Options without this field retain the previous tool set and v1 digest. Adding a policy to an existing option ID is forbidden.

### Install and pin Hermes instruction skills

Migration 066 stores reviewed UTF-8 Markdown in an immutable, project-scoped registry. The platform operator installs a version from a private regular file. A deployment manager then chooses an approved combination in the desktop. Only include content that the project may send to its configured model. Keep credentials out of the document.

1. Prepare a single `SKILL.md` with permissions `0600`. Use the following header order and a nonempty body. Each file is at most 8 KiB. The installer treats the description and body as plain text. Scripts, directories, extra front matter and remote dependencies are unsupported.
2. Verify the file against the reviewed SHA-256. Supply the expected lowercase hex digest and a numeric three-part version. The name must start with a lowercase letter and contain at most 63 lowercase letters, digits or hyphens.
3. Install with the existing private migrator profile. Repeating the same installation is safe. A changed document requires a fresh version.

```markdown
---
name: outline
description: Organize a technical summary
---
Group findings by topic and include open questions at the end.
```

```sh
node deploy/workbench/bootstrap.mjs /absolute/private/workbench \
  install-skill "$ORG_ID" "$PROJECT_ID" outline 1.0.0 "$REVIEWED_SHA256" /absolute/private/outline/SKILL.md
```

Copy the returned `name`, `version` and `sha256` fields into one object in the option's `skills` array. Use up to eight distinct names and 16 KiB total content, ordered by intended preload order. Include an explicit [tool policy](#limit-tools-on-a-managed-hermes-deployment). Use a new option ID and a verified image containing the skill loader. Upgrade the preparation service, connector, VM base and desktop together. Approve the combination as above. In **项目部署管理** check **预加载技能**, the versions and their digests before saving, testing the model and publishing. Prepare a new instance. The history view retains old references after replacement and retirement.

The catalog and revision APIs expose only the references. A scoped preparation claim resolves the ordered documents. The connector verifies the read-only model file against the references and versioned configuration digest. The launcher applies the instruction blocks in each native Runs request without granting additional tools. Unlisted skills are never loaded by this mechanism. Remove the `skills` field from a new combination to stop preloading. Prior instances retain their original revisions.

### Choose workspace memory for Hermes

Migration 067 adds an optional `memory_policy` to approved combinations. Include an explicit `tool_policy` with either mode. A new option ID is required to change modes. Existing releases keep their v1–v3 digests and have no access to the new tool.

| Mode | Behavior |
| --- | --- |
| `disabled` | No workspace note tool. Existing conversation history remains available. |
| `workspace` | The assistant can read, replace or clear one 4096-byte UTF-8 note in its private workspace. Reads are on demand. The note survives restarts in the same workspace. |

Rebuild the pinned Hermes image and VM base and upgrade the connector and preparer. For `workspace`, import a matching runtime manifest and report proving `workspace_memory` for that profile and image. A missing capability blocks publication and execution. A deployment requiring `workspace_memory` rejects disabled or unspecified configurations. In **项目部署管理** review **记忆策略**, save, check and publish the approved option, then prepare a new workspace for each member. Verify the memory indicator under **本次任务必需能力**.

The `harniqo_memory` tool uses the same step authorization as other managed tools. Read before replacing or clearing. Concurrent updates require the last observed revision. Reread after a conflict or an interrupted operation. Notes can be sent to the configured model and appear in conversation history. Do not put credentials in notes. Clearing the note leaves earlier conversation records intact.

The note stays in the private Hermes home. Preserve it together with the original home, configuration, workspace and revision when recovering a stopped instance. Missing or mismatched state prevents startup. A new workspace starts empty. A configuration change never copies notes. Removing the workspace removes the live note.

### Verify a saved model draft

Register the execution target with `preparation-host grant` for the active platform epoch before testing. On dedicated hosts run the [preparation service](managed-host.md) with the approved endpoint and secret files. For a managed VM, register the VM host and run its model gateway with the Runner ID and approved routes, even before creating the first workspace. Keep the provider route and credential reference consistent across all slots. Use new reference IDs for changed destinations or credential bindings. The control plane cannot detect a changed file behind a reused ID.

In **项目部署管理** select the approved option, save the draft, and choose **测试草稿模型连接**. Each explicit check may incur a provider charge. The verifier sends one fixed short instruction to the approved OpenAI-compatible HTTPS chat completions path, requesting up to 16 output tokens. The provider must return an assistant message with content and the configured model ID. Only public provider DNS destinations supported by the egress policy work here. Platform discovery continues to support HTTP and HTTPS. No user prompts, source files, provider tokens or provider replies enter the check record.

A check waits at most 45 seconds, including dispatch, and never automatically reissues a claimed request. For a timeout inspect the host or gateway before requesting another check. Each project can request ten checks per minute. A successful check applies to the exact saved draft and host grant for ten minutes. Recheck after editing, changing the host grant or rotating the platform epoch. The publication gate also verifies runtime release capabilities. A project Maintainer can then publish from the desktop client. Each publication records immutable deployment and configuration revision IDs and a digest. The current publication awaits its matching execution binding. Once the successor Session is bound, later bootstrap runs recognize the superseded seed Session and preserve both records. Withdrawing an option removes it from the catalog and prevents new submissions against that configuration. Previously published revisions keep their snapshots. Reapprove the same option file to restore its approval. If any value changes, allocate a fresh option ID.

## Publish a versioned price estimate

After migration 029 and the desktop update, a deployment operator can price an exact published deployment revision. Existing Runs retain the pricing selected in their admission transaction. Legacy or unpriced Runs remain unpriced. Each new deployment revision needs its own price approval. The rates below are synthetic examples only.

Store a private JSON file with these six fields. Each publication gets a fresh UUID in `price_version`. Set `previous_version` to the last receipt's price version, or use `null` for the first publication. Concurrent operators cannot silently replace a newer version. Retrying the same current file returns the original receipt.

```json
{
  "price_version": "00000000-0000-4000-8000-000000000222",
  "previous_version": null,
  "currency": "CNY",
  "input_per_million": "1.000001",
  "output_per_million": "3.5",
  "environment_per_second": "0.001"
}
```

```sh
node deploy/workbench/bootstrap.mjs /absolute/private/workbench \
  rate-card publish "$ORG_ID" "$PROJECT_ID" "$DEPLOYMENT_ID" "$DEPLOYMENT_REVISION_ID" /absolute/private/workbench/prices.json
```

Use a three-letter uppercase currency and decimal strings with up to nine integer digits. Model prices allow six fractional digits per million input or output tokens. Environment prices allow nine fractional digits per second of exclusive workspace allocation. Set either the model pair or the environment rate to JSON `null` if unknown. For withdrawal, use `rate-card withdraw` with the same arguments, a new version, the current previous version, and null currency and rates. Keep the withdrawal receipt for the next publication.

The two model rates apply to the full prompt (including cache reads) and completion (including reasoning). The pinned OpenClaw and OpenCode adapters check this split against each assistant step's total. If any step has ambiguous counters or reports cache writes, the model estimate stays unknown. For providers with separate cache or reasoning tariffs, publish model rates only if a flat estimate is appropriate. Actual charges still require settlement.

For a pre-bound deployment with an operator-pinned comparison profile, use the same six-field file and name its original session explicitly. Apply migration 140 and upgrade the bootstrap tool first. The migration adds a scoped target index and a stored column on the rate table. Schedule it with submissions drained and sufficient space for a table rewrite. Existing managed cards retain their revision constraints and existing Run snapshots keep their prices.

```sh
node deploy/workbench/bootstrap.mjs "$private" rate-card publish-pinned \
  "$ORG_ID" "$PROJECT_ID" "$DEPLOYMENT_ID" "$DEPLOYMENT_REVISION_ID" "$ROOT_SESSION_ID" "$private/prices.json"
```

Use the root session from `runtime pin-comparison`. The command checks the active release and the exact configuration. Comparison and experiment workers inherit that root's rates at admission. Each root has a separate price history. Pass the latest price version for that root as `previous_version`. Use `withdraw-pinned` with the same arguments and withdrawal file format to stop pricing future Runs. Recheck existing plans after changing prices. A version mismatch can block a pending trial.

OpenClaw and OpenCode expose separate input and output counts only when every assistant step in the turn reports positive integer counts that reconcile to its total, with zero separately tracked cache and reasoning counts. Otherwise a complete native total is still shown without assigning a model price. A missing step total leaves the turn's usage unknown. Earlier total-only records are unchanged.

The desktop marks these amounts as estimates. It uses the actual served model only when it matches the published model and both counters are available. An inconsistent reported total leaves the model cost unknown. Environment estimates require confirmed release and a measured interval. Provider discounts, delayed adjustments and actual invoices are outside this estimate. Publishing rates does not enforce a monetary limit.

## Usage and administrative limits

Deploy migration 108 and the matching control plane before enabling the new panel. Keep the existing budget endpoint available for older desktops. In the desktop, select a deployment and open **项目运行额度 → 用量与配额**. A project reader sees its counters, reserved and pending amounts, statement breakdown, storage bytes and alerts. Only an authorized organization budget administrator sees organization totals, recent changes and edit controls. Amounts stay separate by currency. No billing evidence, object keys or user prompts are exposed.

Use the site migration account to provision the budget permission only for the organization's authorized Owner or Admin. The target must be an enabled principal in that organization. The permission itself grants no access to project content. Each request also requires read membership in the selected project. Use a different UUID for every grant or revocation and reuse it only when retrying the identical action.

```sh
node deploy/workbench/bootstrap.mjs "$PRIVATE" budget-admin grant "$ORG" "$PRINCIPAL" "$GRANT_UUID"
node deploy/workbench/bootstrap.mjs "$PRIVATE" budget-admin revoke "$ORG" "$PRINCIPAL" "$REVOKE_UUID"
```

Choose **调整项目配额** or **调整组织配额**. Enter total accepted Runs, simultaneous reservations, an optional storage limit in bytes, and a reason. Blank storage removes the cap and zero blocks new nonempty writes. The project and organization are both checked. Limits lower than already accepted Runs are rejected. Reducing concurrency or storage does not evict existing work. File storage covers registered input and artifact objects from before PUT until confirmed deletion, including abandoned uploads awaiting reclamation. Disk limits on execution hosts remain separate.

Enable the funds option to set a new monetary limit. Leaving it unchecked preserves current pricing. A capped organization requires same-currency pricing for new Run reservations. Price projects first, including their grading holds. Different existing project currencies prevent a common monetary cap. Account credits or debits from invoice corrections remain effective even when they exceed a cap. Investigate shortfalls and reconcile actual consumption before increasing a limit. The client never retries an uncertain write automatically.

The API uses `GET` and `POST` on `/v1/organizations/{organization_id}/projects/{project_id}/usage-limits`. Supply an Idempotency-Key on POST and the snapshot revision for the scope being changed. See UsageLimitsChange in the [contract](../../packages/contracts/openapi.json). The same command returns a fresh snapshot without repeating its effects. Conflicting edits require a refresh. The desktop shows the latest 20 organization and current-project changes. Keep the full append-only quota_history and budget_grant_history, budget_administrators, organization_spend, storage_statements and project ledger in the same database backup. Review differences using the migration account, scoped to the target organization.

## Retention administration

Migration 110 adds project policies and organization minimums. A project reader can inspect both from **数据保留设置** in the workbench or project directory. Budget and deployment grants do not grant retention changes. Use the migration account to explicitly authorize the appropriate organization administrator or project maintainer. The final argument is mandatory. Use a project UUID for one project or the literal organization for all projects, including the right to set minimums. Both scopes require current read access to the project used to open the panel.

~~~sh
node deploy/workbench/bootstrap.mjs "$PRIVATE" retention-admin grant "$ORG" "$PRINCIPAL" "$GRANT_UUID" "$PROJECT"
node deploy/workbench/bootstrap.mjs "$PRIVATE" retention-admin revoke "$ORG" "$PRINCIPAL" "$REVOKE_UUID" "$PROJECT"
node deploy/workbench/bootstrap.mjs "$PRIVATE" retention-admin grant "$ORG" "$PRINCIPAL" "$ORG_GRANT_UUID" organization
node deploy/workbench/bootstrap.mjs "$PRIVATE" retention-admin revoke "$ORG" "$PRINCIPAL" "$ORG_REVOKE_UUID" organization
~~~

Use a distinct UUID for each change and reuse it only to retry that exact change. Revoke both scopes if the principal holds both grants. Keep retention_grants and retention_history in the same database backup. Grant and policy changes are append-only. A restored database reflects grants and holds at snapshot time. Reconcile subsequent revocations, holds and disposition records before allowing access or starting cleanup.

Saving a policy records the change and forecast. Migration 113 enforces replay retention in both the existing operator pruning command and the optional site job. Migration 114 adds input and artifact retention. Migration 115 adds history and approval or clarification audit retention. Migration 116 retires comparison and experiment reports. Upload expiration remains separate. Backups follow the operator's independent schedule. A forecast makes no claim about erasure from storage or backups.

Migration 111 adds personal task archives and a read-only disposition forecast. Upgrade the control plane before enabling the desktop action. Back up task_archives and task_archive_commands with the task database. Archiving preserves storage usage, current workspace state, task history and read markers. Use the archived filter to find and restore these tasks. No additional retention grant is needed for a personal task list change.

Migration 112 exposes the personal task audit projection to the control role. Task exports require the configured asset proxy. Allow streamed application/x-tar responses through the deployment gateway and disable shared response caching. Each export has a 30-minute deadline and rechecks authentication and membership while streaming. The endpoint does not issue an object URL or stage a server-side archive. A comparison report included in an export uses the usual report issuance path. Backup and deletion procedures must account for already issued reports and for copies outside platform storage.

Migration 113 stores event ranges in trace_removals and keeps the idempotency receipt in task_archive_commands. Manual deletion requires the task owner to have retention authority. [Scheduled cleanup](../operations/README.md#到期轨迹清理) requires explicit operator enablement. A null project duration keeps events indefinitely. Organization minimums and either hold take precedence. Keep scheduled cleanup disabled and access closed during restore. Reconcile post-snapshot removals against the original run IDs and sequence numbers before reopening. If later records cannot be established, keep the restore isolated. Neither operation erases earlier backups or downloaded copies.

Migration 114 records run and object IDs in file_removals and marks input_snapshots.removed_at before detaching expired inputs. Include these records, the object journal and task_archive_commands in backups. The [site maintenance job](../operations/README.md#到期文件清理) finishes remote deletion after commit. Disabling automatic file expiry does not cancel a previously confirmed removal. Keep old restores isolated until later removals and policy changes have been reconciled. A restored object with no matching acknowledgement must remain inaccessible until the exact key has been checked. Never infer deletion from a total or a filename.

Run python3 -B deploy/workbench/test_file_retention.py for the isolated file regression. The test uses real PostgreSQL transactions and a synthetic object store that can withhold deletion acknowledgements.

Migration 116 requires coordinated desktop, API and operations updates. Report retirement covers the entire comparison or experiment, independent of the task used to open it. A durable receipt prevents rebuilding the report from retained facts. The transaction removes human reviews and blocks later annotations. The immutable plan, individual execution data, automated scoring evidence, billing records and previous issuance digests keep their own lifetimes. A report with no admitted runs can expire through the site job after every eligible admission has a known close time. Unstarted plans and incomplete or undated admissions remain protected.

Run python3 -B deploy/workbench/test_report_retention.py with the isolated PostgreSQL fixture to check manual and scheduled retirement, shared scope, review age, revocation, usage and task exports. See [site job controls](../operations/README.md#到期报告清理).

Migration 115 requires coordinated desktop, API and operations updates. History removal replaces the instruction with a marker, removes the projected output, eligible replay events and the control plane's copy of the Runner reply, and keeps an acknowledgement digest for completion retries. Billing and execution identifiers remain. Native sessions, previous downloads, external logs and backups have independent lifecycles. A branch, a report or a retry outside the selection protects its source. Audit removal separately checks every linked request and audit entry. It does not imply removal of similar text independently recorded elsewhere.

Use python3 -B deploy/workbench/test_history_retention.py with the isolated PostgreSQL fixture for scope, retention, receipt, export, history and independent audit regression coverage. Automatic expiry is opt-in per category. See [operations](../operations/README.md#运行历史与审批审计清理).

For the development regression run python3 -B deploy/workbench/test_task_export.py with the isolated PostgreSQL fixture. Set HARNIQO_DESKTOP_EXPORT_CHECK=1 after compiling the desktop test target to also run the main-process file verifier on both archives. The object backend uses synthetic bytes.

## Project spending and reconciliation

Apply migrations through 112 before starting this version. Migration 045 persists Runner refusals only for a matching previous native Session and retired assignment. VM execution also requires the recorded broker stop proof. Migration 044 retains a refused continuation separately from model output. Upgrade the connector and worker together. A negative native Session lookup requires confirmation that the unstarted assignment was retired. Migrations 041–043 keep one primary Session per personal deployment and allocate separate workspaces for explicit branches. Upgrade the control plane and provisioning tools together before enabling branch creation. Branches consume managed host capacity until cleaned up via their preparation IDs. Migrations 039 and 040 retain scoped, redacted native log records alongside the associated events. Migration 038 enables tool and child progress. Migration 037 exposes the scoped execution reference for Run details. For VM workloads, follow the [gateway and image upgrade instructions](runner-api.md) before resuming intake. Projects without a spend policy retain their run and concurrency limits. Drain outstanding Runs before activating a project's first monetary policy. Earlier completed Runs stay outside the policy. Publishing later revisions preserves all prior obligations.

Use the existing migrator account through bootstrap. Keep each input in an owner-only file. These commands write Harniqo accounting records only. They do not initiate payment or retrieve invoices.

```sh
node deploy/workbench/bootstrap.mjs "$PRIVATE" spend-budget publish "$PRIVATE/limit.json"
node deploy/workbench/bootstrap.mjs "$PRIVATE" spend-budget settle "$PRIVATE/statement.json"
node deploy/workbench/bootstrap.mjs "$PRIVATE" spend-budget adjust "$PRIVATE/correction.json"
```

Run a read-only reconciliation for a priced project with a private JSON file containing only `organization_id`, `project_id` and `currency`.

```sh
node deploy/workbench/bootstrap.mjs "$PRIVATE" spend-budget reconcile "$PRIVATE/scope.json"
```

The report uses a single database snapshot. Money is decimal text with up to 12 fractional digits. Each reservation keeps its original policy. Compare `held` with `reserved + pending_hold` and `settled` with `billed`. The three deltas subtract ledger values from the account, including the pending bill count. A correction replaces its earlier statement. The execution model and environment amounts plus grading and storage equal billed charges. `retry_included` is a subtotal already included in the execution charges. Keep different currencies separate.

Investigate `account_mismatch` and `charge_mismatch` before changing any limit. Check the external statements for `pending_bills`, review negative availability for `over_limit`, and track historical activity without a hold under `unpriced_activity`. The report covers imported statements only. It never posts corrections, releases holds, estimates missing invoices or limits external BYOK charges.

Import one consolidated storage invoice per UTC calendar month with `spend-budget settle-storage`. The private JSON file contains `organization_id`, `project_id`, the account `currency`, `month` in YYYY-MM format, decimal string `amount`, UUID `settlement_id` and `evidence_sha256` of the supporting invoice. Retry with exactly the same file. To replace the amount use `spend-budget adjust-storage` with a new settlement ID and `previous_settlement_id` pointing to the current invoice. An absent storage bill is unknown. Byte reservations control uploads independently of billing. The operator must keep storage charges separate from amounts already included in execution invoices.

The publish input contains the following fields. Substitute actual UUIDs for the illustrative identifiers. Keep the returned revisionId. To change the policy use a fresh revision_id and supply the current revision as previous_revision_id. Currency is fixed for the project's ledger.

```json
{
  "organization_id": "<organization UUID>",
  "project_id": "<project UUID>",
  "budget_policy_id": "<existing project budget policy UUID>",
  "revision_id": "<new revision UUID>",
  "previous_revision_id": null,
  "currency": "CNY",
  "amount_limit": "1000",
  "per_run_hold": "10",
  "per_verification_hold": "2"
}
```

Use unsigned decimal strings with at most 24 integer and 12 fractional digits. Limits and holds must be positive. A monetary policy for experiments also requires `per_verification_hold`. Choose the per-Run hold to cover the expected model and execution exposure including outstanding requests. Admission fails when the new hold plus existing holds and confirmed charges exceed the project limit. Every accepted Run retains its original terms. Rates on the usage page are estimates and never release funds. A confirmed bill may exceed a hold. That excess reduces subsequent availability. This controls admission and cannot bound actual provider charges.

A Run ending without an Attempt releases the hold immediately. Once an Attempt exists, cancellation, a lost receipt and a terminal status all leave that amount held until the final charges are known. To locate pending Runs under the migration owner, bind organization and project UUIDs to $1 and $2 in this query. Keep the result private.

```sql
SELECT h.run_id, v.currency, v.per_run_hold, a.attempt_id, a.released_at
FROM harniqo.run_spend_holds h
JOIN harniqo.project_spend_revisions v USING (revision_id)
JOIN harniqo.hermes_attempts a USING (run_id)
WHERE v.organization_id=$1 AND v.project_id=$2 AND h.state='awaiting_bill'
ORDER BY h.run_id, a.attempt_id
```

Reconcile each Attempt against the final upstream statement and the confirmed execution allocation. Provide every Attempt exactly once in the project's currency. Retain the actual evidence under access control and pass its SHA-256. The operator is responsible for verifying that evidence. The command validates the binding, released Attempt set, amounts and duplicate identity. Leave unknown charges pending. Use zero only for a confirmed zero.

```json
{
  "organization_id": "<organization UUID>",
  "project_id": "<project UUID>",
  "run_id": "<Run UUID>",
  "settlement_id": "<new statement UUID>",
  "currency": "CNY",
  "evidence_sha256": "<64 lowercase hex digits>",
  "attempts": [
    {"attempt_id": "<Attempt UUID>", "model": "2.2", "environment": "0.04"}
  ]
}
```

Replay the same file after a lost response. For a correction, use **adjust** with a new settlement_id, the previous_settlement_id from the latest receipt, the new evidence digest and the entire corrected list of charges. The ledger retains earlier statements and applies only the difference. A repeated historical receipt cannot roll the account back. The desktop displays the current settlement under 本次用量 and project balances under 项目运行额度. No operator evidence identifier or external statement is exposed there.

If two corrections for one Run overlapped on an older installation, run
`spend-budget reconcile` for the affected project and currency. Compare
`settled`, `billed` and `settled_delta` before raising limits. The upgrade
prevents overlapping imports from recording the previous amount twice.
It leaves existing discrepancies intact for investigation. Preserve the
statements and receipts if the report flags `account_mismatch`.

## Outbound Linux Runner

Register a remote execution host, assign a dedicated Hermes Session to its authorized pool and send instructions through the workbench. [Runner API and operator commands](runner-api.md)

## Prepare a managed Hermes instance from the desktop

Apply migration 018 with the existing bootstrap. It adds a separate `harniqo_provisioner` login and retains its owner-only connection file at `provisioner.database-url`. The host service uses that credential to claim and update preparations for its registered targets. Give the shared worker its existing worker credential.

Configure the private [Linux execution host and slots](managed-host.md). From the pinned checkout, register the execution target that owns those slots. Use the organization, project and execution target IDs from the approved option and the control plane's current platform epoch.

```sh
node deploy/workbench/bootstrap.mjs /absolute/private/workbench \
  preparation-host grant "$ORG_ID" "$PROJECT_ID" "$EXECUTION_TARGET_ID" "$HARNIQO_PLATFORM_EPOCH"
install -d -m 700 /absolute/private/workbench/managed-targets
```

Set `managedTargetsDirectory` in the shared worker's JSON configuration to that directory. Keep existing static `targets` for earlier sessions. A worker serving exclusively managed instances can start with `"targets": []`. After the worker starts with this configuration, it picks up new targets and releases retired targets without restarting. Use an owner-only `preparer.env` next to the other service environment files.

```ini
HARNIQO_PREPARATION_HOST_FILE=/absolute/private/workbench/managed-host.json
HARNIQO_PREPARATION_DATABASE_URL_FILE=/absolute/private/workbench/provisioner.database-url
HARNIQO_MANAGED_TARGETS_DIRECTORY=/absolute/private/workbench/managed-targets
HARNIQO_PLATFORM_EPOCH=<current platform_epoch from this control plane>
```

Install the rendered `harniqo-workbench-preparer.service` alongside the shared worker and start it with the same dedicated Linux user. For an installation with existing units, render just the new unit with the command below. Use the same pinned Node and source paths as the installed connector.

```sh
python3 deploy/workbench/render-units.py --repository "$REPOSITORY" --node "$NODE" \
  --directory "$PRIVATE_DIRECTORY" --unit harniqo-workbench-preparer.service
systemctl --user enable --now "$PRIVATE_DIRECTORY/systemd/harniqo-workbench-preparer.service"
```

In the desktop project deployment manager, publish a configuration, open **托管实例**, select an eligible member, and start preparation. Keep the preparation ID for diagnosis. The host creates member-specific resources and checks the connector's identity over mTLS. The shared worker independently probes the target before the service reports it ready. The selected member can then send instructions through the Harness workbench. Retry uses the same identities. Cleanup closes admission and reports any active Run. After the Run settles, retry cleanup to release the instance. Past Run records and published artifacts remain queryable.

To withdraw a host, finish or transfer its authorized cleanup first, then run the same registration command with `revoke` and its registered epoch. Revocation invalidates outstanding leases. To rotate the epoch, register the new epoch and update the service environment. Repeating an identical grant preserves its leases.

## Bind a published Hermes configuration to a private Session

Run this operation from the pinned checkout on the deployment host after migrations 016 and 017. A project manager first publishes an approved option in the desktop client. An operator provisions a dedicated stopped Linux Hermes container, private Workspace and connector for the member who will send instructions. The current implementation requires operator provisioning of the container, bounded backing filesystem, reference files, connector ledger, certificates and worker target entry.

1. Create an owner-only `binding.json` with exactly ten UUID strings. Copy `organizationId`, `projectId`, `deploymentId` and the published `deploymentRevisionId` from this deployment. Use the submitting member's `principalId` and the current platform's `platformEpoch`. Allocate fresh `sessionId`, `workspaceId`, `runtimeInstanceId` and `inputSnapshotId`. Reuse this file when retrying the same bind.
2. Run the command below. The receipt contains `binding`, `imageId`, `runDeadlineMs` and `configurationProfile`. The transaction checks the current publication, the option, the submitting member and the project budget. The private Session appears in the member's history while readiness awaits a worker heartbeat. Replaying identical input returns the binding. A newer selected Session supersedes the previous one. Keep the previous worker entry, runtime, grants and state directory until its accepted Runs have finished or been stopped.
3. On the connector host, create a private absolute reference directory owned by the connector account. Directories use mode 0700. Use regular owner-only files without links. Store the endpoint URL at `endpoints/<endpoint_ref>/base-url` and an exact JSON object with `base_url` and `model` at `endpoints/<endpoint_ref>/<option_id>.json`. For v2 and later options include the exact approved `tool_policy` object. For a manual binding with skills include `skills` in the same order as the option, adding the original UTF-8 `content` to each reference. For a v4 binding with disabled memory include `"memory":{"mode":"disabled"}`. For workspace memory use `<option_id>.<workspace_id>.json` instead and include `"memory":{"mode":"workspace","scope":"<hex>"}`. Derive the scope using `memoryBinding` in the connector configuration module. It is the SHA-256 hex of the UTF-8 lines `harniqo.memory.v1`, organization ID, project ID, principal ID, workspace ID and deployment revision ID joined with LF and no trailing newline. The automated preparer supplies this file directly. Use the approved model and the exact same URL. Store the model key at `secrets/<secret_ref>`. Store the SHA-256 hex of the deployed `packages/adapters/hermes/adapter.ts` at `adapters/<adapter_release_id>` after verifying the approved release. Keep these references immutable for running containers. Use a new option and private files when switching model or credentials.
4. Follow the [Hermes container setup](../qualification/hermes/README.md) using the receipt's immutable image, assigned runtime labels and fresh workspace. Use the approved CPU count, set Docker memory and memory-swap to the same memory cap, and give the writable home and Workspace bind mounts bounded filesystems with a combined capacity within `disk_mib`. The reference model file and key must be the exact read-only bind sources of `/run/config/model.json` and `/run/secrets/model-api-key`. Keep the pinned image's entrypoint, arguments, working directory and environment. The image runs under a numeric non-root UID. Keep the host API port on loopback. The connector checks live mounted file identities under the runtime PID's Linux mount namespace. Its account must be able to stat those mounts.
5. Initialize a new [connector state directory and private configuration](../../apps/runner/hermes-connector/README.md). Set its `binding`, `imageId` and `runDeadlineMs` from the receipt, and point `containerId` and `workspaceDirectory` at that dedicated stopped container and Workspace. Copy the returned `configurationProfile` and add the absolute `referenceDirectory` from step 3. The persistent connector supports deadlines of 1–120 seconds. Each Run reserves up to one quarter of the output limit for live text preview (capped at 256 KiB), with the balance available for terminal output and artifact content. An oversized terminal result records a failed Run.
6. Add the same `binding` to a worker target with that connector's mTLS origin and private CA/certificate/key file paths. Configure the worker's object store, then start the connector and reload the worker with both the current and previously active targets. Only a live matching proof and platform epoch open submission. On a startup failure, correct the failing mount, limit or identity and restart using the same IDs, configuration and ledgers. Existing Run recovery uses its captured configuration digest and previous runtime.

```sh
umask 077
node deploy/workbench/bootstrap.mjs /absolute/private/workbench \
  configuration-binding /absolute/private/workbench/binding.json \
  > /absolute/private/workbench/binding-receipt.json
```

## Service configuration

Prepare private `api.env`, `worker.env` and `connector.env` files using the corresponding runtime settings.

- API configuration uses `HARNIQO_DISCOVERY_FILE`, `HARNIQO_WORKBENCH_FILE`, `HARNIQO_WORKBENCH_DATABASE_URL_FILE`, `HARNIQO_CONTROL_HOST`, `HARNIQO_CONTROL_PORT`, `HARNIQO_TLS_CERT_FILE` and `HARNIQO_TLS_KEY_FILE`. Set `HARNIQO_CONTROL_PROTOCOL=https`. A private identity CA can be supplied through `NODE_EXTRA_CA_CERTS`.
- Worker configuration uses `HARNIQO_WORKER_FILE`, `HARNIQO_WORKER_DATABASE_URL_FILE` and `HARNIQO_WORKBENCH_FILE`. Supply the same platform metadata as the API. A read-only JSON file containing only the `platform` object is sufficient. Restart the Worker with the API when version policy or epoch changes. Its connection file is the generated `worker.database-url`. Use the exact fixed deployment profile and mTLS controller credentials.
- Connector configuration uses `HARNIQO_CONNECTOR_FILE`, a dedicated immutable Hermes runtime, persistent connector state and the native API token. Its independent deadline guard must survive the connector main process. The connector user unit therefore uses `KillMode=process`.

The API uses `control.database-url`. Keep `admin.database-url` and `migrator.database-url` out of runtime service configuration. TLS private keys and database connection files require private owner-only permissions. [Control-plane settings](../../apps/control-plane/README.md) · [Dedicated connector](../../apps/runner/hermes-connector/README.md)

Render units using the exact deployed source and Node paths, then review and verify them before installing.

```sh
python3 deploy/workbench/render-units.py \
  --repository /absolute/pinned/source \
  --node /absolute/node-v24.22.1-linux-x64/bin/node \
  --directory /absolute/private/workbench
systemd-analyze --user verify /absolute/private/workbench/systemd/*.service
install -m 0600 /absolute/private/workbench/systemd/*.service "$XDG_CONFIG_HOME/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now harniqo-workbench-connector harniqo-workbench-worker harniqo-workbench-api
```

When `XDG_CONFIG_HOME` is unset, use the current user's `.config` directory. Keep the private configuration, workspace, connector journal and database volume through restarts. Validate two sequential native instructions and an installed desktop login/submission/reply before reporting the client ready for use.

### Task center

Apply `049-task-center.sql` before starting the updated API. The migration adds a personal Run index, read receipts and scoped functions for the control plane. Existing Runs start unread. Only managers can see the cleanup reference of a matching, uncleaned preparation. Cleanup uses the existing preparation API and its revision checks. The desktop contacts the control plane for task updates while signed in. OS notification delivery is optional.

### Interactive failure recovery

Apply migrations through `089-experiment-usage.sql` before upgrading the API and workspace model gateway. The gateway records the upstream HTTP status with the confirmed response, without headers or response bodies. Older gateways continue to use the three-argument receipt function and supply no status. With no reliable model status or refusal evidence, the desktop reports an execution failure and points to the trace.

Interactive reruns share the normal admission, budget, queue, native-session and stop paths. Preserve the original Run, Attempt, events, artifact references, approvals and charges. A successor is a separate billable Run in the same session. It may encounter changes to the workspace made by the previous attempt. A model receipt is evidence of a specific request only.

### Register a remote MCP service for one project

Apply the schema through migration 123. Use the same Node 24 toolchain, installed control-plane and model-egress dependencies, and private migrator directory as for configuration options. The operator registers a remote service. The project manager can inspect its record in **项目部署管理 → 选择项目 → MCP 服务与工具**. Registration grants no execution rights. Managed Hermes workspace VMs can use [explicit deployment pins](#bind-mcp-tools-to-a-managed-hermes-vm). See [member OAuth](#member-oauth-for-managed-mcp-tools-development) for the development profile.

The verifier uses the [2025-11-25 Streamable HTTP transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports) with a bounded POST exchange. It negotiates the exact protocol and server identity, sends the initialized notification, then reads up to 16 pages and 256 tools. JSON and finite SSE replies are supported. Each response is limited to 256 KiB and the full probe to 25 seconds. There are no tool calls, subprocesses, redirects, automatic credential discovery or server-initiated requests. The desktop's HTTP/HTTPS platform setting is independent of this credential-bearing HTTPS route.

1. Prepare the token-free service route below. Follow the [OpenBao import and certificate binding procedure](../private/README.md#服务型-mcp-凭据) for the installer and each gateway. Keep the generated projection with its matching local certificate and key in an owner-only directory. Set `credential_file` to that projection's absolute path. A service route with a raw `token` field is rejected. Authorize a DNS hostname with a fixed path and no query. Use a PEM trust bundle in `ca` for a private CA, or null for bundled roots. An empty `private_addresses` list permits no private IPs. Add only reviewed exact addresses for a private service. Keep the endpoint and credential together under operator control. Change the secret version on rotation.

```json
{
  "organization_id": "<organization UUID>",
  "project_id": "<project UUID>",
  "endpoint_ref": "<endpoint UUID>",
  "secret_ref": "<credential UUID>",
  "secret_version": 1,
  "url": "https://reports.example.invalid/mcp",
  "private_addresses": [],
  "ca": null
}
```

2. Prepare a private inspection file with the expected server identity and optional project skill pins in the [same format as the skill installer](#install-and-pin-hermes-instruction-skills). Every dependency must already exist in this project at installation time.

```json
{
  "name": "reports",
  "version": "1.0.0",
  "credential_file": "/absolute/private/reports-credential.json",
  "skills": []
}
```

3. Inspect the service. Review the intended tools against the trusted service release. In a copy of the inspection file, add the exact `route_sha256` and a `tools` array containing only the approved name and SHA-256 pairs from the preview (1–32 distinct tools). Each digest covers the entire descriptor, recursively sorting object keys and preserving array order. The route digest covers the projection metadata excluding the bearer value. No endpoint URL, certificate, session header, raw description or key is stored in the catalog.

```sh
node deploy/workbench/bootstrap.mjs "$PRIVATE" mcp inspect "$ORG_ID" "$PROJECT_ID" "$PRIVATE/inspect.json"
node deploy/workbench/bootstrap.mjs "$PRIVATE" mcp install "$ORG_ID" "$PROJECT_ID" "$PRIVATE/approved.json"
```

4. Installation repeats discovery before any database write. Changed routes, version mismatches, missing pins or changed tool descriptors require a fresh review. An identical request returns the original installation and verification timestamp. To permanently withdraw this installation, use its ID. Revocation preserves the record and blocks reinstalling that exact manifest. Revoke the upstream credential separately if needed.

```sh
node deploy/workbench/bootstrap.mjs "$PRIVATE" mcp revoke "$ORG_ID" "$PROJECT_ID" "$INSTALLATION_ID"
```

### Rotate one project MCP credential version

Apply the release schema through migration 123. Discovery and installation now check the project version before dispatching each protocol message. Even the preview command needs access to the site's migrator database.

1. Provision a new version of the credential and preserve the previous version during migration. Inspect, approve and install the replacement tool set. Keep the original route projection available for pending OAuth cleanup.
2. In **项目部署管理 → MCP 服务与工具**, match the version, installation ID, tool descriptors and required scopes with the new deployment option. Publish the replacement and confirm the new workspace is bound. Members using OAuth must consent to the new installation.
3. On the old installation choose **查看凭据版本 … 的影响范围**. Review the counts across the entire project. A single installation may already be retired while another installation still uses its credential. Confirming withdrawal permanently disables all installations, combinations and templates linked to that credential version. This may interrupt active tasks. If the bindings have changed, inspect them again. A lost receipt can be retried with the original operation ID.
4. Withdrawal invalidates member grants locally and queues their cleanup. Leave the old projection available until cleanup completes. Retire the service credential with its provider separately. Previously dispatched calls may still complete. A replacement version and credentials in other projects retain their own authorization.

### Bind MCP tools to a managed Hermes VM

Apply the schema through migration 131. Upgrade the control plane, model gateway, preparer, connector, guest and desktop together. Rebuild the Hermes image and VM base with the MCP launcher. Only register `mcp_tools` as supported on the verified Hermes `workspace_vm` release with passing evidence. Dedicated connectors have no broker for this operation.

1. Install one reviewed tool set per intended grant. Each set is a direct authorization for all members who can execute the deployment. Use a narrowly scoped service credential. Exclude tools that require individual consent, per-call review or user OAuth until those workflows are in place. To narrow a tool set, register a separate installation containing just the approved tools.
2. In the private gateway profile set `mcpDirectory` to an absolute directory readable by the gateway identity. Place the service route and grant generated for this gateway certificate in `<secret_ref>.<secret_version>.json`. Use a private regular file owned by that identity with mode 0600. Never mount it in the VM. Apply the profile to every eligible gateway and restart those gateway processes before provisioning. A gateway without this setting denies MCP requests.
3. Use a fresh configuration option ID and an explicit tool policy. Add the following `mcp` field. Copy the installation ID, manifest digest, service name, version and **ordered** tool names from each receipt. Include all referenced skill pins in the option's `skills` list. Use one to four distinct installations. The example contains placeholders.

```json
{
  "mcp": [
    {
      "installation_id": "<installation UUID>",
      "manifest_sha256": "<64 lowercase hexadecimal characters>",
      "name": "reports",
      "version": "1.0.0",
      "tools": ["lookup"]
    }
  ]
}
```

4. Approve the combination for the deployment. In **项目部署管理**, check the services, installation IDs and tools in the draft. Run the model check, publish, then prepare the new member workspace. Check the session's mandatory capabilities before submitting. A task such as “请用 reports 的 lookup 工具查询我指定的报告” lets Hermes discover the service, inspect its input schema and invoke the tool. Each operation consumes one tool step. Allow enough steps for all three.
5. Revoke a compromised installation with the operator command above. New calls check the grant before dispatch. A revocation cannot undo work already received by a remote service. Publish a new option without that installation or with its reviewed replacement. Older Runs keep their original configuration and grant records.

The gateway handles only the approved tool descriptor and bounded JSON input. Results are limited to 64 KiB of JSON containing text or structured data. No upstream resources or protocol metadata are forwarded. Treat an unconfirmed call as potentially applied. Check the remote system before repeating it. See [gateway behavior](runner-api.md#managed-mcp-dispatch).

### Member OAuth for managed MCP tools (development)

Apply migrations through 131 and upgrade all gateways, workbench replicas and desktops before enabling member grants. This profile is implemented and awaits consolidated validation with real providers. Project service credentials use a separate certificate binding. An earlier development-only personal manifest without a revocation endpoint needs a new installation and deployment revision.

For a pre-registered public OAuth client, add the following property and a temporary top-level `token` to the token-free route above for inspection. This discovery bearer must be limited to tool discovery. Omit the top-level `token` entirely from the runtime projection for personal installations. The gateway rejects a personal projection carrying a service bearer. Keep the service-only `grant` field out of personal projections.

```json
{
  "oauth": {
    "client_id": "harniqo",
    "authorization_endpoint": "https://auth.example.invalid/authorize",
    "token_endpoint": "https://auth.example.invalid/token",
    "revocation_endpoint": "https://auth.example.invalid/revoke",
    "scopes": ["reports.read"],
    "private_addresses": [],
    "ca": null
  }
}
```

The endpoints must share an HTTPS origin. The token request binds the [MCP resource](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization) to the approved tool URL. This profile requires a refresh token and an explicit lifetime over 30 seconds. Any returned scope set must match the approved set. A [refresh response](https://www.rfc-editor.org/rfc/rfc6749#section-6) may rotate the refresh token.

Project a separate private `openbao.json` in the gateway's `mcpDirectory`. Use an HTTPS `origin` without trailing slash, an independently rotated [OpenBao client token](https://openbao.org/api-docs/) in `token`, exact `private_addresses` and a PEM trust bundle or null in `ca`. Keep the same ownership and mode as the gateway credential. Limit gateway policies to read and update for authorized project paths on the [KV v2](https://openbao.org/docs/secrets/kv/kv-v2/) mount at `secret/data/harniqo/mcp/<org>/<project>/<member>/<deployment-revision>/<installation>/<grant>`. Use a dedicated KV v2 mount with a single retained version. Confirm old versions are purged before enabling the profile. The cleanup job overwrites the latest value with a tombstone and cannot remove provider backups or pre-existing historical KV versions.

On each API replica set `HARNIQO_MCP_CONSENT_DIRECTORY` to a private absolute directory. Provide a token-free copy of the same `<secret_ref>.<secret_version>.json` projection and a separate `openbao.json` for the API identity with create, read and update on the authorized paths. Files must be owned by the service user, mode 0600, with no links. Retain retired projections until all their cleanup records are cleared. Credentials never belong in deployment manifests.

Register the native client's [loopback redirects](https://www.rfc-editor.org/rfc/rfc8252#section-7.3) for `http://127.0.0.1:<port>/oauth/mcp/<installation_id>`. Use ports 10078 through 10082 for providers requiring explicit port entries. The listener runs on the desktop only. The provider must support S256, public client code exchange, and [token revocation](https://www.rfc-editor.org/rfc/rfc7009). The current profile expects the authorization origin as issuer when the callback includes `iss`. The desktop uses HTTP or HTTPS for platform discovery, then the authenticated HTTPS business origin for consent.

If **本次任务必需能力** shows **MCP 工具（部署已禁用）**, check the deployment's pinned installations and credential versions. A member cannot restore a withdrawn installation by signing in again. Select another deployment or publish a verified replacement. The desktop retains the draft and attachments during a capability refresh. Existing active grants remain revocable even when another required installation is unavailable.

For an available tool requiring consent, select **授权此工具**, confirm the service and scopes, then authorize in the system browser. The client refreshes permissions while retaining the draft and attachments. Submission requires a separate click. Use **撤销个人授权** to disconnect. A pending cleanup receipt means the local grant is already disabled. Workbench replicas lease cleanup jobs every 15 seconds and retry failed jobs after one minute. Removing submit rights or revoking the installation also schedules cleanup. Monitor the count of overdue `harniqo.mcp_consent_tickets` with non-null `cleanup_after` as the database operator. Repeated failures require checking the retained projection, provider and KV permissions.

Each Run records its initial grant IDs. A later grant cannot replace one of those IDs. The gateway claims each refresh using a version-checked write before contacting the issuer. Concurrent losers fail closed. If the exchange or final write cannot be confirmed, the claim remains unusable and the member must authorize again. Local revocation blocks further dispatch, but does not cancel an already dispatched operation or erase the issuer's copy.
## Evaluation datasets

Apply `084-datasets.sql` before upgrading the API. It adds append-only project versions, material and publication receipts. Back up and restore the three tables together. Raw dataset documents contain inputs and expected answers. Restrict backups and do not log request bodies. The project directory uses existing read, submit and deployment management grants. Publishing requires project read and deployment management. Running an experiment requires a separate submit grant.

The desktop entry is **Harness 工作台 → 批量评测 · 任务集**. A maintainer can load the [20 original MIT tasks](../../apps/desktop/src/renderer/dataset-starter.json) or select a UTF-8 JSON file. The app keeps the import local until preview, then sends the document to the selected project for validation. Verify rights and confidentiality before publication. No included task depends on a third-party benchmark. See the [import format and visibility rules](../../packages/contracts/README.md#任务集导入与发布).
## Experiment planning

Apply `085-experiments.sql` after the dataset migration. Each confirmation inserts one immutable project manifest. A transaction trigger creates exactly the planned Trial rows, including incompatible entries. Retain both tables together with their dataset and deployment versions. The control role cannot update plans or insert extra Trials.

Open **批量评测 · 任务集与实验** and select a published dataset version. Submitting members select personal deployments, repetitions, purpose, concurrency, run and optional monetary limits. Review compatibility and costs before saving. Saved manifests are visible under **查看项目实验**. Confirmation only persists the reviewed plan. It does not admit a Run or reserve capacity. See [manifest semantics](../../packages/contracts/README.md#实验清单与计划试验).
## Trial execution

Before applying `090-harbor.sql` in a migration transaction, stop new experiment admissions and drain existing Trial Runs on 089. Keep the native workers available until those Runs are terminal. Upgrade the API and workers together before resuming. Include `harniqo.harbor_exchanges` in the same backups as Runs and reservations. Never rewind a dispatch timestamp to retry.

Install the pinned [Harbor executor](../../apps/runner/evaluation/README.md) alongside the control-plane source on every batch-enabled API replica. Preserve the relative `apps/runner/evaluation` path. On Linux x86_64 with CPython 3.12, run the following from the repository root with a service-owned runtime directory.

```sh
uv venv --python 3.12 /opt/harniqo/harbor
uv pip sync --python /opt/harniqo/harbor/bin/python --only-binary :all: --require-hashes apps/runner/evaluation/requirements.lock
uv pip check --python /opt/harniqo/harbor/bin/python
install -d -m 700 /var/lib/harniqo/harbor
```

Set `HARNIQO_HARBOR_PYTHON=/opt/harniqo/harbor/bin/python` and `HARNIQO_HARBOR_SCRATCH=/var/lib/harniqo/harbor` in the API service environment. Keep Python packages read-only for the service and its private scratch writable. Startup checks imports and the pinned version. Omitting both settings disables new experiment starts and resumes on that replica with HTTP 503. Other workbench features remain available. Allow for up to four Python processes per replica. Pending claims can recover after 30 seconds. A native writer with uncertain state remains under the existing reconciliation and budget rules.

Drain old control-plane replicas before applying `086-trial-execution.sql`. This migration shares the comparison workspace pool with experiments. Upgrade all API replicas before starting an experiment. Keep the command and Trial job tables with their plans, Run history, input objects and budget ledgers on backup and restore. Never clear an execution link or reset a workspace to retry a request.

In **查看项目实验**, open the saved plan. Its author with project submit permission can select **启动实验** and confirm the eligible count. Each Trial requires an independent managed workspace, a fresh dedicated slot registered with `add-comparison-worker`, or a [separate plugin service](plugins.md#插件参与对比与实验) registered with `add-plugin-worker`. Attachment tasks also need the configured object store. A missing dedicated slot reports `ISOLATED_WORKSPACE_UNAVAILABLE` and yields to other ready Trials. Check the per-Trial state and Run identifier in the plan. **暂停派发** stops new admissions. **取消实验** cancels pending Trials and requests stops for admitted Runs. Reopen the plan after reconnecting to read the current state.

For retries and verification charges see the usage sections below. Consolidated recovery qualification remains pending. Do not treat an execution success as a verified score.

## Shared model service capacity

Apply `087-provider-concurrency.sql` after 086. The migrator can group endpoint UUIDs that share an upstream account, across organizations and projects. Bind each endpoint to at most one pool and use distinct references for independent accounts. Only register server-owned identifiers. Keep URLs, credentials and business data out of this file.

```json
{
  "pool_id": "01000000-0000-4000-8000-000000000001",
  "expected_revision": 0,
  "concurrent_limit": 8,
  "interactive_reserve": 2,
  "endpoint_refs": [
    "01000000-0000-4000-8000-000000000002",
    "01000000-0000-4000-8000-000000000003"
  ]
}
```

```sh
node deploy/workbench/bootstrap.mjs "$PRIVATE_DIRECTORY" provider-pool /absolute/private/workbench/pool.json
```

Use the real endpoint references from approved deployment options or pinned dedicated profiles. The example allows eight active Runs, of which at most six can be experiment Trials. Interactive runs and single-task comparisons can use any available slot. This controls concurrent Runs. Token and request rates depend on the upstream. Unmapped endpoints and legacy services without a pinned endpoint retain the existing organization and project limits. Configure every shared account before onboarding traffic.

The command replaces the full endpoint set and returns the new revision. Use 0 for creation, then supply the last returned revision for changes. An exact retry returns the original receipt. An empty endpoint set detaches the pool. Review affected routes before detaching or moving a reference. Existing active reservations count under the current mapping. Lowering a limit blocks additional admissions until usage drops. It never stops an existing Run. A stop request, lease expiry or an unknown execution outcome keeps the slot until the original reservation is finalized.

Trials rotate among eligible organizations, then projects, then experiments using their latest persisted dispatch times. The desktop lists the current constraint and can filter the matrix to waiting items. The scheduler skips saturated candidates and rechecks capacity inside the shared admission transaction. Migration 135 skips experiments locked by another dispatcher or a pending command. It preserves their last turn and rechecks eligibility after acquiring the experiment lock. Provider membership and other tenants' utilization stay private.

### Trial retries

Drain Runner claims and apply `088-trial-retries.sql` after 087 before upgrading the control plane and desktop. This migration rebuilds the Attempt primary key and keeps the original Run and workspace writer fences. The new progress field requires a matching desktop before enabling retries. Do not roll back to a single-Attempt schema after a retry.

An experiment may opt in to one remote Runner retry before dispatch. A VM requires the Broker's signed `libvirt_absent_without_dispatch` proof. A non-VM assignment must expire without ever receiving start authority. Expiry after authorization still requires reconciliation. A cancellation or prior gateway activity prevents retry. Pausing stops new Trial admission while admitted Runs retain their original reservation and continue. Inspect both environment allocations under the same Run in usage. The existing per-Run hold is not a final invoice.

### Experiment usage

Apply `089-experiment-usage.sql` after 088. The desktop reads the author's execution costs on demand. Operators continue using the existing [project settlement and adjustment commands](#project-spending-and-reconciliation). Submit all released attempts in a single statement, including the first attempt after a retry. Adjustments replace the current bill in reports while preserving prior evidence. Missing or partial bills never clear a hold.

Each page carries a new timestamp and whole-experiment totals. Use the latest summary once, never sum summaries across pages. Prices come from frozen rate snapshots, grouped by currency, and estimates disappear when the corresponding Run settles. The execution ledger excludes storage. The independent grading ledger appears beside it. Use the combined totals once.

### Experiment reports

Pause experiment admission and job updates while applying `102-experiment-report.sql` after 101. Deploy the control plane with the workspace runtime dependency `@harniqo/client`. Queue timestamps for earlier jobs stay unknown. The immutable first enqueue time for new jobs is independent of retry deadlines.

Only the experiment author with current project read access can request a report. The report reads execution and billing together. It then checks required artifact bytes outside the database transaction with at most four simultaneous reads per request and a shared 12-second object read deadline. Check store connectivity and credentials when delivery is unconfirmed. Refresh the report after recovery or late invoices. Live run details and paged bills can be newer than the report. See the [report semantics](../../packages/contracts/README.md#实验报告).

### Verification billing

Pause experiment admission, grading and invoice import during the upgrade. Apply `100-grading-policy.sql` and `101-verification-spend.sql` after 099. Upgrade the control plane, operator commands and desktop together. Include `verification_spend_holds` and `verification_spend_statements` in the same backup and restore as project accounts, Run statements, Trials, grading and evidence. Previously admitted unpriced grades stay unpriced. Never apply new rates retroactively.

For a project using monetary admission, publish a new policy revision with `per_verification_hold` before previewing a new experiment. Cover a single grading environment and the potential Judge request including outstanding provider charges. Recreate older monetary plans under the new terms before further admission. Projects without monetary policies can still run experiments without a monetary cap. Usage remains visible with unknown charges.

A successful Run binds each grading hold to its own verification ID. An undispatched native retry does not allocate another hold. An unsuccessful final Run or a verified grading stop without dispatch releases unused grading holds. All other grading attempts retain their holds until the operator confirms the full cost, including failed attempts. Keep unresolved leases and unknown charges pending. Only use zero for a confirmed zero. Do not include verification charges in the Run invoice.

Use these private queries as migration owner. Bind the organization UUID to $1 and the project UUID to $2 in the itemized query. Group organization balances by currency. Project balances already include both execution and grading.

```sql
SELECT h.verification_id, h.run_id, h.judge, h.state, v.currency, v.per_verification_hold, h.settlement_id
FROM harniqo.verification_spend_holds h
JOIN harniqo.project_spend_revisions v USING (revision_id)
WHERE v.organization_id=$1 AND v.project_id=$2 AND h.state IN ('reserved','awaiting_bill','settled');

SELECT currency, sum(held) AS held, sum(settled) AS settled, sum(awaiting_bills) AS awaiting
FROM harniqo.project_spend_accounts WHERE organization_id=$1 GROUP BY currency;
```

For `awaiting_bill`, store the supporting invoice privately and pass its SHA-256. The digest identifies the invoice, separate from the grading evidence digest. Set `model` to `"0"` for an objective verifier. Use decimal strings and the original currency.

```json
{
  "organization_id": "<organization UUID>",
  "project_id": "<project UUID>",
  "verification_id": "<verification UUID>",
  "settlement_id": "<new statement UUID>",
  "currency": "CNY",
  "evidence_sha256": "<64 lowercase hex digits>",
  "model": "0.2",
  "environment": "0.01"
}
```

```sh
node deploy/workbench/bootstrap.mjs "$PRIVATE" spend-budget settle-verification "$PRIVATE/grade.json"
node deploy/workbench/bootstrap.mjs "$PRIVATE" spend-budget adjust-verification "$PRIVATE/grade-correction.json"
```

Retry a lost acknowledgment with identical values. To correct an invoice, include the current `previous_settlement_id`, a fresh `settlement_id`, updated evidence and the full replacement amounts. Corrections preserve earlier evidence and can put the project or experiment over its limit.

### Independent grading

Pause grading settlement and experiment admission during the upgrade. Apply 099 in a transaction. It backfills one archive per finished grading lease using the original attempts, scores, leases, Trials, pinned manifests and verifier revisions. Investigate missing or mismatched source records before retrying a failed migration. Open leases receive an archive at settlement. Restore the original archive text and digest together. Reformatting JSON can change its SHA-256. The digest checks file integrity and does not authenticate a signer.

Apply `091-verification.sql`, `092-verification-leases.sql`, `093-verification-recovery.sql`, `094-document-verification.sql`, `095-code-verification.sql`, `096-browser-verification.sql`, `097-judge-verification.sql`, `098-trial-reviews.sql` and `099-verification-archives.sql` together after 090 with experiment admission paused. Back up grading versions, attempts, slots, leases, results, `trial_reviews` and `verification_archives` together with experiment manifests, run prompts, outputs and candidate assets. Review records bind the original evidence digest. Restore these rows together to retain a readable review history. Existing unpinned plans do not acquire a new scoring rule. Provision `documents` slots for CSV and Office tasks, `code` slots for Python I/O tests and `browser` slots for offline action replay before starting these experiments. For model grading, provision a dedicated `judge` slot per assessed reply and configure the project Judge route on its Supervisor. The optional Judge needs a separate slot in addition to the objective verifier. Each profile claims its own immutable program revision. Upgrade desktop clients before resuming experiments so they recognize per-Trial verification progress.

The [grading API](../../packages/contracts/README.md#独立评分接口) requires a separate enrolled Runner pool, dedicated Broker key and single-use workspace and resource IDs. Only the trusted provisioning operator can bind clean VM slots. Never share candidate disks or keys. Lease expiry does not prove the guest stopped. Keep unresolved resources reserved pending signed stop evidence. Follow the [dedicated grading VM procedure](../runner/grading.md) for provisioning, socket activation and recovery. Real isolation and capacity remain pending acceptance.
