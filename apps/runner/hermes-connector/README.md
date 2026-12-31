# Dedicated Hermes Connector

This connector accepts the control worker's mTLS requests for one administrator-provisioned native Hermes runtime. The server checks the controller certificate's SHA-256 fingerprint, the exact full assignment, a finite live grant and the fixed runtime binding before invoking its private native Adapter. Requests cannot select a native origin, credential or filesystem path.

`initializeConnectorState(directory)` creates the durable ledger in a new, empty, caller-owned `0700` directory. Normal startup opens this existing ledger with an exclusive SQLite connection, WAL and FULL synchronization. Retain it with the runtime's private state. Do not reset it after a failed request. A persisted `attaching` or `starting` intent without its receipt prevents another native mutation. Reopening the connector preserves that decision. Terminal assignments remain on disk in the same indexed ledger, available by exact Attempt identity after restart. Admission checks the single active writer and the latest persisted lease generation. Historical row count does not constrain the next admission.

`lookup_start` is a read-only exception to live execution authorization. It uses the same pinned mTLS controller, fixed runtime binding and exact persisted Assignment. The request supplies only `{requestSha256}`, the lowercase SHA-256 of `JSON.stringify([nativeSessionId, text, attemptId])`. A matching persisted start receipt returns `{nativeRunId}` even after execution grant expiry or a connector restart. For an OpenClaw start with a missing receipt, the connector may use the exact assignment's observation authority (`authorizeStop`) to read the original device's committed acknowledgement or query the pinned physical session's `chat.history` for that Run's input receipt. Only a consumed input or a non-cancelled pending input with that active Run can recover a lost acknowledgement. A conflicting acknowledgement remains blocked. Unknown assignments, pre-start records and uncertain starts without a durable native ID return `{nativeRunId:null}`; they never authorize, admit, attach, start, renew a grant or allocate a runtime. A digest differing from the recorded start, or an assignment differing from the recorded identity, fails with `identity_mismatch`. A null receipt does not prove the writer is stopped, so the platform retains reconciling state and workspace exclusion. No new ledger schema is needed.

`openHermesConnector(options)` returns a Node HTTPS server and an asynchronous `close()` method. Supply the server TLS key, certificate and controller CA, the authorized controller fingerprint, a fixed `ConnectorBinding`, an opened native Hermes Adapter and a trusted `ConnectorAuthority`. The authority must verify the live assignment and finite grant, check existing native sessions and independently confirm the native writer has stopped. The connector persists the actual Run projection and matching native reply before requesting terminal proof.

`request_stop` matches the complete assignment and the native Run already stored in the ledger. It preserves a native completion or failure observed before stopping, and otherwise persists stop intent before asking the host to stop the writer. Only authoritative stopped-resource proof produces a cancelled projection. Retrying after a lost reply or connector restart uses the original assignment and never issues another native start. A stopped cancellation and its proof remain readable from the ledger; a late stop does not overwrite a natural terminal result. The ledger upgrades version 1 to version 2 transactionally to retain stop intent.

`authorizeStop` grants only bounded stop control over an already granted assignment; it does not authorize native execution. The Docker implementation checks the pinned runtime identity even when the execution deadline has expired or native health is unavailable. Its persistent variant refuses an older assignment once a newer grant exists, never creates a grant on this path, and waits for the independent deadline guard's stopped receipt before releasing the active grant. `requestStop` uses the same exact-container stop and `Running=false/Pid=0` checks as normal completion. A missing proof leaves the platform stopping/reconciling.

Both `authorizeStop` and `requestStop` are required authority methods. Construction rejects a missing implementation before opening the journal or listener, so a connector cannot report ready while lacking normal observation and terminal-confirmation support.

