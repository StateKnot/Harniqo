# Runtime catalog and submission policy

Prepare the verified release manifests and their private reports before upgrading. Drain submissions, apply the [workbench bootstrap](README.md) through migration 089 and import the exact installed profiles before reopening the service. An empty catalog permits browsing but prevents publishing configurations and accepting new Runs. The migration preserves history and does not infer capabilities from a deployment name.

## Register evidence

Run as the operator with the pinned Node runtime and the private bootstrap directory containing `migrator.database-url`. Use absolute paths, owner-only directories and regular, single-link files with mode 0600.

1. Build a UTF-8 JSON [RuntimeRelease](../../packages/contracts/schemas/contract.schema.json) manifest (maximum 48 KiB). Give each declaration its own UUID. Match the Harness and Adapter release IDs and image digest to the installed option. Keep the stage, integration mode, execution profile, stop guarantee and all 13 feature entries explicit. Only include metadata safe to show to all authenticated users. Never put credentials, private hostnames, signed links or raw output in the manifest.
2. For each evidence UUID place the original UTF-8 report in `<uuid>.json` beside the manifest (maximum 1 MiB). The JSON object must include `subject` equal to the manifest excluding exactly `features`, `evidence` and `stage`, plus `suite`, UTC `tested_at`, ordered `passed` feature names and `result` equal to `passed`. Record the same suite, timestamp and passed list in the evidence entry along with the lowercase SHA-256 of the complete file bytes, including the final newline if present. Keep reports in private storage for review.
3. Reference at least one matching successful report for each supported feature. Use empty references for unknown or unsupported features. The operator is responsible for the origin and validity of these tests. Import checks the scope, references, timestamp and digest. Test fixtures have no standing as production evidence.
4. A stable declaration requires creation, history, reliable stop, artifacts, identity attribution and model configuration. Preview permits a smaller set. Incompatible releases are visible for diagnosis. Execution additionally requires a matching installed integration. Managed Hermes and [dedicated pre-bound OpenClaw](openclaw.md) have separate execution paths. OpenClaw requires the pinned 2026.10.8 release. The managed publisher still provisions Hermes only.

```sh
private=/absolute/private/workbench
node deploy/workbench/bootstrap.mjs "$private" runtime import "$private/catalog/release.json"
```

Reimporting an identical active declaration is safe. Changed declarations need a new ID. To supersede a declaration for the same version, mode and profile, drain new work, retire its ID with `runtime retire "$release"`, then import the replacement. Keep old reports. Retirement preserves existing Run references and prevents new admissions under that declaration.

## Check a managed version change

While the job is paused in `awaiting_data`, use the private migrator on the deployment host. Read the job ID from the current rollout. Obtain the exact `subject` object for this pair of active managed releases.

```sh
node deploy/workbench/bootstrap.mjs "$private" runtime inspect-rollout "$org" "$project" "$deployment" "$job"
```

Run independent qualification on isolated copies of the affected data. Check reads in both directions, workspace ownership, session history and artifact access. Only use this path for identical storage formats. Keep the original UTF-8 JSON report in an absolute, owner-only regular file of at most 1 MiB. Require all of the following fields.

- `subject` exactly as returned, including both catalog IDs, the job, the deployment revisions and the platform epoch
- `suite` equal to `harniqo.runtime-data-compatibility.v1` and `result` equal to `passed`
- `tested_at` as UTC with milliseconds and trailing Z, after entering the data check and no later than import
- `source_format_sha256` and `target_format_sha256` as matching lowercase hex SHA-256 digests of independently measured storage format descriptors
- `passed` equal to `["source_to_target","target_to_source","workspace_ownership","session_history","artifact_read"]` in order

Obtain the SHA-256 of the complete file from the trusted qualification run. The operator verifies its provenance. Import validates the report and records its digest. It cannot establish that the tests ran, perform a migration or attest to a backup.

```sh
node deploy/workbench/bootstrap.mjs "$private" runtime verify-compatible "$org" "$project" "$deployment" "$job" "$report" "$sha256"
```

An identical retry returns the saved receipt while waiting. Refresh the desktop and recheck the draft model if needed. Publication rechecks both catalog IDs. If a release was replaced, cancel the unpublished job, start a fresh one and qualify the new pair. For different formats keep admission paused until a matching backup and migration or restore procedure is available.

## Back up offline workspace exports

Use this step to preserve a source revision before incompatible changes. Keep the job in `awaiting_data` and leave old workspaces intact. Run on the deployment host with the private migrator. Obtain the plan before taking snapshots.

