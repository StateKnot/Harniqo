# Desktop engineering entry — M1-01

[Windows x64 MSIX](../../docs/operations/DESKTOP-WINDOWS.md), [native macOS packages and notarization](../../docs/operations/DESKTOP-MACOS.md) and [Ubuntu deb packaging and signed APT updates](../../docs/operations/DESKTOP-UBUNTU.md) are under development for M8-01.

The Electron/React desktop displays its build identity and lets the user test a
platform HTTP or HTTPS origin. A configured platform lets the user sign in in
the system browser and view the verified account in the current desktop session.
For HTTP discovery, enter the HTTPS issuer, public client ID and HTTPS workbench
address supplied separately by the platform administrator. Leaving the workbench
address blank signs in to the identity service only. Choose **退出并补充业务地址**
to return to the missing field. A saved HTTP login with no workbench address
can be completed this way and saved under a new name. Its original credentials
stay separate. HTTPS discovery uses the same HTTPS origin for the workbench.
After signing in to the workbench, choose a deployment,
send a prompt and continue in its Session. The workbench and task center use
the server's Harness identity for Hermes and [pre-bound OpenClaw](../../deploy/workbench/openclaw.md).
OpenClaw usage is scoped to a single turn. Incomplete measurements remain unknown.

## Switch platform environments

After signing in, open **保存当前环境**, enter a name in **本机环境名称** and choose **保存环境**.
The desktop saves the confirmed public connection fields under the current
OS user. Saving an environment does not enable remembered login. The optional
remembered login uses a separate encrypted record bound to the control plane,
business API, issuer, client ID and scopes.

Choose **切换环境** to close the current workbench. Escape cancels the
confirmation. Confirming discards unsent drafts and local file selections,
stops local subscribers and leaves accepted cloud work running. A remembered
login remains available after confirmation. **退出此客户端** clears that login.

Choose a saved entry or **连接新环境**, test the connection and sign in.
Saved HTTP environments reuse the previously confirmed HTTPS identity and API
fields. A changed issuer, client ID or scope binding requires fresh setup.
Use **移除环境** while disconnected to forget the selected entry and its local
login record. This does not revoke the remote session or delete cloud data.

## Select the command target