Once the journal contains a native Run ID, `open`, `assert_live`, native observation and terminal confirmation use only the existing stop authority; they cannot invoke execution `authorize`, allocate a replacement grant, or restart the runtime. A persisted natural `completed`/`failed` Run and verified reply can be replayed before terminal proof exists, including after a connector restart and execution-grant expiry. The complete Assignment, native Run and native session must still match. This recovery path rejects attach/start and session attachment checks.

`confirm_terminal` requires a recorded outcome and, for success, its verified reply. It durably records stop intent, invokes `requestStop`, and commits the matching writer-exit proof before returning. It never invents cancellation from an inaccessible native API. A lost stop reply can be recovered through the same existing stop authority. Without an independently established failure, a missing native outcome or verified reply remains unknown/reconciling; a still-readable native server may supply the missing reply through a bounded, stop-authorized read. Cached natural result/reply reads do not themselves require a live execution grant or allocate any resource. A stop proof without independent served-model metadata does not manufacture that metadata from the native model label.

## Dedicated Docker authority

`createDockerHermesAuthority(options)` provides a concrete Linux host authority for an administrator-provisioned, dedicated container through the local `/var/run/docker.sock` daemon. It pins the complete container ID and immutable image ID, verifies a read-only root filesystem, private process and IPC namespaces, dropped capabilities and no-new-privileges, refuses root or socket mounts, and checks the following labels against the assigned scope.

- `org.harniqo.organization-id`
- `org.harniqo.project-id`
- `org.harniqo.workspace-id`
- `org.harniqo.runtime-instance-id`

The native API must publish container port `8642/tcp` exactly once to a fixed `127.0.0.1` host port in `10000–10100`. The authority holds the native bearer credential. It never sends that credential to the control worker. Its grant contains the complete immutable assignment and expires within 120 seconds. A controller request cannot extend it.

The Docker authority also requires `deadlineDirectory`, normally the existing connector state directory. Before admission it persists the immutable container identity, assignment and original expiry and starts a separate detached Node deadline process. The helper checks the exact local container before acknowledging readiness. Its environment contains no model credentials. It survives a connector or worker exit, stops the pinned container at the original deadline and records the actual stopped state. An existing deadline cannot be replaced with a later expiry. A running container requires a live guard for further authorization. Container restart policy must be `no`.

A trusted persistent Docker host may establish an `execution_deadline` failure for an already started Run. The guard must observe the pinned writer running at expiry, issue a successful stop and record its stopped state. Recovery checks the active grant, assignment, immutable container and image, timestamps and actual stopped PID. A timer, interrupted guard, generic exit, queued or unobserved admission, old receipt or guest report alone cannot establish this outcome. Persisted natural results take precedence. The failure describes the execution deadline, with no claim about rollback of prior effects or the model response.

The pinned Hermes runtime also persists a per-conversation turn lease. After a forced stop a replacement PID namespace cannot prove that the previous PID is dead. For the same native session the persistent connector therefore defers a new grant for 300 seconds after the observed stop. This matches `LEASE_TTL_SECONDS` in the pinned Hermes `agent/turn_facade_lease.py`. Check this value again when updating Hermes. A new command remains in provisioning and can be cancelled before start. The delay does not consume the new grant or clear native locks. A different native session has no such delay.

When a new Hermes turn requests native resume, the connector verifies the transcript and the immediately preceding turn's journal and writer-exit proof. Only a matching host deadline permits acknowledging the corresponding unknown admission via Hermes `resolve-unknown`. Its exact generation and admission ID must match the native Run, and the receipt must confirm interruption in this session. No prompt or approval is sent by this operation.

For terminal confirmation, the connector first persists the native result and required verified reply or the host-confirmed failure. It then uses the existing stop authority to stop the pinned container ID and check `State.Running=false` and `State.Pid=0`. Disable container auto-removal so the stopped identity remains available for inspection. Docker control stays in the trusted connector process. The Agent receives no Docker socket.