```sh
(umask 077 && set -C && node deploy/workbench/bootstrap.mjs "$private" runtime plan-backup "$org" "$project" "$deployment" "$job" > "$planfile")
```

The returned `plan` includes the version check subject and the source revision's session ownership, workspace, input snapshot, runtime and preparation identifiers. Preserve the order of the sessions. Include branches and disabled sessions. Previously replaced revisions retain their own storage. A missing runtime binding blocks planning.

For dedicated and workspace VM managed Hermes use the [offline export command](managed-host.md#export-a-drained-revision). Transfer the complete private plan file to the host and the resulting private directory back to the migrator over the approved secure channel. Use the returned `export_sha256` as `sha256`. For the VM profile, verify application consistency on an isolated restored copy including native session state, HOME and workspace files. A drained API does not prove the absence of native writers. Do not copy live volumes, the broker configuration, tokens or boot secrets into a new instance. Native export and conversion are separate from the copy commands below.

Prepare a private export directory on encrypted storage. Provide one nonempty `<workspace_id>.bin` per distinct workspace and an `export.json` of at most 4 MiB containing these fields.

- `schema` equal to `harniqo.workspace-export.v1` and `consistency` equal to `application` on dedicated hosts or `filesystem` on managed VMs
- `plan` exactly as returned above and `format_sha256` for the native storage format descriptor
- `files` ordered by workspace UUID, each entry containing `workspace_id`, integer `bytes` and lowercase hex `sha256` of the entire export

Use the manifest digest from the trusted exporter, including any trailing newline. Source directories and destination parents must be canonical absolute paths owned by the operator with mode 0700. Use private regular files without links. Select new destination directories with sufficient free space.

```sh
node deploy/workbench/bootstrap.mjs "$private" rollout-data backup "$org" "$project" "$deployment" "$job" "$exports" "$backup" "$sha256"
node deploy/workbench/bootstrap.mjs "$private" rollout-data restore-copy "$org" "$project" "$deployment" "$job" "$backup" "$staging" "$sha256"
# For a Harniqo Hermes PAX archive, expand only into a new private staging tree.
node deploy/workbench/bootstrap.mjs "$private" rollout-data expand "$org" "$project" "$deployment" "$job" "$staging" "$trees" "$sha256"
```

Each operation re-reads the plan before and after streaming. It verifies every destination file and publishes the manifest last (`backup.json`, `restored.json` or `expanded.json`). Treat a failed invocation as incomplete and retry with a new directory. Preserve the original digest separately. The restore copy provides isolated input for conversion or a restore drill on the same job. Expansion verifies the native profile format and each archive digest before reconstructing `<workspace_id>/home` and `<workspace_id>/workspace`. Keep the old configuration and memory scope isolated until a matching converter has run. No copy operation authorizes publication, changes admission or installs data into a live runtime. A deployment with no source workspaces cannot produce a workspace backup.

## Qualify a managed Hermes transfer

Apply migration 077 and upgrade every preparer and its host scripts first. This path handles dedicated or managed VM Hermes HOME layout changes and restores pinned backups. Keep the job in `awaiting_data` and keep the old workspaces intact. Transfers between different profiles, other Harnesses and arbitrary database schema conversions are unsupported here. If a release needs a different procedure, leave the job paused.

1. For an upgrade take a new backup with the current plan. For a rollback preserve the current data separately and locate the original upgrade's immutable backup for the exact revision selected in history. Keep both backups. The previous upgrade must have published a revision and recorded its migration against that backup. A restore reinstates that snapshot and does not merge later edits.
2. Before advancing, provision spare slots for the new instances. On the destination preparer host create a private directory `<stateRoot>/transfers/<backup_sha256>/` containing the original `<workspace_id>.bin` files. Use mode 0700 on directories and 0600 on regular files, owned by the preparation account. Do not link the files, change names or copy the migrator credentials to the runner. Keep the staged archives until all affected preparations finish.
3. Use an independent, trusted qualification run against isolated copies and the exact releases. Verify restore, native startup, ownership, session history and artifacts. Keep its original private report and obtain its SHA-256 independently. Import checks the report, job and bytes of every backup archive. The operator is responsible for qualification provenance.

The report is an owner-only UTF-8 JSON object up to 1 MiB with these fields.

- `suite` equal to `harniqo.hermes-layout.v1`, `result` equal to `passed`, `tested_at` in UTC with milliseconds and trailing Z during this data check
- `subject` exactly from the current `runtime inspect-rollout` and `backup_sha256` equal to the SHA-256 of the complete original `backup.json`
- `source_format_sha256` and `target_format_sha256` computed separately with the [native format descriptor](managed-host.md#export-a-drained-revision) for each release
- `procedure` equal to `migration` on upgrade or `restore` when the job has a rollback revision
- `passed` equal to `["backup_restore","native_open","workspace_ownership","session_history","artifact_read"]` in order
- `moves` listing up to 32 disjoint top-level HOME relocations, each with `from` and `to` basenames. For example, `[{"from":"state.db","to":"sessions.db"}]` applies only if that exact change has been qualified for both releases. The host moves SQLite sidecars together. Restore requires an empty array. Never specify shell commands, nested paths or secrets.

```sh
node deploy/workbench/bootstrap.mjs "$private" rollout-data qualify "$org" "$project" "$deployment" "$job" "$backup" "$report" "$report_sha256"
```

Refresh the desktop, verify the draft model and advance the job. Each new primary workspace is staged separately for its original owner. Branch data remains with its own history. The entrypoint rebuilds model configuration from approved references. Workspace memory is rebound only after its old scope matches, and omitted if the target disables it. The host publishes the restored directories together, then acknowledges that exact preparation before binding. A missing archive, busy slot, conflicting destination or wrong receipt prevents readiness. Fix the staged files or capacity and retry the same preparation. A retry after publication preserves subsequent writes. Finish the rollout and resume admission only after all member instances are ready.

## Connect a provider-operated service

For OpenCode, follow the [provider-side enrollment steps](opencode.md#connect-an-existing-provider-operated-server). Use one dedicated, identity-bound connector per member. The provider manages the native service, isolation and execution fencing. Confirm its exact native version, Adapter and image against the evidence before registration. Configure the Worker with the preauthorized mTLS connector and the matching personal bootstrap profile. Keep credentials and endpoints in private operator configuration.

1. Seed a new personal deployment and Session with no Runs, VM route, managed configuration options or legacy link. Keep submissions paused until registration and readiness checks finish.
2. Import the verified release with `profile=external` and `integration_mode=external_native`. Use the catalog release UUID for `release` and the deployment revision UUID for `revision`.
3. After migration 149, stage the exact release before opening admission. The first registration returns `connection_pending: true` and leaves this deployment paused.

```sh
node deploy/workbench/bootstrap.mjs "$private" runtime stage-external "$org" "$project" "$session" "$revision" "$release"
```

In **部署与管理 → 项目部署管理**, a project manager selects **待接入**, verifies the release, deployment revision and assigned account, then chooses **确认接入**. The platform rechecks the pinned release, Worker heartbeat, member grant and capabilities. Only the assigned member can use **前往指令**. Send a separate Run to verify the upstream model.

An identical registration returns the current pin and pending state without changing admission. The existing operator command `connect-external` registers a fresh deployment directly and preserves its admission policy. It cannot activate a pending registration. A replacement needs a new deployment.

A manager can pause new Harniqo Runs and refresh the drain counts. The provider retains authority to provision, reconfigure, upgrade or shut down the service. Stopping a specific Run is subject to its own authorization and the connector's reported guarantee. Strong stop, VM memory and managed MCP tools are unavailable for this profile.

## Match deployments and set requirements

Published configurations resolve the exact release automatically. For a pre-bound legacy Session without a configuration snapshot, verify the actual installed Adapter, image and execution profile on the host first. Use the precise Session, deployment revision and catalog UUID. Repeat for each such Session. A retired link can be replaced for the same revision.

```sh
node deploy/workbench/bootstrap.mjs "$private" runtime link-legacy "$org" "$project" "$session" "$revision" "$release"
node deploy/workbench/bootstrap.mjs "$private" runtime require "$org" "$project" "$deployment" tool_approval strong_stop
```

The second example replaces the deployment's additional mandatory capabilities. Omit the feature arguments to clear only the additional policy. Valid names are `new_session`, `native_resume`, `tool_approval`, `clarification`, `files`, `strong_stop` and `usage`. New Runs always require session creation. A nonempty input snapshot requires file support and enabled file intake. Strong stop requires verified reliable stopping of the process tree or workspace VM. A logical turn stop is insufficient.

Check the desktop's **查看运行时目录** and the selected Session's **本次任务必需能力** before opening traffic. A missing declaration, unsupported requirement or unknown feature yields `422 CAPABILITY_UNSUPPORTED` before enqueue. Resolve the underlying evidence or deployment mismatch and refresh capabilities. With no applicable evidence, keep the affected deployment drained.

## Multi-Harness release matrix

Run the [shared qualification procedure](../../scripts/qualification/runtime-runs.md) on the exact installed releases. Use the same private evidence files as for registration, collected into one private directory. The following read-only operation queries every active registration in one database snapshot. It applies the installed admission function for the published version and image with file support enabled. Deployment-specific restrictions still apply when submitting a Run.

```sh
node deploy/workbench/bootstrap.mjs "$private" runtime matrix "$reports"
```

The result includes version IDs, profiles, integration modes, stop guarantees, blocked or unverified feature claims and missing fault cases. Missing, malformed and changed reports invalidate their own release. Inspect `eligible` per row and `minimum_distinct_met` for at least three different stable native Harnesses. Check `missing_targets`, every preview decision, external ownership and managed installation separately. The command succeeding only confirms the matrix was calculated. It cannot promote a release, grant admission or close acceptance.

For this matrix, the registration report must use `suite=harniqo.native.v1` and `environment=native`. Add a `cases` array to the report before computing its registration digest. Every entry has a distinct `name`, `result=passed` and a `trace_sha256` of the original private evidence. For a supported feature, include its exact feature name both in the report's `passed` array and in `cases`, and reference that report from the feature. Include the required fault cases in `cases`. Preserve failed trials independently and leave failing features unclaimed. The operator must review original traces and provenance before registering evidence. The matrix checks the registered report digest and case references, not physical execution. A component report, a delegated combination or a preview cannot supply a formal slot.

### Release support

The catalog matrix alone does not establish compatibility with a particular model. Reports containing a `support` binding return `source_required` in the legacy view. For M8-06 use `runtime matrix "$reports" "$COMMIT"` against the matching installed source revision. This filters evidence by the [pinned combinations](runtime-support.json) and groups observations by model and configuration within each release. Within a matching release, source, adapter, requested model and configuration, every native report must have a nonempty list of successful, uniquely named cases with trace digests. A failed case, invalid trace or unconfirmed or different served model makes that group unavailable_or_invalid even if another report passes. Other configurations are assessed independently. Component reports cannot contribute native cases or report digests. See the [release procedure](../../scripts/release/README.md#版本支持) before preparing public notes.

For [formal comparison checks](../../examples/evaluation/comparison/README.md), record `support.platform_configuration_sha256` in each native observation before registration. Verify the installed effective configuration against the frozen platform revision independently. This additional digest identifies the platform option, while `support.configuration_sha256` identifies the private effective configuration file. A missing or inconsistent link leaves that model/configuration group unavailable for this check.

### Model execution for comparison and batch qualification

Before registering a report for M5-06 or M6-08, record the following in `execution` on its `model_configuration` case. The case trace covers the complete request list and its correspondence with provider records. Include every invocation in that case, including tool continuations and retries. Keep all source records private.

| Field | Evidence |
| --- | --- |
| `endpoint_ref` | Frozen platform endpoint UUID, independently mapped to the approved endpoint |
| `parameters_sha256` | Frozen platform candidate pin, including its scoped runtime-default identifier when used |
| `effective_parameters_sha256` | SHA-256 of the expected inference settings with provider and runtime defaults resolved, using the same canonical bytes on both sides |
| `calls` | Nonempty array of upstream observations. Each has `served_model`, `endpoint_ref`, `effective_parameters_sha256` from the independently reviewed serving record and a distinct `trace_sha256` for that call. |

Use lowercase hexadecimal SHA-256. Never derive an observed value from the plan, a route alias or the echoed response label. An opaque runtime-default pin cannot establish the effective settings. Review the set of calls, provider mapping and canonicalization against the original records. The matrix checks internal consistency and cannot authenticate the provider or discover omissions from a submitted trace.

Conflicting observations invalidate the group. A legacy model case without `execution` retains version-only scope even alongside newer cases. Fault-only reports need no synthetic calls. For a linked group the private matrix emits only three execution digests, including SHA-256 of the exact UTF-8 endpoint UUID. Both formal preflights compare the frozen endpoint and parameter pin with that reviewed group. These controls do not change ordinary desktop admission.

## Single-task comparison profiles (M5-01)

Managed deployments use the current published revision. The service derives conservative environment and network identifiers from the execution target and host pins. Runtime defaults are scoped to the adapter and image. When these differ, use an explicit configuration comparison.

For each pre-bound session, register its effective profile under the operator account after linking the exact release. Use a private JSON file owned by the operator (mode 0600, up to 16 KiB). Supply the model ID, non-secret endpoint UUID, effective resource limits, tool policy, memory policy and three lowercase SHA-256 digests of the effective environment, network policy and model parameters. Use the same canonical representation across installations. Exclude credentials and URLs. The operator must verify these facts against the installed service. If unknown, leave the session unregistered for comparisons.

```sh
node deploy/workbench/bootstrap.mjs "$private" runtime pin-comparison \
  "$org" "$project" "$session" "$configuration_revision" "$release" "$profile_file"
```

The exact fields are in `ComparisonProfile` in the [contract](../../packages/contracts/schemas/contract.schema.json). Repeating the same registration is safe. Changing an installed profile requires a new binding. A desktop cannot supply or replace a profile. This operation does not enable a disabled runtime or qualify a delegated integration as native.

## Comparison workspaces (M5-02)

For a managed deployment the comparison allocator requests a fresh preparation with unique session, workspace and runtime identifiers. A pre-bound service needs an unused dedicated instance for each comparison. Provision that service in its own private directory with a separate writable volume, native thread or session, and memory store. Reuse the root's **configuration**, deployment, execution target, budget policy, principal and release. Generate fresh session, workspace, input snapshot and runtime instance UUIDs. Use the dedicated provisioner's completed private seed and verify the effective profile against the root.

For an external plugin, follow [plugin comparison registration](plugins.md#插件参与对比与实验). It takes two private directories and checks both connector identities. It supports configuration comparisons and exploratory text trials. Baseline eligibility still requires a stable release.

For a dedicated native driver, register the new service with the following command **instead of** seeding it as an interactive deployment. This command reads the worker binding and leaves the memberships and budgets untouched.

```sh
node deploy/workbench/bootstrap.mjs "$private" runtime add-comparison-worker \
  "$root_session" "$release" "$profile_file" "$worker_private/seed.json"
```

Start the worker with the matching target, transport and private service configuration. The allocator only selects live bindings. Repeating registration of an identical slot does not free it. Ordinary Run submissions cannot use the slot, including before its first claim. Once allocated, retain its identity for audit and provision another clean instance for future comparisons. Database registration cannot establish physical host isolation. The operator must verify separate volumes, native identities and effective model settings before admitting the host.

Migration 080 adds the persistent comparison queue. Each API replica polls for eligible candidates, locking a comparison while admitting a candidate. Admission reuses the Run queue and its organization, project and spend reservations. Occupied concurrency slots defer admission. A failed reservation rolls back the Run and its queue entry. Pending work resumes after an API restart. Pending managed preparations expire after 30 minutes. Unused managed preparations go through the normal cleanup queue once their lease permits cleanup. Retain admitted Runs and their records for inspection.
Migration 081 enables project readers to reopen comparisons through the desktop comparison history, including members without a personal deployment. The comparison grants access to the saved prompt, input manifest, replies, selected event fields and artifact metadata for each admitted candidate. Keep private inputs out of shared comparisons. Downloads still require access to the original Run. Revoking project read access blocks subsequent requests. The event journal returns up to 24 non-text events per page and shows the retention watermark. The terminal reply survives event pruning. A live preview is limited to the last 4,096 characters of up to eight recent text events. The shared view lists up to 64 artifacts per Run and reports overflow.
Migration 082 adds the comparison metrics and project review history. Operators can annotate a queued or admitted candidate. A choice identifies an ended Run. Both actions append a task scope and reason to the comparison without changing deployment defaults. Project readers can read the history and measurements without gaining control of the execution. Use a new idempotency key for a new record. Retry a lost acknowledgement with the same body and key.

Comparison metrics and exports preserve a provider-reported token total even when separate input and output counts are unavailable. A missing counter remains unknown. A total alone cannot establish a split rate charge.

Waiting includes pre-admission preparation until the exclusive allocation. Startup spans allocation to the recorded Run start. Execution continues through input and approval waits until the Run ends. Active phases use the database observation time. Missing boundaries remain unknown. The tool counts cover retained observations, and human counts cover recorded approval decisions and submitted answers. Model and environment charges use the frozen rates and complete matching measurements until reconciliation. The current reconciled statement supersedes both estimates, including on cancelled and failed Runs. A hold is never a charge. Refresh the latest records to include late statements.

Migration 083 adds versioned project presets, comparison lineage and export receipts. Maintainers publish one candidate per preset version. Supply the previous version ID to publish a successor. A saved reference keeps its original version. Operators use their own sessions and inputs. A changed deployment or release requires a new matching preset or an unpinned preview.

Copying keeps the candidate deployments and rechecks current conditions before saving an idle comparison. A direct rerun checks the exact original snapshot and starts a separate comparison in the same transaction. Retry a lost response with the same request key. Both paths preserve the old results. Personal attachments still require input access.

Project readers can export a JSON summary of current run identities, states, measurements, review counts and content hashes. The server records issuance, actor and a digest of the database JSON representation in comparison_exports. This digest is independent of desktop file formatting. Issuance does not establish that the file was saved. The report excludes raw prompts, replies, attachment names, review text and endpoint configuration.