Each [organization has its own platform address](../../deploy/saas/README.md#多组织入口).
Use **切换环境** to change organizations. Team administration stays at the
organization level.

Choose **工作台项目** before selecting a deployment. On first load, the workbench
selects a single available project automatically. Use **加载更多项目** to extend the
list and check the project ID when names are missing or identical. A project
with no deployments still appears. Managers can open **项目部署管理** there.

If the current project disappears during an export, check the save status.
When **批量评测 · 任务集与实验** has no readable project, choose
**刷新并选择工作台项目** to reload the account's project list. Select another
project explicitly, then open **对比与评测** → **批量评测 · 任务集与实验** →
**查看项目实验**. This also works for a read-only project with no deployments.
The original export is never retried by switching projects.

On early 0.1 platforms the desktop filters the first 100 authorized deployments
by project and shows a notice. Upgrade the control plane if a deployment falls
outside that list. If the platform requires a newer desktop, the workbench
keeps the rejected command in the editor and shows the required version when
available. Copy the draft before quitting to upgrade. The client never
automatically resends a command after a version refusal.

The selected project determines chat targets, handoffs, task search, unread
counts and alerts, approvals, clarification requests, comparisons, evaluations
and deployment management. Finish or clear the command draft and attachments
before switching. Switching closes the old local subscriptions and leaves
accepted cloud runs running. To check a pending receipt, return to its project
and choose the deployment marked **待核对**.

## Send a command and follow the reply

After login, confirm **工作台项目** and **Harness 部署**, enter a task in
**文本指令** and select **下发指令**. Expand **当前会话** to check the exact
project and session IDs. **任务能力与额度** opens the requirements, tool grants,
admission state and budget for the selected deployment.

An accepted submission takes you to its Run. **继续对话** returns to the
composer for a successful turn when the deployment reports native resume
support. **返回输入框** makes no promise of native continuity. Neither action
sends anything. A follow-up appends to the current Session, even if you were
reading an earlier turn. Check **会话与执行身份** for the actual recovery mode.

If the deployment switches to a new session, the workbench clears the old
reply while fetching authorized history. Check the session ID before using
**将草稿和附件用于当前会话**. This keeps the draft in the editor. Only
**下发指令** sends it. Previous sessions in **运行历史** are read-only.
Choose **返回当前会话** to resume writing.

To ask a different Harness to review a completed reply, choose **选择交接目标**,
select a deployment in the same project and click **将回复填入摘要**.
Edit the text before reserving an unused session with **预留并打开交接**.
If you close the app, select that deployment and use **打开待发送交接**.
Review the draft and click **下发指令** to send it. Use **会话分支 → 打开交接**
to inspect the source and delivery status later. A text plugin runs each
instruction independently. It receives no implicit conversation history.

To ask the same text plugin a follow-up, select a successful reply from
the current session and click **引用这条回复**. Edit the quoted text and
write your new question in **文本指令**. Expand **查看将发送的完整文本**
to check the combined message, then click **下发指令**. The plugin receives
one new text request. **移除引用** keeps your question. The source reply
stays unchanged.

Use **任务与审批** for task search, tool approvals and questions, **对比与评测**
for comparisons and experiments, and **部署与管理** for deployments, team and
runtime information. **指令** returns to the target selectors.

### Connect a registered external Harness

After an operator [stages the deployment](../../deploy/workbench/runtime-catalog.md), open
**部署与管理 → 项目部署管理**, select the row marked **待接入** and check the
assigned account, release, adapter and readiness. A project manager can click
**确认接入** to allow new work. This does not submit a Run. When the binding
belongs to your account, choose **前往指令**, check the selected deployment,
type a task and click **下发指令**. The reply and status appear in the same
workspace. Text plugins run individual instructions with no implicit history.

## Recover a submission

If the desktop closes before it can read the Run, sign back in to the same
environment and account. Select the deployment marked **待核对** and choose
**查询上次提交**. The desktop checks the original Session even if a new
deployment revision has since been published. It opens the matching Run and
follows its progress without sending another command.

A missing receipt may be temporary. Use **再次查询** to check later. Choosing
**移除本机记录** requires confirmation and a fresh lookup. It leaves any cloud
work running, so sending the prompt again can still duplicate work.

The main process retains a private lookup cursor in the user's application
data directory until a matching Run is read or the user dismisses a missing
receipt. The cursor holds UUIDs and a scope digest. It contains no prompt,
attachment, access token or account name. The platform rechecks permissions
on lookup. A local storage failure blocks new submissions to the affected
deployment.

From the repository root, use the pinned Node.js/pnpm versions and install with
`pnpm install --frozen-lockfile`, then prepare Electron's native runtime and run:

```sh
pnpm --filter @harniqo/desktop exec install-electron
pnpm --filter @harniqo/desktop typecheck
pnpm --filter @harniqo/desktop test
pnpm --filter @harniqo/desktop build
pnpm --filter @harniqo/desktop start
pnpm --filter @harniqo/desktop smoke -- --receipt /absolute/path/source-smoke.json
pnpm --filter @harniqo/desktop package
pnpm --filter @harniqo/desktop smoke -- --packaged --receipt /absolute/path/package-smoke.json
```

Electron 45 provides `install-electron` explicitly rather than a postinstall lifecycle.
It uses the pinned package's built-in checksums; retain TLS and checksum validation.

Build uses local installed tooling and emits `dist/main/main.js`, a sandboxed
CommonJS preload, bundled local renderer assets and `dist/build-info.json`.
It does not start an HTTP development server. Node.js 24.22.1 is required.
`HARNIQO_SOURCE_SHA`, when supplied, must equal the actual checkout's Git commit.
Every build records the commit, whether Git sees uncommitted changes, and a
SHA-256 digest of source/lock/toolchain inputs. `dist/source-inputs.json` lists
the individual input hashes. CI refuses a dirty checkout. Build metadata contains
no generated timestamp. A commit identifier alone is not evidence of a clean
working tree; read `sourceDirty` together with `sourceInputHash`.

Packaging uses only the current native OS/architecture. It copies the compiled
application into a temporary staging directory, includes the project MIT license
and bundled React/react-dom/scheduler licenses, and retains Electron/Chromium's
upstream notices. `artifacts/package.json` records the native bundle directory,
application and executable paths and build identity. `appPath` points to the
actual `.app` on macOS and the application directory on Windows/Linux.
These unsigned internal bundles do not establish signed release or installation
support; M8 owns signing, installer/update channels and release verification.

Native smoke launches the real Electron process, mounts React, invokes the actual
preload, compares renderer/main/build identity, checks renderer `require` and
`process` absence and verifies sandbox/context isolation/Node settings. Packaged
smoke additionally requires `app.isPackaged === true`. The basic startup check times out after at most
35 seconds, returns nonzero on failure and writes a machine-readable receipt.
`--app /absolute/path/to/executable` can select an explicit native package;
its embedded identity must still equal the current build. Each run uses and
removes a caller-created private temporary profile, leaving ordinary app data
alone. A GUI session is required; use an actual native desktop or Xvfb on Linux.

For M2-05, M2-06 and M3-03, use a disposable project, a dedicated Hermes
deployment and a controlled model responder. Configure the smoke login,
`HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID` and `HARNIQO_SMOKE_HERMES_DRILL`.
Use one action per invocation with a fresh eight-digit lowercase hex suffix.
Omit other `HARNIQO_SMOKE_HARNESS_*` options. Only the two requirement checks
below stop before submission. The remaining drills submit real Runs.

- For AC-15, choose a dedicated Hermes deployment whose catalog lists tool
  approval as unknown or unsupported. Use `require-task-<suffix>` to check
  that selecting 工具审批 disables an otherwise enabled submit button.
  Then set the deployment's project requirement to `tool_approval` and use
  `require-project-<suffix>` to verify the locked selection. Require both
  warnings, an unchanged draft and zero submissions. At each step independently
  check the same session's Run API for 422 `CAPABILITY_UNSUPPORTED` with
  `required_capabilities` set to `["tool_approval"]` and `[]` respectively.
  Verify zero enqueues and native calls before restoring the fixture policy.

- `deny-<suffix>` and `allow-<suffix>` send `APPROVAL-hermes-<action>-<suffix>`.
  The responder must request a single text/plain `result.txt` containing
  `output-` followed by that prompt and a newline. After the tool result
  it must reply with `done-` followed by the original prompt.
  The probe checks the pending request digest. Confirm the exact action,
  Run and Attempt in the interactive terminal before expiry to exercise the
  enabled UI button. Keep the terminal transcript private. Check the ordered
  approval audit, actor and delivery independently. Expect zero artifacts
  on denial and one matching artifact on approval, even if both chats succeed.
  For approval the probe opens the native Save dialog. Choose a new file
  and compare its bytes with the original expected content and the receipt's
  `savedOutputSha256`. Check that a member outside this project cannot
  list the artifacts, download the file, or read a range of its bytes.
- `revoke-<suffix>` uses the same file request. Arrange for the isolated
  fixture to revoke the test member's approval permission between the click
  and authorization. Confirm only a denial attempt. Require the access
  denial notice and removal of the stale controls. Check HTTP 403, no
  decision delivery and zero files independently on the fixture.
- `cancel-<suffix>` requires a delayed first reply and an immediate reply to
  `APPROVAL-hermes-again-<suffix>`. Prefix replies with `done-` as above.
  The probe clicks Stop during execution, checks the cancellation notice
  and submits the follow-up once. Allow time for the native session lease
  to expire. Verify a single session, one stop and no reply on the cancelled Run.

For the AC-15 model mismatch check, use a dedicated controlled provider,
the smoke login, the explicit deployment ID and
`HARNIQO_SMOKE_MODEL_DRILL=<hermes|openclaw|opencode>-<suffix>` with a fresh
eight-digit lowercase hex suffix. Return `confirmed-<harness>-<suffix>` under
the configured model for `MODEL-<harness>-match-<suffix>`. For the second
turn, `MODEL-<harness>-mismatch-<suffix>`, report a different model in the
stream with `withheld-<harness>-<suffix>` as its content. Require two Run IDs,
a visible model-specific failure and no substituted reply, including during
streaming. Verify provider records, the same native session, terminal events,
empty failed output and reopened diagnosis separately. A scripted match does
not establish the model used for a live request.

For M4-07 file approval, use a disposable project with a dedicated file-enabled
deployment, the smoke login, its explicit deployment ID, and
`HARNIQO_SMOKE_APPROVAL_DRILL=<opencode|openclaw>-<allow|deny|expire|revoke>-<suffix>`.
Use a fresh eight-digit lowercase hex suffix. The controlled provider must
request a single write of `output-<prompt>\n` to the attempt's `result.txt`
and return `done-<prompt>` on continuation. The desktop verifies the action
digest before requesting a fresh terminal confirmation for this Run and
Attempt. For an allow case, select a new destination in the native Save
dialog and independently compare the bytes with the receipt. For denial,
check zero published artifacts. OpenCode ends the rejected turn as failed,
while OpenClaw continues with the tool error. Verify the decision audit,
tool receipt and workspace separately.

For `expire`, leave the request unanswered. The probe checks the same
attempt, digest, deadline, visible expiration and removal of both actions.
For `revoke`, withdraw the disposable approver's permission after the card
appears and before the service handles the operator-confirmed denial.
Require the access warning and disappearance of the card through expiry.
In both cases OpenClaw must continue and OpenCode must still be waiting
when the probe clicks Stop on that exact turn. Verify the server's expiry
event, absence of delivery and empty output independently. A probe timeout
cannot establish expiry.

For native Save checks on macOS, launch the isolated installation with
`--force-renderer-accessibility`. Inspect the **Harniqo** window's attached
**保存运行产物** sheet after confirming the exact pending action. The separate
panel window can have no accessible controls. Verify the folder and a fresh
filename in the sheet before pressing **保存**. Require both the installed
receipt and a byte-for-byte match on disk. A dialog timeout, a budget
rejection or an expired approval cannot count as a successful download.

For M4-07 on dedicated OpenCode or OpenClaw, set only the smoke login, the
deployment ID and `HARNIQO_SMOKE_STOP_DRILL` (`opencode-<suffix>` or
`openclaw-<suffix>`). Use the same controlled cancellation sequence, with
the named runtime in place of `hermes` in both prompts. The desktop checks the
selected deployment and runtime before each turn. Require the cancelled
state without the Hermes lease notice and an exact follow-up reply. Verify
the connector's matching writer exit and absence of late output separately.

For M3-02, use an isolated Octop file deployment and an unused, dedicated
OpenCode file deployment in the same project. Set the deployment ID to Octop
and `HARNIQO_SMOKE_STOP_DRILL` to `octop-<suffix>-to-<OpenCode deployment UUID>`.
Keep the first controlled Octop stream open until cancelled. Select the public
`examples/evaluation/comparison/orders.txt` at the file prompt. The drill
requires an explicit refusal of the next turn, opens the handoff selector,
reserves OpenCode with the source instruction, summary and selected file,
checks the draft and submits once. Require OpenCode to read the file before
returning `East=55,West=60`. Verify three Runs, two native executions, the
branch source, distinct sessions and workspaces, and the single upload in
the private evidence. Never use this drill on an existing user project.

### Installed handoff on an isolated site (M3-02)

Use an empty acceptance project with exactly two interactive deployments,
OpenClaw and a single-turn LangGraph plugin. Reserve three total Run
admissions in both the organization and the project before starting. The
source, handoff and quoted follow-up each consume one admission. Releasing a
concurrency slot does not restore the cumulative count. Check **项目运行额度**
and have the site operator check the organization balance as well.

Provision fresh workspaces and
use the normal browser login with an explicit issuer, public client ID and
HTTPS API on the platform host. The existing loopback fixtures and their
synthetic answers stay separate.

First submit `Return the sum of 17 and 7 as digits.` once to OpenClaw.
Confirm the saved Run and its displayed reply `24`. Set
`HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID` to that deployment. For each launch set
`HARNIQO_SMOKE_MIXED_DRILL` to
`site-<phase>:openclaw:plugin-langgraph:<pluginDeployment>:<run>:<digest>`.

| Phase | Run to pin | Expected action | New Runs |
|---|---|---|---:|
| `offer` | OpenClaw source | Select the unused target and reserve the edited summary | 0 |
| `accept` | OpenClaw source | Reopen the draft, confirm and send to LangGraph, expect `25` | 1 |
| `trace` | OpenClaw source | Inspect the sent branch and recover its target Run | 0 |
| `followup` | First LangGraph Run | Quote the displayed reply in a new text instruction, expect `50` | 1 |
| `reopen` | Second LangGraph Run | Confirm the rendered question, reply and Run ID | 0 |

Compute the digest as lowercase SHA-256 of the UTF-8 JSON string below.
Use the phase without the `site-` prefix. This protects against accidentally
reusing a confirmation on another site, action or Run. Normal project
permissions apply. After an interrupted submission, reconcile the original
Run before continuing. Each quoted instruction starts a new plugin turn.

```js
JSON.stringify([
  'site-handoff-v1', phase, loginOrigin, issuer, clientId, apiOrigin,
  nativeDeployment, pluginDeployment, run,
  'Return the sum of 17 and 7 as digits.',
  '24\n\nAdd 1 to the number above. Reply with digits only.',
  '【引用的回复】\n25\n\n【本次指令】\nDouble the quoted number. Reply with digits only.'
])
```

### Installed mixed experiment

For an M6-06 text-only experiment, use a dedicated project with a published
native deployment, an external plugin, one independent execution slot for
each and two grading slots. Use the installed executable, the smoke login
settings above and a private smoke profile. Set
`HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID` to the native deployment UUID.
Run each phase in its own process using `HARNIQO_SMOKE_MIXED_DRILL`.

1. `save:<native-harness>:<plugin-id>:<plugin-deployment-uuid>` selects the
   built-in **载入单题纯文本示例**, publishes it in an empty dataset catalog
   or reopens an identical v1, checks both pinned deployments and saves the
   plan. Keep the returned `probe.workbench.mixed.id`, `sha` and
   `approvalCount`. A text task can still require a deployment with tool
   approval enabled. The count must match the two preflight rows and the
   pinned capabilities. This check grants no tool approvals.
2. `start:<native-harness>:<plugin-id>:<plugin-deployment-uuid>:<id>:<sha>`
   first checks both entries in the visible **独立工作区** panel. The plugin
   needs at least one ready instance. The native side can also be provisioned
   on demand. **独立评分** must show at least two estimated text grading
   environments for the pinned revision. The drill stops before submission
   if either candidate lacks a workspace or the estimate is missing or too
   low (`HARNESS_MIXED_GRADING_UNAVAILABLE`). Otherwise it starts exactly
   that saved plan once and records both workspace readings and `graders`.
   This authorizes one Run per candidate. A Harness may need another model
   request inside the same Run after a tool returns. Count dispatches by
   Run and Attempt, and account for every model call separately.
   The preview does not reserve any resources.
   If the receipt is lost, inspect execution state before doing anything else.
3. After both primary archives are available, use
   `read:<native-harness>:<plugin-id>:<plugin-deployment-uuid>:<id>:<sha>`.
   This reopens the report, compares the side-by-side replies and grades
   with the two individual Trial records, then checks each archived output
   digest, score and the aggregate and per-candidate rates. The receipt
   records `compared: true` and omits reply text.
   Compare the returned IDs against both server receipts. A passing drill can
   include wrong answers when the independent grades correctly reject them.
   Keep the receipts private. Record separately which actual providers ran.

For a completed OpenClaw and LangGraph pair on the designated site, use
`site-audit:openclaw:plugin-langgraph:<plugin-deployment-uuid>:<id>:<sha>:<pin>`
in a new login process. Use the same site restrictions as the live handoff.
The final field binds the export to the saved experiment and its manifest.
Compute both pins below as lowercase SHA-256 of the UTF-8 JSON string.

```js
JSON.stringify(['site-audit-v1', loginOrigin, issuer, clientId, apiOrigin,
  nativeDeployment, pluginDeployment, id, sha])
```

Confirm the empty destination in the native picker. This reads the comparison
and both Trial details, then saves one report and the two original grades.
Check the returned rows against the server records before computing the next pin.
Use Trial order, including when both replies or verdicts are identical.

```js
JSON.stringify(['site-folder-v1', sha,
  rows.map(r => [r.grade, r.archive, r.output, r.passed])])
```

Launch the installed macOS or Linux client in another empty smoke profile
with only `HARNIQO_SMOKE=1`, `HARNIQO_SMOKE_EXPECT_PACKAGED=1`,
`HARNIQO_SMOKE_PROFILE` and `HARNIQO_SMOKE_LOCAL_PICKER=folder:<pin>`.
Select the exported directory in **打开对账文件夹**. For these two drills
the initial location is the profile’s `audit` directory if supplied.
The offline process checks the displayed manifest, grade IDs, file and
reply hashes, and both verdicts without login. Keep the exported files
outside the temporary profiles before removing them.

For the M6-06 attachment drill, use a fresh acceptance project with three pinned preview deployments,
available grading slots and an authorized model budget. Set the Hermes deployment
in `HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID` and set
`HARNIQO_SMOKE_COMPARISON_DRILL=orders-submit:<OpenClaw UUID>:<OpenCode UUID>`
once. This publishes the orders example and starts three real trials. Use
`orders-read` with the same IDs in a fresh profile to reopen the sole experiment.
Compare the experiment ID, manifest, replies, verification IDs and usage across
both receipts. Each launch checks the aggregate and per-candidate rates.
For M6-07, keep this dedicated project alive with a second set of unused
execution and grading slots. After the first report passes, run
`orders-rerun:<OpenClaw UUID>:<OpenCode UUID>:<experimentId>:<manifest>`
once with the source ID and SHA-256 from that receipt. This opens the sole
source, checks its identity, previews and saves a linked experiment and starts
three more trials. Keep the original receipt. With the same four arguments,
`orders-pair` reads the linked report and checks the history comparison
without starting work. Verify the two experiment IDs, manifests, trial IDs
and grading IDs are distinct and the pinned conditions agree.
Optionally set `HARNIQO_SMOKE_ORDER_SCREENSHOTS=1` to capture just the visible
tables as `orders-rates.png`, `orders-trials.png` and, for linked runs,
`orders-history.png` inside the private smoke
profile. Keep these files private and inspect them before removing the profile.

To check the native save panel, use a project with just the original completed
experiment. Replace `orders-rerun` with one of the following tags and keep its
four arguments. These checks reopen the pinned report without starting a run.

- `orders-export` opens four save panels. Cancel the first, then save the
  report, audit and third trial trace in the suggested private directory.
  Verify the files there before the temporary profile is removed.
- `orders-withdraw` expects the test author's access to be removed while
  the save panel is open. Confirm the save and verify that no file appears.
- `orders-reassign` also requires a second, empty, read-only project.
  While the panel is open, switch the disposable account's sole grant to
  that project. Confirm the save. The client checks the refusal, refreshes
  the workbench, explicitly selects the remaining project and checks that
  its experiment list is empty.

Restore the test account's original grants after each access change.
Use only a disposable account and isolated projects for these checks.

For an installed M4-07 input check, set `HARNIQO_SMOKE_HARNESS_INPUT` to
`orders.txt@<sha256>` using the digest from `examples/evaluation/comparison/tasks.json`.
Use a dedicated deployment with files enabled, an explicit deployment ID,
the file prompt and the exact expected reply. For a submission you can set
`HARNIQO_SMOKE_HARNESS_INPUT_DIRECTORY` to the absolute path of an existing
fixture directory. The native picker opens there, and you still select the
file and confirm the selection. Omit the directory when reopening a Run.
The probe checks the filename and frozen digest before
forwarding upload preparation. It then opens the Run's input panel and checks
the displayed digest and the UTF-8 preview against the fixture. Use small,
nonempty plain text fixtures without a BOM or newline conversion.

Reopen with the same input setting and expected reply, replacing the prompt
with `HARNIQO_SMOKE_HARNESS_RESTORE_RUN_ID`. Check the two receipts for the
same Run ID and `inputPreviewSha256`, with one submission then zero. Do not
mix this check with switching, approval, stop or follow-up options.

For M4-07, configure a login and the first `HARNIQO_SMOKE_HARNESS_DEPLOYMENT_ID`,
`HARNIQO_SMOKE_HARNESS_PROMPT` and `HARNIQO_SMOKE_HARNESS_EXPECT_REPLY`. Set
`HARNIQO_SMOKE_HARNESS_SWITCH` to a JSON array of one or two additional
`{deploymentId, prompt, expected}` objects. These are real, potentially billable
commands. Use distinct deployments in the same project. All must appear in the
selector before the first submission. This mode allows 400 seconds and cannot
be combined with same-session followup, early exit or history restoration.
Each successful run records its deployment ID. Check the corresponding session
and execution target on the server before accepting the result.

### Installed release smoke

Run from the matching checkout on each native target (macOS arm64 and x64,
Windows 11 x64, Ubuntu x64). Keep the trusted native job receipt and original
installer separate from the installed app. Choose a new private result path.
Use the installed executable inside /Applications/Harniqo.app on macOS, the
registered MSIX installation on Windows or /opt/harniqo-desktop on Ubuntu.

```sh
node apps/desktop/scripts/smoke.mjs --app "$EXECUTABLE" --release-receipt "$NATIVE_RECEIPT" --installer "$INSTALLER" --receipt "$RESULT"
```

The check verifies the installer, installed archive and distribution inventory
against the native receipt before launch. Keep the result alongside the OS
build and the original native job identity. The workflow checks the shared
workspace inputs before dependency installation and again against the package
trace. Update both workflow path filters when adding shared inputs to
`scripts/build-paths.mjs`.

The preload exposes `getRuntimeInfo()`, `probePlatform(origin)`,
`signIn(origin, confirmation)`, `onLoginChanged(listener)` and `signOut()`. Main checks
the exact window, top frame and document URL on every call. The probe requires
transient user activation and performs one bounded discovery request at a time.
The renderer receives the issuer or a typed error. Main bundles the shared
discovery client and canonical schema, with dependency notices in
`dist/main/THIRD-PARTY-MAIN.md`.

Sign-in uses authorization code with PKCE S256, a temporary loopback callback,
and verification of the signed ID token. The renderer receives account details.
Main refreshes the access token before expiry when the issuer supplies a refresh token.
The native consent dialog can remember this login with OS-backed encryption. Reuse
requires the same platform, API, issuer, client and scopes, a confirmation and a fresh
grant. Without a supported secure backend the session stays in memory. Sign-out closes
the workbench, removes its saved credential and reports the issuer revocation result.
See the [identity deployment guide](../../docs/operations/IDENTITY.md) for
provider setup and the real Keycloak integration command.

Renderer requests are limited to verified assets served by `harniqo://app`.
CSP denies renderer networking, frames, inline/eval scripts and native form
navigation. Main denies navigation, popups, webviews, permissions and downloads.
Native smoke covers preload activation denial. When both
`HARNIQO_SMOKE_DISCOVERY_ORIGIN` and `HARNIQO_SMOKE_BAD_CERTIFICATE_ORIGIN` are
provided, it submits the actual form against a live HTTPS endpoint and verifies
successful discovery and certificate rejection.
Set `HARNIQO_SMOKE_HTTP_DISCOVERY_ORIGIN` to exercise the same form against a
live HTTP discovery endpoint.

### 运行输入附件

在输入框点「添加文件」。对话和单任务比较共用所选附件。文件名按 Unicode NFC 规范化并转小写后不能重复。若与已有附件或同批文件重名，客户端会指出冲突文件名，本次选择整批不添加，原有附件保留。如果选择或复制文件期间部署更换了会话、项目或权限，本次新增文件不会加入草稿，原附件仍会保留。请先核对目标及已有附件，再重新选择文件。取消选择不会发送指令。

在「运行历史」中选中一次运行，或在任务中心打开任务详情。展开「查看输入附件」，即可按本次运行提交时的输入快照查看文件名、大小和 SHA-256。支持的文件可先预览，点击「保存文件」选择本机路径。切换运行会关闭旧预览，查看历史附件不会向 Harness 发送指令。

如果读取附件或保存产物时失去访问权限，客户端会收起对应的任务详情。恢复授权后刷新列表并重新选择任务。已经保存到本机的副本仍由你保管。

### 运行产物

在工作台选中一次运行，展开「运行产物」即可查看发布时间、文件类型、大小、运行和执行尝试 ID 及 SHA-256。点击「预览」后，客户端重新读取同一运行的授权目录并核验文件摘要。点击「设为基准」后，可以在同一项目选择另一次运行，查看文件增删和同名文件的摘要差异。预览要比较的文件并点击「与基准对比」，可并排阅读、独立翻页，查看当前页的文字或像素变化。行号分别来自基准和当前文本。长文本超出计算上限时仅提供并排阅读。关闭工作台后清除基准。

- UTF-8 文本最多 1 MiB。HTML、脚本、SVG 和 Markdown 按源码展示。
- PNG、JPEG、PDF、DOCX、XLSX 和 PPTX 最多 12 MiB。图片上限 1600 万像素，单边最多 16384 像素。PDF 和图片只返回最长边 1800 像素的预览，禁用 PDF 批注、表单及外部资源。部分特殊字体或图片可能无法还原。
- Office 仅提供正文、幻灯片文本或可见工作表原始值，不执行公式、宏和嵌入对象。无缓存结果的公式会标注为「公式无缓存值」。多页幻灯片或工作表即使当前页没有可提取的文字，仍能翻页。仅读取本地 XML 部件，限制 2048 个归档条目、单个 XML 4 MiB、选中部件解压总量 16 MiB。显示内容可能省略布局、图表和批注。
- 每页使用无登录凭据、无 preload 的独立沙箱窗口，限时 12 秒。预览失败、不支持的格式及超限文件可在权限允许时通过「保存文件」选择本机路径。脚本、快捷方式等文件默认建议保存为 download.bin。另存运行产物时重新核对执行尝试、文件名与 SHA-256，输入附件则核对快照与 SHA-256。发生变化时中止保存，请刷新列表后重新选择。下载时再次核验原始字节，不会自动打开文件。

开发检查使用 `pnpm --filter @harniqo/desktop test:preview` 与 `pnpm --filter @harniqo/desktop test:configuration-editor`。跨平台安装版、真实产物、撤权与下载一致性仍按 AC-11 和 AC-31 集中验收。

登录后展开「项目部署管理」可分页查看当前账号获准管理的项目。选择项目后，
从项目目录选择真实部署即可排空或恢复接单。此入口可独立于个人会话使用。
项目和部署归属来自控制面授权目录，管理列表不会成为可执行目标。切换页面会
丢弃上一页的授权缓存；平台返回权限变化时客户端重新读取目录。

选择部署后，工作台显示接单策略和当前账号的实际下发可用性。具备管理权限的
成员可以排空或恢复新接单。每次写入携带原修订和幂等键；发生并发修改时，
客户端重读当前策略和部署目录。已受理的运行仍可跟随、访问历史或按权限取消。
较旧平台未提供该策略接口时，工作台仍按原目录能力处理指令。

Opening a Run reads its authorized snapshot with `include_prompt=true&include_output=true`.
For an active Run the main process follows its authenticated SSE stream from the
projection’s exact sequence, or replays from zero while the projection is absent.
A dropped connection resumes at the last validated event. Expired cursors and
sequence gaps trigger a fresh authorized projection, which replaces the cached
reply and sequence together. A missing or inconsistent recovery projection
displays an error. Completed Runs with older storage can recover their reply
from retained event pages.

The workbench displays up to 64 Ki UTF-16 code units of running assistant preview
and the last 12 completed tool call identifiers, outcomes and elapsed times. Final
reply deltas replace the preview. Switching history entries closes the previous
entry’s reader. A submitted Run keeps its own reader while you inspect history.
Signing out closes both. All credentials, event envelopes and cursors stay in the
main process.

展开运行详情中的「本次用量」可按执行尝试查看原生模型、上报来源、输入、
输出和总 token 数。每页最多 20 条。单项未上报时显示未知，原生上报的 0
保持为 0。费用在取得可归属的价格记录前显示未知。正在执行的 Run 进入终态时，
已打开的用量页会重新读取，也可以手动刷新。

### M2-07 文件输入与产物（已实现，待集中验收）

实际执行目标声明 `can_upload: true` 后，工作台可用原生文件选择器添加文件。
主进程固定该窗口和顶层 IPC 来源，不接受 renderer 提供的本地路径。选择时将普通文件以
64 KiB 分块复制、计算 SHA-256，并比较读取前后的文件身份、大小、mtime/ctime；拒绝符号链接、
变化中的文件和跨平台不安全文件名。上限为 16 个、单个 64 MiB、总计 256 MiB。
本机临时目录为 0700、文件为 0600；移除、提交成功、退出账号或正常关闭时回收。
强制结束进程或操作系统崩溃不保证立即回收 OS 临时目录，集中验收包括其生命周期检查。

renderer 只持有不透明 handle、文件名和大小。主进程经已登录的同源 HTTPS 接口创建上传、
流式传输固定字节、完成内容校验、创建不可变快照，再把快照 ID 交给原提交命令。
处理期间显示正在准备、上传、校验、确认快照或确认指令，以及已校验的文件数。
在当前登录窗口内，文件中断且还未尝试提交 Run 时，可“继续上传并下发”或“返回编辑”。
继续会复用已确认的上传、同一快照和提交编号。当前未确认的文件可能重新传输全部字节。
返回编辑保留本次选择的冻结文件和文本，再次下发会创建新的提交编号。
一旦尝试提交 Run，主进程拒绝解锁编辑。丢失回执时，选“仅查询回执”可在原窗口找回任务。暂时查不到时，指令和附件保持锁定，查询不会再次下发。选“按原编号重试下发”会先查回执，平台查无记录时按原编号向原部署再次发送。
此处的中断恢复依赖仍在运行的桌面主进程。退出账号或进程重启后的草稿恢复归 M3-04。
旧服务器或不支持文件的执行目标保持文本输入，文件入口给出明确不可用状态。
元数据请求限时 8 秒，内容传输限时 120 秒；不接受服务器指定的外站上传地址或重定向。

历史 Run 可读取产物的名称、大小、SHA-256 和执行尝试。远端名称最多 255 个 Unicode 码点。
超出本地文件名 255 字节限制或包含 Windows 禁用字符的名称保留在列表里，保存时建议使用
`download.bin`。路径分隔符、控制字符和无效 Unicode 仍被拒绝。
保存使用同一窗口的原生保存对话框，
重新核验项目/Run/Attempt 后请求鉴权下载，将响应流写入私有暂存文件，验证大小及摘要后原子发布
到用户选定的位置；校验失败不覆盖既有文件，且不自动打开 HTML、脚本或其他主动内容。

必要开发检查覆盖真实本地文件冻结、路径/大小/身份边界、上传五个阶段的回执丢失、
同源凭据约束、产物归属、损坏内容与原子保存。三端原生文件对话框、安装版到实际
API/对象存储/隔离执行环境的文件与产物流程、大文件和中断恢复纳入集中验收；本次不更新安装包。

### 任务中心

登录后在工作台展开「查看全部会话任务」。可按状态筛选，或输入指令片段、部署名、项目、会话或任务编号搜索。点击任务可查看执行进展、结果、用量和产物。点击「查看待办」查找当前账号有权处理的审批或提问。审批权与指令读取权分开判断。跨页查找时断网，恢复联网后客户端会从首页重新查找原目标，也可点击「重新查找」。点击「返回原任务」回到原来的位置。

「标为已读」只确认屏幕上的版本。任务更新后会重新计入未读。连接中断时保留上次同步状态，恢复联网后重新读取。如果任务详情或已读请求明确返回无权访问或记录已不可用，客户端清空旧列表、详情与未读数，按当前权限重新加载。客户端在后台运行时可发送系统通知，仅包含截短的项目和任务编号、状态及汇总数量。点击通知会在当前项目按完整任务编号重新查询，展开对应任务，不自动标为已读或执行操作。点击「返回原任务列表」可回到先前的筛选和搜索草稿。当提醒不再出现在最新授权列表中时，客户端请求关闭原通知。系统通知被拒时仍可在应用内查看更新。

有部署管理权限的用户可以从已结束任务的详情中确认清理对应会话的托管实例。清理会影响此会话的后续使用，运行历史保留。若清理请求未收到回执，使用「重试清理请求」复用原请求。

### 恢复执行中的回复

如果事件流中断，工作台会保留已收到的内容并自动重试。在等待下次重试时，恢复联网或点击「立即查看状态」会立即按上次已读位置继续。反复点击不会并发读取或重新下发指令。刷新历史发现任务仍在同一状态时会保留原订阅，若已转入审批、提问或终态，工作台会重新读取最新状态。

### 按平台事件序号查看执行过程

从会话、任务中心或批测的试验详情打开「执行时间线与原始日志」。跨页时，在「平台事件序号」中输入编号的数字部分，按回车或点击「定位事件」。客户端只读取目标页并突出显示对应事件。展开「原始日志（已脱敏）」可对照本页留存的原生序号。平台事件与原生事件分别编号。

正在运行的任务可点击「读取最新事件」更新范围。若保留期变化导致旧分页失效，点击「重新读取事件」会回到最新留存页。查阅记录不会重新执行任务。

### 断线后核对审批和回答

提交后如果没收到回执，客户端会重新读取待办，联网后只刷新状态，不会自动重发。请核对任务、执行尝试和平台记录，其他成员可能已经处理了请求。「平台已接收」表示平台记录了决定或回答，执行端是否收到以最新状态为准。

只有当同一请求仍有效并等待处理时，才需要重新确认和提交。回答草稿临时保留在当前项目的客户端会话中，退出前请先核对提交结果。

### 运行诊断与再次执行

在会话或任务中心打开失败记录查看「运行诊断」。先核对时间线、工具结果、用量及外部系统是否已有写入。若当前会话的最新失败任务可重跑，点击「再次执行」，阅读风险后选择「确认再次执行」。新运行复用指令、配置和输入文件，可能重复外部操作并产生额外费用。原会话工作区不会回滚。

同一失败任务的同一版本只使用一个重跑请求编号。回执丢失后，客户端先查询原任务，已有后继时显示其编号。切换任务再回来仍可查看未确认状态。未查到后继且仍有权限时，点击「重新确认原请求」可沿用原编号提交。切换项目或重启会清除本地未确认提示，重新读取原任务后再次确认仍使用相同编号。断网或状态不明时请勿另行下发。

消息流断开时客户端恢复读取进度。执行状态仍在核对时，可刷新详情或在有权限时请求取消。平台收到取消请求后仍需等待执行端确认。原生会话无法续接时，可查看历史或使用已支持的分支能力。未取得明确的模型错误证据时只显示执行失败。

### 任务归档与删除影响

在会话或任务中心打开一条任务，选择「任务数据 · 导出、归档与清理」或「会话数据 · 导出、归档与清理」。预览列出输入文件、运行历史、保留了事件的任务、产物、比较与实验报告及审批审计的数量、已知关联、保留期限和工作区阻止原因。关联数量只计有引用的记录。工作区的活动、状态待确认、执行或评分未释放、费用和模型请求待确认可能重叠。期限从可用记录的完成或发布时间计算，暂停清理和长期保留独立生效。到期时间不能用作删除许可。

点击「确认归档」整理本人的任务列表。归档只影响本次确认的任务，保留会话历史、已读标记、执行资源及全部文件。默认列表和未读汇总排除已归档任务。新一轮任务照常出现。若任务或策略在确认前变化，请重新预览。回执丢失可重试原请求。工作区还有未结束或状态待确认的任务、未释放的执行或评分时，暂不能归档。

在任务中心筛选「已归档」或从原会话打开任务，预览后点「恢复」。恢复整个会话时只更改其中已归档的任务。备份仍按独立周期保留。

### 清理到期输入和产物

在任务中心或工作台打开「任务数据 · 导出、归档与清理」。要一次处理当前会话中的多条任务，选择「会话数据 · 导出、归档与清理」。任务本人还需要项目或组织的保留管理权限。输入文件和产物分别确认。先核对数量、关联引用和最晚到期时间，再选择「清理到期输入文件…」或「清理到期产物…」。确认前可取消。

每次只处理所选范围内的一整类文件。任何文件仍在保留期内、有写入保护、被其他快照、任务、报告或评分引用，或工作区执行及结算未结束时，对应的清理操作不可用。同一会话的多条任务共用输入时，可以按整个会话预览。仍被其他会话使用的输入继续保留。

确认后无法撤销。原输入快照不能再用于重跑，已移除的产物不能再预览和下载。任务指令、最终回复、工作区副本、已下载文件和独立备份保持原状。回执不明时点「重试原请求」。重新打开预览可查看本范围累计的「待回收」和「已确认删除」对象数。存储确认前继续占用配额。

### 清理到期报告

从比较候选或实验试验对应的任务打开「任务数据 · 导出、归档与清理」，也可从会话预览。报告作者本人需要项目或组织保留管理权限。选择「清理到期报告…」，按报告类型和编号核对涉及的任务数量与人工标注数量。点击「取消删除」可退出。确认后不可撤销，回执不明时重试原请求。

**即使从单条任务进入，确认也会影响整份报告的所有读者。** 清理会移除比较笔记、选择理由或试验人工复核，停止生成、读取和导出这份报告。执行计划、任务状态、自动评分证据、账单和导出登记分别保留。原始任务仍按其自身保留策略处置。旧下载、外部副本和备份不会随之删除。

只要还有候选或试验在执行、等待回执、评分或结算，报告就受保护。新增标注也会推迟清理。保留中的报告会保护所引用的运行历史、回放事件、产物和审批审计。报告清理后需重新预览这些数据。其他客户端需重新读取才会看到变化。没有关联运行的已结束报告由[站点作业](../../deploy/operations/README.md#到期报告清理)处理。

### 清理运行历史和审批审计

在会话或任务中心打开「任务数据 · 导出、归档与清理」或「会话数据 · 导出、归档与清理」。任务本人还需项目或组织保留管理权限。核对期限、关联和数量，分别选择清理类别。确认前可取消，提交后无法撤销，回执丢失可用原请求重试。

- 「清理到期运行历史…」会移除原指令、回复、控制面保存的 Runner 回复副本和对应回放事件。仍有保留要求的事件、分支或报告引用会阻止清理。重跑与原任务相互引用时按整个会话预览。清理后显示「〔运行历史已清理〕」，无法从该任务重跑或创建分支。
- 「清理到期审批与澄清审计…」会移除审批摘要、澄清问题、答复和对应操作记录。待处理请求、仍在保留期的记录会阻止清理。历史和审计各自确认，内容相同时也需要分别处理。

保留任务编号、执行状态、用量和清理回执。文件和独立保存的审计或轨迹各按对应政策处理。已经打开的其他客户端需重新读取任务才能看到变化。已导出的数据、原生 Harness 会话和工作区、外部日志与备份不在本次清理范围内。

### 清理到期执行轨迹

在「任务数据 · 导出、归档与清理」或「会话数据 · 导出、归档与清理」中检查保留要求。有项目或组织保留权限的任务本人可以选择「删除到期轨迹…」。核对任务数量，点击「确认删除」才会从数据库移除对应的回放事件及其中的原生日志。无法撤销。回执丢失可重试原请求。

没有清理按钮时，先检查权限、暂停状态和项目轨迹天数。长期保留、事件未全部到期、工作区仍有活动或未决任务、执行或结算未完成、关联报告、最终回复未独立保存或事件序列不完整都会阻止清理。整个会话尚不满足条件时，可单独查看某条已到期的任务。

清理会保留指令、最终回复、文件、审批与结算记录。清理范围不含已导出的副本、运行环境内的文件、外部日志或独立备份。

### 导出任务与会话数据

在会话详情或任务中心选择「任务数据 · 导出、归档与清理」或「会话数据 · 导出、归档与清理」。核对范围和文件数量后，点「导出任务数据包」或「导出会话数据包」，在系统保存对话框中选择可信位置，保留 .tar 扩展名。数据包可能含敏感业务内容。已保存到本机或同步盘的副本无法远程撤回。向维护者反馈问题时，请使用下方可预览的脱敏诊断包。

TAR 中的 manifest.json 按时间列出任务。各任务的 record.json 保存历史、文件映射、关联报告编号和审批及澄清操作记录。events 文件按事件起始序号分批保留平台与原生事件。已裁剪部分由 events_pruned_through 标记，界面提示受影响的任务数。文件按编号存为 .bin，原名称、类型、大小和 SHA-256 在记录中，共用输入只写一次。reports 中包含获准读取的关联比较或实验报告。最后的 receipt.json 记录归档内容摘要，客户端显示整个 TAR 文件的 SHA-256。请先确认来源和类型再打开文件。

保存前客户端会重新检查权限与预览范围。取消保存也会复查，取消时不下载数据包。范围变化后请重新预览。收到撤权或任务不可见的响应后，客户端清除当前详情和预览，任务中心重新请求列表。传输中断、校验失败或失去权限时不发布临时文件。重新导出需要从头下载，已裁剪的内容不会被还原。

### 脱敏诊断包与遥测

在会话中打开一次运行，或在「任务中心」选择任务。点「预览脱敏诊断包」查看完整 JSON 和 SHA-256。核对内容后点「保存诊断包到本机」，用系统对话框选择 JSON 文件。取消保存会保留预览，关闭预览、切换任务、退出登录或运行修订变化后需要重新生成。文件保存在自行选定的位置，若选择同步盘，后续同步由该服务管理。

诊断包包含桌面版本、提交、系统类型、契约版本、Harness 类别、状态、最近事件时间、恢复类别及最近可见工具的结果和最长耗时。活动信息缺失时标为 null，历史裁剪或有更早工具记录时单独标明。预览复用当前账号已有的运行详情读取权限。主进程只投影固定字段，排除账号、项目和运行标识、地址、文件名、输入、输出、原生日志、参数、凭据及任意错误文本。打开和关闭保存对话框时都重新核对授权、运行版本和清理状态。取消保存时只有仍有效的预览会保留。发现撤权时关闭预览并清除当前任务详情。轨迹或历史清理后须重新预览。历史已清理的运行仍可查看状态诊断，工具统计和失败详情留空。保存时使用预览的原始字节。预览有效期五分钟。

桌面端默认关闭产品使用统计与崩溃报告上传。诊断包没有自动发送路径。身份登录、平台业务请求及自有服务器的运维指标独立运行。提交公开问题前请自行检查时间和版本等元数据，勿附上业务材料或密钥。

## 运行时目录与指令要求

登录后在 Harness 工作台打开「查看运行时目录」，展开版本可看来源、镜像摘要、测试套件、报告摘要和限制。「查看配置 Schema」显示当前平台的配置字段。选择个人部署后，「本次任务必需能力」显示当前会话绑定的版本和策略。可以为本次指令增加工具审批、强停止等要求。选择附件前先核对文件能力，添加后自动要求文件输入。缺项会在指令区列出并禁用下发，草稿和附件保留。创建分支或切换 Harness 时，目标部署会单独核对当前勾选的要求和目标策略。目标缺少必需能力时无法创建或预留会话。能力变化后点击「刷新目标能力」重新核对。管理员[补齐版本证据](../../deploy/workbench/runtime-catalog.md)后点击「刷新能力」。

「目录稳定版」「目录预览版」表示平台登记的发行阶段。展开当前部署的能力表，查看哪些能力本次必需、可以选用、被部署禁用或需要个人授权。版本登记支持的能力可能被当前部署限制。单任务对比和实验预检也会显示适配器版本、部署方式和停止保证。正式支持范围以[对应版本的发行说明](../../RELEASE_NOTES.md)中实际通过验收的模型与配置为准。委派组合单独评估。

## 单任务对比配置（M5-01）

在主会话填写指令，按需添加附件。展开输入框下的「单任务对比」，再选至少一个同项目部署，点击「预览条件与预算」。预览会上传附件。同一会话内若上传或创建快照时断网，请保留所选附件，再点「预览条件与预算」。客户端会重新核对候选权限，沿用本次上传进度。更换附件后会为新输入创建快照。固定条件模式会阻止条件不一致的候选和委派组合。若要比较完整配置组合，切换方式后重新预览，核对差异并点击「保存对比」。项目读者可通过「查看项目对比」打开已保存的快照。保存不会下发指令或预留预算。

对比预览会按候选标出可从配置核实的审批和文件限制。新建、复制和重开对比时，客户端会根据指令和文件清单核对输入摘要，并核对整份快照。校验失败时无法使用该响应继续操作。

候选暂停接单、权限变化或更换会话后，请重新预览。会话失效时点「移除失效候选」，再选择替代部署。其余选择会保留。

### 开始执行与取消（M5-02）

打开已保存的对比后，创建人点击「开始对比」，控制面会按已保存的并发数为每个候选准备独立工作区。需要项目提交权限。每个候选单独预留项目和组织预算。没有独立实例、配置已改变或预算不足时，该候选显示原因。其他候选继续调度。

点击候选卡片内的「取消此候选」只针对这一项。尚未入队的任务可直接取消。已经入队的任务需要等运行端确认，显示「正在停止」时仍可能产生费用。关闭客户端后调度继续。重新打开「查看项目对比」并选择原记录，可以查看进度和运行 ID。

### 从对比记录读取候选产物（M5-03）

在「对比记录」打开一项对比，选择候选的「查看原始运行」。在「运行产物」中可预览、比较或保存文件。已启用团队共享的项目允许有读取权限的成员使用此入口。每次读取由服务端重新核对权限。仅能看到对比摘要时，文件仍可能因共享未启用、权限撤销或过期而无法下载。

### 核对已结束的候选与导出摘要

重新打开「对比记录」，点击候选概览中的名称，查看该候选的用量、错误和部分回复。失败或取消的候选可能已经消耗资源，未知费用不会按零计入小计。通过「查看原始运行」核对执行尝试与产物来源，尤其是多个候选生成同名文件时。

展开「复用、重跑与导出」，点击「导出结果摘要」。用 JSON 中的 `run_id` 和 `attempt_id` 对应原始运行，再核对 `metrics` 和 `artifact_count`。未分配执行就取消的候选没有执行尝试。摘要只包含回复和产物的摘要值，文件需从原始运行另行保存。

### 导入或复用任务集（M6-01）

打开「对比与评测」中的「批量评测 · 任务集与实验」，选择评测项目。维护者可以载入示例或选择 UTF-8 JSON 文件，点「校验并预览」后核对样本、许可、保密设置与摘要。文件超过 1 MiB、读取失败、编码或 JSON 格式错误、缺少非空任务列表时，会保留编辑框原文并撤销上一次发布确认。重新校验后再发布。

若已有相同内容，点「打开已发布版本」可直接定位到匹配版本。有提交权限时可在下方「新建实验」选择部署。读取中断可重试，版本不匹配需重新校验。打开版本不会重新发布或启动实验。

### 核对批量实验候选与故障样本（M6-02）

在「批量评测」打开已发布的任务集版本。进入「新建实验」后，按希望对照的顺序勾选候选。也可以在「筛选部署」输入名称、Harness 或部署 ID，再点「添加匹配部署」。输入 `plugin-` 可以查找插件部署。同名同类型的实例会显示部署 ID，便于核对。

每次批量添加会按显示顺序追加未选项。筛选外的勾选仍保留，「清空选择」会一起清除。每份清单可选 1 至 32 个不同部署。剩余名额不足时，请缩小筛选范围或逐个勾选。单任务比较仍为 2 至 16 个部署。

按任务数 × 候选数 × 重复次数核对计划。例如，1 道题对 26 个部署各跑 1 次是 26 项，20 道题各跑 3 次是 1560 项。上限为 4096 项，最大并发另行设置。增加候选不会自动提高并发、预算或审批权限。

候选暂不可用时，原计划数量保持不变。等待恢复或点「移除失效候选」调整计划，再点「预检实验」。计划数量包含不兼容的试验，请另行核对可执行数量。确认保存清单后仍需单独启动。

额度不足时，预检分别显示项目、组织和实验还差的运行次数、超出的并发数，以及项目余额和实验金额上限各自的差额。预留按可执行项和独立评分计算。实际额度以派发时为准。

「要求审批」按每个任务和候选的组合统计。任务或实验要求审批、部署要求审批能力、写产物前须审批，都会列入筛选。不兼容项仍会显示原因。需要审批能力的试验未必已经产生待办。实际请求从「查看试验待办」处理。

在「计划明细」中选择「不兼容原因」下的具体原因，再筛选任务、候选或重复序号。正式基线只允许稳定集成执行。一个试验可能有多个不兼容原因，按原因筛选不会更改计划总数。

正式基线中，受发布阶段限制的候选会单列部署名、Harness 版本和受影响的试验数。点「查看候选 … 的 … 项试验」可直接查看原计划序号。新实验可改选稳定版部署并重新预检。已保存的清单和固定版本重跑保留原候选。

实验中出现「核对中」时，平台还在确认执行端状态，相关试验继续占用并发名额。核对期间请勿重复下发。

- 要等某批试验出结果，按部署名和 Harness 找到候选，点「查看候选 … 的 … 项核对记录」。客户端清除任务、重复序号和分页限制，保留当时选中的试验。刷新进度后仍可查看这些行的执行状态和评分。展开「运行标识」可核对 Run 和 Attempt。
- 要看当前仍需核对的试验，在「计划明细」切换到「仅核对中」。新进入核对的试验会出现在列表里，已结束核对的试验会移出。切换候选也会退出原先的选择。

可靠性实验按任务、候选、重复次数排列试验。调整候选或重复次数后，检查标记的序号及其对应关系。需要保留原目标时先修改序号，再点「确认新的样本对应关系」。保存清单不会启动运行。

点击「确认启动实验」后，如果启动回执和随后的进度查询都失败，请保留当前实验。客户端会按原实验 ID 自动查询，网络恢复时也会重查。若提示「尚未确认启动实验」，说明还没读到能确认启动的新进度。先点「刷新进度」核对，避免重复操作。暂停派发、恢复派发和取消实验时也会核对原实验。

实验执行结束后，如果仍有运行缺少评分记录、等待评分或正在评分，客户端每 15 秒查询一次。平台暂时不可达时保留上次进度，依次间隔 15 秒、30 秒、60 秒重查，持续中断期间每分钟查询一次。也可以点「刷新进度」立即核对。恢复查询不会重发实验指令，收到格式异常的响应时停止定时查询并提示错误。

在「查看实验用量与费用」中可核对每个试验的首次执行和重试分项，以及评分账单。客户端按实验清单核对预留金额，用已结算金额和当前预留合计判断是否超限。费用页未通过核对时会隐藏账单并显示试验序号范围。点「重新核对费用」重读同一页，不会重新执行试验或结算。

### 批测人审与断线恢复

有任务集维护权限的成员可在实验中展开「抽样人审」，选定试验或随机抽取未复核项，查看候选回复与评分，填写结论和理由。每次保存都追加一条记录，自动评分保持原样。

也可以在「实验报告」里筛选「评分冲突」，展开试验，选择「复核此试验」。核对候选回复和两份评分后，点「返回报告中的试验」回到原筛选位置。若另一项试验有未保存的意见，先处理原草稿，再从报告打开新试验。进度与报告中的执行或评分编号不一致时，先刷新进度和报告。有人追加意见后，已打开的报告保留原统计，刷新报告才会更新人审次数。

未收到回执时，可先「刷新人审记录」。如果记录与证据都没变，直接重试原意见会沿用上次请求标识。如果记录或证据已更新，草稿会保留。核对作者、内容与版本，若意见已经保存就选择「放弃草稿并返回抽样」。确实需要追加时再点「核对后继续编辑」。

### 核对候选条件和打开本地实验报告

在实验预检和报告中，展开「计划模型」这一行。查看各候选的模型、推理参数和环境分组。每列独立分组，缺少固定配置时显示「未知」。同组只说明清单里对应的值相同。核实上游实际使用的模型与参数还需要供应商记录。

无需登录即可点「打开本地实验报告」。未登录时入口在平台连接下方，登录后在工作台下方。选择已导出的「清单与报告」或「对账报告」JSON 文件，大小上限为 64 MiB。在「试验明细」按候选筛选，展开独立评分查看编号与耗时。已归档的主评分按通过 1 分、未通过 0 分展示。评分器异常或尚未归档均不计分。附加模型评审与主评分冲突时，试验行并列展示两者并保留主评分。关闭报告后回到原页面。

打开「对账报告」后，展开「全部试验的费用与用量」核对整体结算、预留、未结算估算和计量覆盖。候选筛选只影响下方明细。点击对应试验的「明细」，展开尝试与评分账单查看每次执行的 token、环境占用、模型和环境估算、价格版本、评分编号及结算更正。尚无账单的金额显示未知。普通报告不含逐项账单。

对账报告中，已有执行尝试的运行不能按未使用释放预留。已经判定通过或未通过的评分也不能释放预留。选中评分证据时，客户端会进一步比对停机方式、账单状态与模型评审用量。发现冲突会提示试验序号和原因。回到原实验，按序号核对执行尝试、评分和账单，确认后重新导出。

实验结束或取消后，在「查看实验报告」点「导出对账报告和评分原件」，选择一个受控目录。客户端在其中新建一个独立文件夹，包含本次快照的全量对账报告、每份主评分及附加模型评审的原始 JSON。保存前核对全部文件、当前读取权限和费用快照。取消选择、原件缺失、摘要不符或读取权限失效时，不生成结果文件夹。报告和评分原件分别最多 64 MiB。评分原件还含组织、项目和评审模型标识，请按项目权限保管。

**整批查看**时，点「打开对账文件夹」，在系统窗口选择刚生成的 `harniqo-…` 子文件夹。未登录时入口在平台连接下方，登录后在工作台下方。文件可以随目录一起移动。请保留一份对账报告和全部评分原件的原始文件名，不要混入其他 JSON。客户端仅读取所选目录的顶层文件，核对各项评分和对应账单。原件缺失、错配或用链接代替时，整批拒绝打开。

实验中没有评分记录的试验仍显示原有状态，不会生成评分文件。若只查看报告或部分证据，仍可用「打开本地实验报告」选择文件。离线配对不能验证签发者，正式验收仍需与受控平台摘要比对。

**对比固定版本重跑**时，点「打开本地实验报告」，同时选中直接来源报告和对应的重跑报告，顺序不限。只打开重跑报告也能看到直接来源的清单摘要。连续重跑多次时，选择相邻的两轮。两份报告合计最多 64 MiB。目录选择仍用于核对单次完整导出。

对比默认显示重跑报告。「只看判定变化」会筛出首次结果、最终结果、主评分、附加评审或交付状态有变化的试验。点击顶部「查看来源报告」可核对另一轮的汇总、轨迹和账单，变化列始终从来源指向重跑。两轮的文件分别归属各自试验，切换时收起明细并清除附件筛选。耗时或费用的差异不计入判定变化，判定一致也不代表回复逐字相同。

要对照独立评分和执行过程，在实验明细展开对应评分，点「查看评分证据」后点「保存评分证据 JSON」。主评分和附加评审分别保存。打开报告时可同时选中对应任一轮的评分证据和脱敏轨迹。每项试验最多附一份主评分、一份附加评审和一份轨迹。一次选取的评分文件合计最多 64 MiB，轨迹文件另计 64 MiB、25 万条事件。重复、错配或存在未说明的事件缺口时整组拒绝。

在「独立评分」列点「查看评分证据」核对判定、检查项、评分程序、规则和文件摘要。勾选「只看已选评分证据」可筛选明细，不改变报告的分母。客户端会核对清单、试验、最终执行尝试、评分编号、判定和规则版本。附加评审还会核对模型摘要和评审配置，同一试验的两份证据必须对应同一回复摘要。未附证据的分数仅来自报告。

本地文件之间的一致性不能证明来源。请将文件 SHA-256 与授权项目内「查看评分证据」展示的归档摘要比对。脱敏报告省略了组织与项目编号、原回复和模型名称。评分证据原文件含组织和项目编号，模型评审文件还包含模型名，请妥善保管。

在试验行点击「N 条事件」，按序号查看平台状态、首次执行或重试、工具开始和结束、耗时、回复片段长度。相同的工具关联编号用于对应开始与结束。已裁剪前缀会单独注明。没有选中对应文件的试验会显示「未选择」，勾选「只看已选轨迹」仅筛选明细，汇总仍按全部计划试验计算。脱敏轨迹不包含回复正文或工具参数。

客户端仅在本机核对文件中的清单、试验、评分、轨迹、汇总及附带的逐项账单，不上传文件，也不从文件启动任务。请从可信来源取得报告，核对原始文件摘要。最新执行状态与账单请在授权项目内查看。单独的轨迹或评分证据不能作为完整报告打开。

### 并排核对同一任务的回复（M6-06）

实验有至少两个候选时，在「查看实验报告」中点「对照同题回复」。默认打开已展开的试验所在组，未展开时从当前页第一项开始。选择「对照任务」和「重复序号」，查看同一题、同一次重复下所有候选的最终回复。下方明细表的筛选范围不限制对照列。保密任务按位置标识。

每列给出部署、Harness、计划模型、任务结果、主评分和交付状态。附加评审单列，重试会注明首次结果。点「查看实际指令」可核对该次运行保存的输入。点「查看试验 … 的明细」可定位到对应试验，核对评分证据、产物与费用。取消、失败和不兼容的候选保留在原位置。

纯文本题目显示 **「指令与冻结任务一致」** 时，客户端已核对实际指令和实验清单的输入摘要，包括空格和换行。

带文件的题目可展开 **「指令和附件清单与冻结任务一致」**，按提交顺序查看每个文件的名称、字节数和 SHA-256。客户端读取该次运行绑定的输入快照，核对指令和附件数量、顺序及每项摘要，全程无需下载文件正文。

如果快照不可读，或指令、附件与清单不符，这一列会隐藏指令和回复。仍可查看有权读取的其他候选。历史已清理时不再读取回复。

**「回复与主评分原件一致」表示评分使用了屏幕上的这份回复。** 答错的候选也可能显示一致，此时仍计 0 分。已完成的附加评审会单独核对。等待出分、主评分未归档或没有自动评分的项目不会提前显示相应的核对结果。在试验明细的「指令与回复」里可以看到相同的核对信息。

客户端从运行事件还原回复，按原始 UTF-8 字节计算 SHA-256，保留空格和换行。读取对应的评分原件时，同时核对试验、候选、执行尝试和评分版本。若回复摘要不符，该候选会隐藏指令和回复并指出有差异的原件。此时刷新实验报告，再从明细的「查看评分证据」核查。核对过程不会修改原评分。

打开对照后，客户端按当前权限只读取该组运行成功的记录。单个候选暂时失联时可重新读取本组回复。执行记录发生变化时请刷新实验报告。切换题目、重复序号或收起对照后，客户端丢弃原来的对照内容。对照不会重新下发任务，也不会把指令和回复加入导出文件。

### 重开批量实验与核对缺少的评分

选择项目，在「对比与评测」中展开「批量评测 · 任务集与实验」，点「查看项目实验」，按编号选择原实验。读取列表、清单或进度时如果断网，客户端收到联网通知后会重新读取，保留暂停状态，不会自动重发控制指令。若提示清单与列表不一致，请刷新列表后重新选择。

在「查看实验报告」中点「对比历史实验」，选择同项目的实验。即使通过数相同，也可以查看首次结果、最终结果或交付状态发生变化的试验。客户端只在同一任务集版本内按任务、部署 ID 和重复序号配对。候选换序不影响对应关系。输入、评分规则或故障注入位置不同的试验单独计入未配对数。两份报告各自保留原计划分母。

点「打开当前试验」会切换到该试验的明细。可核对实际运行、评分证据和费用，再点「清除报告筛选」恢复完整列表。重复序号用于定位样本，模型随机性和配置变化都可能影响结果。

从实验报告的「筛选试验」选择「有审批」「有回答」或「已人审」。历史对比按试验数统计，当前筛选下方列出全部匹配试验的操作次数。例如同一试验收到两条人审意见，报告记为已人审 1 项，操作合计为人审 2 次。报告导出保留逐项次数，省略复核人和理由。

在「计划明细」里选「运行成功但缺少评分」，或在「查看实验报告」的「筛选试验」里选「缺少评分」。这些试验保留在计划总数内，不计入有效评分。已排队等待出分、评分执行异常和有评分但未通过的试验分开统计。按试验序号打开明细核对首次尝试和重试费用，实验结束或取消后可「导出对账报告」逐项复核。

新评分到达后，选择「刷新实验报告」更新快照。报告保留候选、筛选和搜索条件。已展开的试验仍符合条件时，报告会跟随它所在的页并重新读取运行及费用。如果出分后试验离开了「等待评分」等筛选范围，选择「定位试验」可按序号直接查看最新明细。网络暂时不可用时，页面会标出上次成功读取的报告，请在恢复连接后刷新再对账。

## Distribution materials

The build emits `dist/sbom.cdx.json` and `dist/NOTICE.txt`. The packager includes them in app.asar and beside it in `Contents/Resources` on macOS or `resources` on Windows and Linux. The packaged build also retains `THIRD-PARTY-LICENSES.txt` for existing consumers. Native Electron and Chromium notices ship alongside the application on Windows and Linux and with the `Electron-` prefix in macOS Resources.

For each released architecture, collect both files from the installed application. Compare their SHA-256 values against `sbomSha256` and `noticeSha256` in the trusted release receipt using the [installed checks](../../docs/operations/DESKTOP-E2E.md). Review the native notices and the actual installer contents before approving distribution.

## Review access and configuration changes

Organization owners and administrators open **组织、项目与邀请 → 组织变更审计**.
For a project, select **工作台项目 → 项目部署管理 → 项目变更审计**.
Project history requires Maintainer access. Operators and approvers can
continue their regular work without gaining access to this history.

Each record shows the time in the local time zone, actor, affected object,
and recorded changes. Use **查看更早的记录** to page back and **查看最新记录**
to start again. If a refresh is denied the previous page disappears.
Use the record ID to investigate a service or deployment operator change.
The desktop does not expose database login names, identity provider subjects
or credential values in this view. The directory starts at migration 126.