The canonical Hermes Run may omit its model. For a completed Run, the connector can recover a reported label from the matching sealed attempt in the dedicated private Hermes home. It checks the immutable container's workspace and home binds and compares the receipt with the read-only model configuration. An absent receipt never turns configuration into a measurement. A conflict with a native label blocks the reply. This is native usage metadata only. The stop path continues to require separate writer-exit evidence. A group name cannot establish the underlying inference model.

This dedicated-container profile requires an administrator-controlled trust domain. Shared untrusted tenant execution requires the separately qualified workspace VM and credential egress policy. Production deployment must additionally provision and renew current assignment grants, maintain immutable runtime identity, and reconcile a stopped runtime before authorizing its next assignment.

## Persistent dedicated workspace

The persistent entry configuration uses the same TLS, container, native credential, state and listener fields. Replace `assignment` and `expiresAt` with the administrator's fixed `binding` and `runDeadlineMs` (1000–120000, normally 90000). The pinned mTLS control worker supplies each complete Assignment. The runtime accepts a strictly newer lease only after the preceding native writer is confirmed stopped and its independent deadline receipt is durable.

Initialize the new empty state directory by calling `initializeConnectorState(directory)` first, then `initializePersistentDockerState(directory)` from `persistent.ts`. Normal startup requires both existing ledgers. The supervisor preserves the immutable grant expiry for each Attempt, prepares an independent deadline before starting the stopped container, and reuses the same native HOME and workspace between confirmed runs. A prepared start whose outcome is uncertain remains blocked until explicit reconciliation. The supervisor retains grants and deadline receipts on disk. It holds one authority in memory and checks the previous writer’s stopped receipt before reusing the runtime. Include both private ledgers, deadline receipts and file receipts in storage capacity planning and consistent backups.

`GET /connector/v1/ready` uses the same client-certificate pin. It returns the fixed binding and readiness without allocating a grant. The controller can extend its database readiness heartbeat while the exact runtime is ready. Native execution grants retain their original per-Attempt deadline. Cached terminal replies and writer proofs remain available to the exact trusted Assignment after grant expiry, while terminal mutations remain denied.

The real Linux no-model regression uses `HARNIQO_PERSISTENT_TEST_IMAGE` with the pinned Hermes image ID and runs `node --test apps/runner/hermes-connector/persistent.integration.ts`. It verifies two sequential container starts, original deadline preservation across supervisor restart, and rejection of another active or previous lease.

## Credential handling

The packaged connector loads the native token and the model credential used by
the assigned runtime. A managed VM derives its own Attempt credential from the
slot key and assignment. Direct Hermes uses the configured Secret reference or,
for a standalone container, its exact read-only `/run/secrets/model-api-key`
bind. Dedicated OpenClaw, OpenCode and Octop use the owner-only `model-api-key`
next to the workspace. Keep these direct credentials available to the connector
for the deployment lifetime. Rotate via a new deployment or reference after
draining active writers. Replacing an active bind in place can leave a runtime
using its previous key.

The [output guard](output-credentials.ts) checks decoded native text and
metadata before delivery, including split preview pages, approval filenames and
verified replies. A blocked terminal output fails the task. A blocked preview
stops that page, and a withheld partial row can be replayed from the same cursor.
Artifact collection checks every chunk with overlap and rejects a contaminated
manifest. Resumed reads also check surrounding bytes from frozen files.
An approval cannot waive this check. Upgrade the controller, connector and VM
runtime together so a stopped writer's file rejection reaches the controller.

This protects against literal echoes of configured values, including the
OpenCode Basic value. It cannot detect arbitrary transformations, encrypted
archives, or secrets unrelated to this deployment. The native service retains
its own history. Historic exports and previously published assets are unchanged.
A task archive intentionally contains authorized business input and output.
Use the redacted diagnostic preview when sharing a fault report.

## Verification

The standalone entry point reads `HARNIQO_CONNECTOR_FILE` as an absolute path to an administrator-provisioned `0600` JSON file. Its exact fields are `assignment`, `expiresAt`, `containerId`, `imageId`, `nativeOrigin`, `nativeTokenFile`, `tls`, `controllerFingerprint256`, `stateDirectory`, `host` and `port`. `assignment` contains the full persisted assignment, `expiresAt` is the finite grant deadline in Unix milliseconds, and `tls` contains `keyFile`, `certFile` and `caFile` absolute paths. The native token and TLS private key must be caller-owned `0600` files. The listener uses the explicit IP address and an approved port in `10000–10100`, excluding SSH port `10023`.

Initialize the empty ledger directory explicitly before the first start. Preserve the existing directory for every subsequent start.

```sh
node --input-type=module -e \
  'import { initializeConnectorState } from "./apps/runner/hermes-connector/index.ts"; initializeConnectorState(process.argv[1]);' \
  /absolute/private/connector-state
HARNIQO_CONNECTOR_FILE=/absolute/private/connector.json node apps/runner/hermes-connector/main.ts
```

Startup checks the live container identity and current finite grant before listening. This process runs on the trusted Linux Docker host. The Agent container receives only its native runtime files and workspace.

Run `node --test apps/runner/hermes-connector/index.test.ts` using the repository's pinned Node 24 toolchain. The test establishes a real mTLS connection and verifies assignment scope, grant revocation, persistent unknown-start handling and workspace exclusion across connector restarts. It drops a response after SQLite records the native start, restarts the connector, and recovers the original native ID with an expired execution grant and no additional native start or authorization. Unknown/uncertain starts, changed digests and changed identities are also checked. Its native Adapter is a controlled fixture. A live deployment must also exercise the pinned native Harness and actual lifecycle authority.

On the designated Linux host, set `HARNIQO_DEADLINE_TEST_IMAGE` to an approved immutable image ID with `/bin/sh` and run `node --test apps/runner/hermes-connector/deadline.integration.ts`. This no-model test uses a temporary hardened container on loopback port `10098`, exits the authorizing parent, confirms deadline stop and rejects a later deadline for the same container. It cleans up its container and private files.

## M2-07 输入快照与产物

显式配置 `workspaceDirectory` 启用文件协议。它必须是这一个获准容器的
`/data/workspace` bind mount 的精确真实宿主目录；每次授权仍检查容器 ID、
镜像 ID、组织/项目/工作区标签、隔离参数及映射端口。镜像必须具有
`org.harniqo.file-protocol=1`，当前配方将三项定域文件工具与原四项工具一起
安装到每个 managed worker 可发现的位置。旧镜像不继承文件能力。

Worker 配置 `HARNIQO_ASSETS_FILE` 指向与 API 相同的私有 S3 配置格式；存储
凭据留在控制面。connector 的 ready 回执声明 `acceptsInputs`，Worker 只有
在实际健康、绑定相符且对象存储已配置时才将目标 `accepts_files` 置为 true。
启用文件时还须声明 `fileProtocolVersion: 2`，表示支持持久发布 ACK；新客户端
拒绝未声明此版本的文件 ready 回执，仍接受旧的纯文本 connector。此版本与
容器镜像的 `org.harniqo.file-protocol=1` 输入/输出工具标记分开。
静态部署匹配不再固定 `inputSnapshotId`；它仍是每个 Assignment、持久 journal
和文件 receipt 的不可变完整身份字段。旧配置中该字段可保留，但不作为静态匹配条件。

执行文件流经过现有双向 TLS 和控制方证书 pin。`prepare_inputs` 固定清单；
`write_input` 每次最多 256 KiB（JSON base64），按已落盘 offset 幂等重试；
`seal_inputs` 对实际文件重新核验大小/SHA-256，再发布只读清单。最多 16 个
文件、单文件 64 MiB、总计 256 MiB。整个文件不进入单个 JSON 或内存 Buffer。
未封存的输入不得 start，封存发生在数据库 `authorizeStart` 前。丢失回执或
25 秒轮询期限到达后按已落盘 offset 续传，且不改变原生 start 的幂等摘要。

宿主路径只来自管理员配置，文件路径由内部 UUID 生成。原生指令附加当前
Attempt 和 Snapshot 身份；`harniqo_list_inputs`、`harniqo_read_input` 只接受
当前 Attempt 与清单中 upload ID，使用 descriptor-relative/no-follow 访问。
Hermes 读取长度以字节为上限。UTF-8 文本只返回完整字符，JSON 转义后超出工具
容量时自动缩小本页。按返回的 `next_offset` 继续到 `eof`，不能用请求长度推算
下一页。非法文本或过短范围会明确报错，二进制可用 `base64` 按字节读回。
`harniqo_write_output` 只写当前 Attempt 的输出目录，支持 UTF-8/base64，
当前工具限制单产物 2 MiB、16 个产物；重用文件名在执行期间替换该输出。
所有文件元数据和内容按不可信输入检查，工具不接受任意路径。

自然完成/失败后，connector 持久保存原生结果和所需的已核验回复，先确认同一
宿主 writer 已停止，再从保留的 Attempt 工作目录校验并冻结输出到私有 spool。
Worker 经 Assets Interface 上传、再次校验和发布；执行授权过期和原生 API
停止不阻止按完整 Assignment 恢复读取冻结产物。存储失败不重启原生 Run，
不重新调用执行授权，也不续执行租约。
取消优先停止 writer，不以产物上传成功作为停止前提。

Worker 必须等 `ArtifactPublisher` 确认数据库发布完成后，才发送 `ack_artifacts`
和本次冻结的完整产物清单（包括空清单）。connector 以完整 Assignment 核对
持久 receipt，并逐项匹配 upload ID、文件名、类型、字节数及 SHA-256；网络
传输成功、原生 Run 终态和停止证明均不能代替发布 ACK。ACK 摘要先持久化，
然后只有 journal 已持久记录同一个原生 Run 的 writer 退出证明，才允许回收
该 Attempt 的输入、输出和私有冻结 spool。

回收先检查所有待删目录和文件。未知文件、符号链接、硬链接或发布后变化的
输出会保留整组文件，等待明确协调。删除前持久写入 `pending` 墓碑，完成后
写入 `complete`；中途崩溃可继续删除，旧 prepare/start 重试不能重建目录。
命令、原生 Run、停止证明、文件清单和发布 ACK 墓碑保留。已回收的字节只能
经控制面已发布的 Assets 下载；connector 仍能返回原冻结清单供幂等确认。

ACK 回执丢失可按原清单重试。停止确认、ACK、connector 重开与健康探测都会
推进符合条件的回收；后台每批最多检查 8 条记录、限时 2 秒，单条回收失败
不会覆盖已确认终态或阻止服务启动。未发布或未 ACK 的取消输出、未知 writer
状态，以及发现目录异常的文件均保留。connector 启动时在事务内将 v1/v2
日志升级至 v3。待回收记录使用部分索引，后台按 Attempt ID 分页，每处理一条
保存进度，重启后继续。回收失败的记录保留到后续轮次；确认回收完成的记录
退出候选索引，原命令和停止证据仍能按 Attempt 查询。连续健康探测之间的后台
回收至少间隔一秒。磁盘空间耗尽等持久化失败会中止操作，须恢复可写空间后重试。

本实现适用于现有可信专用容器 profile；不是通用不可信宿主目录入口。现有
容器独立 deadline 上限仍为 120 秒，输入暂存与执行共享该期限；已停止 Attempt
的产物发布恢复不续期该 deadline。真实大文件
耗时、镜像构建/安装、原生模型工具调用与 VM guest-only 文件代理属于集中验收
及原 M2-01/02 集成范围；本机测试不替代它们。
