# Harniqo contracts

组织请求限流在工作台受理请求前返回 HTTP 429、`QUOTA_EXCEEDED` 和可选响应头 `X-Harniqo-Limit-Scope: organization-requests`。客户端同时匹配三者时提示稍后重试，缺少该头时保留原有上传或运行额度提示。限流只说明本次请求未受理。查询回执受限时仍须保留原指令、附件和幂等键，不能据此判定之前的下发失败或自动重发。

`ConfigurationOption.memory_policy` 可取 `disabled`、`workspace`，指定时须同时提供 `tool_policy`。包含记忆策略的组合使用 v4 摘要。启用时须有匹配的 `workspace_memory` 能力证据，且 `SessionCapabilities.required_capabilities` 包含该能力。未声明策略的旧组合不会获得工作区笔记工具。配置和能力查询不返回笔记正文。

M4-05 的 `ConfigurationOption.skills` 是有序的项目内技能引用列表，每项仅包含 `name`、`version`、`sha256`。同名技能只能选择一个版本。指定技能时必须同时指定 `tool_policy`。版本和顺序进入 v3 配置摘要，旧组合维持原有摘要。技能正文由准备服务领取，不经工作台配置 API 分发。

M4-05 的 Hermes 配置组合支持可选的 `tool_policy`。指定时须同时提供布尔值 `read_inputs`、`clarify` 和枚举 `write_output`（`disabled` 或 `approval`）。客户端只提交已授权的组合 ID。会话的 `disabled_by_policy` 单列部署禁用项，保留原始版本能力证据。`missing` 只包含本次必需能力中无法满足的项。旧组合省略策略字段，沿用 v1 摘要。

平台升级暂停接单时，新指令、重跑、新比较与实验执行、新建运行准备及模型检查可能返回 HTTP 409 和 `PLATFORM_DRAINING`。该拒绝不触发自动重发。已接收的任务继续保留，支持按原键查询、查看进度、审批和取消。与单个部署的 `DEPLOYMENT_DRAINING` 分开提示，项目管理员不能修改全站接单状态。

M0-02 的机器可读契约初稿，版本 `0.1.0`。它定义接口形状和确定的生命周期。M1-06 已实现公开的身份发现，其他接口按任务清单交付。[契约 manifest](manifest.json) · [控制面身份发现](../../apps/control-plane/README.md)

## OpenCode 与 Octop 失败诊断

工作台在失败事件 `run.status_changed.payload.reason` 与任务快照 `recovery.category` 中使用相同分类。`native_authorization` 指原生服务拒绝请求，`model_authorization` 指模型提供方拒绝请求，`model_mismatch` 指原生模型与部署绑定不一致，`file_boundary` 指工作区或输出审批边界不符。`execution_deadline` 仅表示已启动的任务达到执行时限，宿主按原授权执行停止并确认写入进程退出。它不证明操作已回滚。客户端使用本地文案。分类不携带原生异常、凭据或路径。回执丢失时仍须等待状态核对，不能把它解释为已确认拒绝。

## Octop 完整服务目标

工作台以 `harness=octop` 标记完整服务，`native_session.native_id` 使用 `octop:` 加绑定的线程标识。纯文本预览配置接受有对应发布证据的 `new_session` 和 `native_resume`。显式启用文件审批的专用目标还需同时具备 `files` 和 `tool_approval`，沿用原有输入快照、审批和产物契约。原生完整服务已核对的计数使用 `source=octop_service_usage` 和 `precision=actual`，必须同时包含实际模型、输入、输出和与两者之和相符的总数。平台只在模型匹配且有该 Run 的单价快照时显示估算。未取得单轮计数时，用量记录为 `source=unavailable` 和 `precision=unknown`。底层 Harness SDK 和外部 ACP 委派不使用这一部署标识。

## 工作台项目范围

工作台的 deployments、deployment-projects、evaluation-projects、comparisons、tasks、tasks/search、approvals 和 input-requests 列表支持可选的查询参数 `project_id`，取值为项目 UUID。任务搜索仍用 POST 请求正文传递搜索词。指定项目后，控制面先在当前身份可见范围内筛选项目，再计算分页、未读数及通知。任务游标和 ETag 包含项目范围。省略参数保留原有的授权目录行为。项目选择不会授予任何权限。

## 工具审批

项目审批员或维护者使用 `GET /v1/workbench/approvals` 获取待处理请求和近期处理结果。提交者在自己的 Run 快照中读取 `pending_approvals`，提交权限本身不授予审批权。响应时沿用请求的 Attempt、租约、版本及参数摘要，向项目下的 `POST .../approvals/{approval_id}/responses` 提交一次性决定和幂等键。202 仅确认平台接收。执行端接收后状态为 `received`，回执不确定时为 `unconfirmed`。发生失效或冲突后重新读取请求。

## 工具和子任务进度

`tool.started` 支持带摘要及参数摘要值的完整事件。Hermes 只报告调用标识与工具名，使用 `parameters_observed=false` 分支，禁止附带参数摘要值或预览。此分支仅用于展示，不能据此批准动作。`subtask.updated` 只记录子任务标识和状态，原生完成事件缺少可识别结果时显示未知。客户端按平台事件序号重放，子任务结果不决定父任务结果。

使用 `GET …/runs/{run_id}/events?include_native=true` 查看留存的 `native_log`。Hermes 原生事件序号从零开始，过滤后的序号可能不连续。记录只保留原生消息、工具和子任务事件的允许字段，不含消息正文、推理、预览或工具参数。旧数据无记录时省略此字段。Runner 的 `native_logs` 与批内事件按位置一一对应，与事件在同一事务提交。

## 文件与单一来源

| 文件 | 作用 |
| --- | --- |
| [schemas/contract.schema.json](schemas/contract.schema.json) | JSON Schema draft2020-12 的 canonical definitions，所有对象均有封闭属性集 |
| [openapi.routes.json](openapi.routes.json) | OpenAPI 路径、认证和响应源文件，引用 canonical schema 名称 |
| [openapi.json](openapi.json) | 由定义和路由生成的自包含 OpenAPI3.1 文档；不能单独手工改 Schema |
| [run-lifecycle.json](run-lifecycle.json) | Run 状态迁移表、终态与必须满足的业务前置条件 |
| [fixtures/cases.json](fixtures/cases.json) | 人工构造的正向/负向一致性样例；没有真实业务内容或凭据 |
| [../../scripts/contracts/validate.py](../../scripts/contracts/validate.py) | Schema、OpenAPI、样例、迁移表、引用及生成产物一致性校验 |

OpenAPI API 路径仍为 `/v1`，它与契约草稿 SemVer 是不同维度。Schema 采用同文档 `$ref`；生成的 OpenAPI 也只使用同文档引用，不允许网络、任意本机文件或动态引用。`$schema`/`jsonSchemaDialect` 是标准方言标识，不是运行时网络下载指令。

所有路径的认证都显式声明。`/v1/auth/discovery` 公开 issuer 和客户端配置，默认使用 HTTPS，局域网联调可显式启用 HTTP。OIDC issuer 使用 HTTPS，桌面通过系统浏览器和 Authorization Code + PKCE 登录。用户 API 用配置 audience 的 Access Token，Runner Interface 用受控注册的 mTLS 身份。

桌面用 `POST /v1/handshakes`，已登记的 Runner 用 `POST /runner/v1/handshakes`。平台先核验对应的身份、归属和授权，再检查软件最低版本和双方契约版本的精确交集。仅当选中版本被双方明确列出时返回成功。执行代理和 Adapter 的版本由 Runner 在派发前核对；它们不借用用户或 Runner 的平台凭据。

执行连接器通过双向 TLS 返回 `ExecutionComponents`。新指令及每个输入文件使用 `RunnerInputRequest`，包含原租约、Runner 构建标识和连接器声明的两个组件。执行代理须满足平台最低版本，两个组件均须支持当前契约和受支持的软件版本系列。控制面在读取前复核。旧版仅带租约的请求返回 `VERSION_INCOMPATIBLE`。构建摘要用于标识实际模块，不能单独证明镜像可信。已有执行的停止、回执查询和回收沿用原授权。[协调升级](../../deploy/workbench/runner-api.md#execution-component-upgrade)

`POST /runner/v1/assignments/{assignment_id}/input/{file_id}` 可携带 `X-Harniqo-Input-Offset`。仅传连接器对当前 Attempt、快照和文件确认的已写字节数，十进制正整数且小于文件长度。首次请求省略，已写完的文件直接核验。响应为 200，回显相同偏移时正文从该字节开始，未回显时从文件起点开始。意外或不匹配的回显须拒绝。每次请求均核对当前租约和完整对象，连接器封存前再核对组装后的文件长度及 SHA-256。

项目部署管理入口先读取 `GET /v1/workbench/deployment-projects` 列出当前组织中可管理的项目，再读取 `GET /v1/organizations/{organization_id}/projects/{project_id}/deployments` 选择该项目中的部署。两者都支持 UUID 游标和每页 1–50 项。管理目录包含没有个人会话的管理员和没有部署的项目；个人工作台目录继续按本人的会话和执行权限返回。

平台使用 `GET /v1/organizations/{organization_id}/projects/{project_id}/deployments/{deployment_id}/admission` 返回当前接单策略、修订和当前成员的管理权限。获准成员使用 `PUT`、`Idempotency-Key` 和 `expected_revision` 变更策略。排空状态下，新命令收到 `DEPLOYMENT_DRAINING`，已受理命令可继续执行、取消及用原键查询。同键重放返回原操作回执；最新策略从 GET 读取。陈旧修订返回 `REVISION_CONFLICT`。恢复接单后仍须通过实际运行端健康和授权检查。

部署管理员使用 `GET /v1/organizations/{organization_id}/projects/{project_id}/deployments/{deployment_id}/lifecycle` 获取 `DeploymentLifecycle`。按 `checked_at` 展示同一快照的接单修订、部署版本、活动 Run、未释放的执行及就绪和已启用的目标数。仅当 `mode=draining` 且 `active_runs` 与 `unreleased_attempts` 同时为零时显示已排空。状态读取不锁定后续操作，接单变更仍须核对修订。就绪数不能替代成员权限和下发时的能力核验。

`kind=external` 表示由运维绑定的外部专用连接，提供固定的 `external_release_id` 和 `deployment_revision_id`。接单策略仅影响经 Harniqo 提交的新任务。外部连接不接受托管配置与实例准备请求，有管理权限的调用者会收到 422。客户端不得在类型未知时推断托管权限。

部署管理员可以在 `/lifecycle` 追加 `?include_connection=true`，核对外部连接的版本、摘要、使用范围、缺失能力和就绪状态。运维登记为待接入时，目录与接单策略返回 `connection_pending=true` 和 `mode=draining`。此时首次启用必须给 `PUT /admission` 传入 `mode=accepting`、当前 `expected_revision`、与 `external_release_id` 相同的 `connect_release_id` 和幂等请求头。服务端再次核对管理权限、成员授权、运行时版本、能力与执行节点心跳。普通恢复、版本不符或离线返回 409，能力不兼容返回 422。确认只改变接单状态，随后从当前策略和目录核对实际下发权限。

管理员在托管部署的 `/configuration/options` 分页读取获准组合，`PUT /configuration/draft` 保存所选 `option_id`，`POST /configuration/revisions` 首次发布草稿。两种写入都携带 `expected_revision` 和 `Idempotency-Key`。回执对应原操作，`GET /configuration` 给出最新草稿、发布快照和绑定状态。端点和凭据通过 UUID 引用。旧 Run 保留原配置修订，使用已发布配置的 Run 在快照中另外返回 `configuration_sha256`。请求指令或输出时，仍保留历史的任务可同时返回 `run.configuration_summary`，按创建时的发布修订与摘要提供配置模型、技能、工具策略、记忆策略和 MCP 清单。该记录不表示实际模型回执或当前授权。省略端点、凭据及技能正文。缺少明细时不得回填当前部署配置。

托管部署首次发布后，管理员通过 `GET /configuration/rollouts` 读取最近一次版本作业，使用 `POST /configuration/rollouts` 和独立的 `Idempotency-Key` 提交操作。同一键返回原回执，操作后重新读作业与配置。外部连接拒绝这些请求。

- `start` 需要草稿的 `expected_revision` 和 `option_id`。控制面在部署锁下暂停新任务并固定来源版本与目标配置摘要。与历史配置快照完全相同的目标会标出最近一次匹配的 `rollback_revision_id`。
- `advance` 与 `cancel` 需要 `job_id` 和 `expected_state`。发布前允许取消。处于 `draining` 时，活动任务和未释放执行都会阻止继续。发行包、适配器或镜像变更进入 `awaiting_data`，项目管理员无法自证数据兼容。缺少匹配记录时保留原配置，拒绝继续。
- 等待核验期间，`data_checked` 按当前发行登记重新计算。即使版本号相同，撤销后换新登记也会使旧记录失效。[运维核验](../../deploy/workbench/runtime-catalog.md#check-a-managed-version-change)支持同格式双向兼容核验，专用主机和受管虚拟机上的 Hermes 还支持[同类部署间绑定备份的迁移与回退](../../deploy/workbench/runtime-catalog.md#qualify-a-managed-hermes-transfer)。迁移时重新核对源工作区清单。客户端不能上传核验结果。只有准备主机验证归档、恢复成员工作区并返回对应回执后，控制面才接受实例绑定。
- 发布时复核模型验证、权限与配置。每次发布生成新修订，按当前获准的非分支成员创建实例准备记录。进入 `preparing` 后，必须核对新修订的所有适用成员均就绪，才能完成作业。取消或完成后保持暂停接单，由管理员单独恢复。

准备期间若固定的运行版本、配置选项或 MCP 安装不可用，作业返回 `dependency_blocked=true`，就绪成员数归零。即使成员总数为零，完成切换也会被拒绝。

实例未全部就绪或依赖不可用时，可向同一作业接口提交 `action=recover`、`job_id`、`expected_state=preparing`、`source_revision_id` 与 `target_revision_id`。服务端从原始修订恢复草稿，返回关联原作业的 `recovery_of`。原作业不再接受新命令，迟到的准备租约不能绑定已放弃的版本。恢复作业发布前若取消，取消回执仍描述被取消的作业，重新读取可获得带 `resumed_from` 的新准备作业。两种操作均保持暂停接单，原会话归属不变。

管理员通过 `POST /configuration/checks` 提交已保存草稿的 `option_id`、`expected_revision` 和请求头 `Idempotency-Key`，明确授权一次可能计费的固定模型请求。回执不明确时按原键重试。以 `GET /configuration` 中最新的 `model_check` 为准，`pending` 时只读轮询。检查限时 45 秒，每项目每分钟最多 10 次，已领取的请求不自动重发。草稿、平台代次和执行授权均匹配且最新检查在 10 分钟有效期内通过时才允许发布。验证缺失、失效或失败时，发布接口返回 `409 MODEL_CHECK_REQUIRED`。运行包能力和执行绑定仍独立核对。

管理员可通过 `GET /configuration/revisions` 按发布时间倒序读取不可变快照、发布人、时间与弃用记录，使用上页返回的部署修订 ID 作为 `cursor`。通过 `POST /configuration/retirements` 提交 `option_id`、`expected_revision` 及请求头 `Idempotency-Key`，永久弃用本部署曾经发布的组合。当前发布和草稿引用的组合须先替换。弃用递增编辑版本，保留发布快照、已有执行绑定和历史 Run。所有引用该组合的旧版本显示同一弃用记录。重新同步项目模板后，本部署仍禁止选择或再次发布它。其他部署的选项独立。

个人部署目录返回 `has_previous_sessions: true` 时，客户端可在会话运行列表传 `include_deployment_history=true` 读取该成员在同一项目部署下的历次运行。每条记录提供原 `session_id`，分页游标只适用于签发它的会话与查询范围。

项目部署管理员使用 `GET …/deployments/{id}/preparation-members` 选择已获准下发的成员，向同一部署的 `POST …/preparations` 提交成员和已发布修订 ID。列表、单条读取、重试与清理均在同一部署范围内。写操作携带 `Idempotency-Key`，重试和清理还需提供看到的准备记录版本。回执标识同一操作，随后从单条 GET 读取当前状态和诊断码。主机的文件路径、服务凭据和控制租约仅在运维端流转。

## 运行验证

锁定与正式验收环境为 Python3.12/Linux x86_64，目前仅此组合经过实测。锁中部分传递依赖要求 Python3.11+，不能根据两个直接工具包的最低版本推导整个环境支持 Python3.10。其他 Python/OS/架构需独立兼容验收。

从仓库根目录执行；先检查磁盘空间。使用项目虚拟环境，不依赖 Codex 特有路径或全局 Python 包。

```bash
df -h .
python3 -m venv .venv/contracts
.venv/contracts/bin/python -m pip install --require-hashes -r scripts/contracts/requirements.lock
.venv/contracts/bin/python scripts/contracts/validate.py --report .private/validation/contracts.json
```

验证默认不改源码、无须网络，显式启用 UUID、真实日历日期和 URI 格式校验。缺少依赖时 exit 2，校验不通过时非零退出；不会把跳过验证报告为成功。报告写入调用者指定位置，并区分契约验证与尚未通过的 live Harness/VM 验证。

某些精简 Ubuntu 环境没有 `ensurepip`，普通 `venv` 命令因此无法安装 pip。若系统已有支持 `--python` 的 pip（本项目验收机为 pip24.0），可使用以下无需 sudo、不会修改系统 Python 包的路径：

```bash
python3 -m venv --without-pip .venv/contracts
python3 -m pip --python .venv/contracts install --require-hashes -r scripts/contracts/requirements.lock
.venv/contracts/bin/python scripts/contracts/validate.py --report .private/validation/contracts.json
```

使用该路径前核对 `python3 -m pip --version` 和 `--help` 是否包含 `--python`。不要改用系统全局安装、`--break-system-packages` 或下载后直接执行未校验脚本。

`requirements.txt` 保留两个直接工具依赖的源需求；[requirements.lock](../../scripts/contracts/requirements.lock) 固定该隔离验收环境解析出的全部 20 个依赖版本及官方 PyPI SHA-256，排除 bootstrap pip。锁包含每版已发布发行文件的 hash，安装采用 wheel-only，避免源码构建临时拉取未锁定的 build dependency；没有 wheel 的目标应拒绝并单独处理，不静默退回源码安装。[来源记录](../../scripts/contracts/requirements.lock.provenance.json) 保存各版本的官方 metadata URL、metadata hash 与文件数量。

每次正式验收记录 Python 版本、`pip freeze --all` 和锁文件 hash。`pip freeze` 仅作环境证据，不直接覆盖公开 lock，以免把本机 bootstrap 或私有文件路径带入仓库。升级直接依赖时重新解析干净环境、从官方发行 metadata 更新完整锁并重跑验收，不能只更改某个 pin。安装需要访问获准 PyPI/镜像，验证本身不需要访问远程 `$ref`。

变更定义或路由后，用标准库生成再验证：

```bash
python3 scripts/contracts/validate.py --write-openapi
.venv/contracts/bin/python scripts/contracts/validate.py
```

生成操作会明确说明尚未执行验证。正向/负向样例不能代替真实 API、数据库事务、队列重复投递、VM 停止及原生协议测试。

## 关键语义

- 身份来自认证结果，不允许用户在 SubmitRun/审批响应中自选组织或 approver。路由 scope 还须与 Access、RLS 和记录归属核对。
- Command 幂等键的作用域为组织/项目、调用者和 operation；请求摘要覆盖目标路径资源及语义规范化后的输入。重放前重新授权，同键异目标或内容返回 `IDEMPOTENCY_CONFLICT`。提交响应丢失时先以原会话和同键只读查询 `run-submissions:lookup`。找不到已提交结果时仍可能有请求在途；需要重试时沿用原键、目标和请求。
- Trial 是计划单位，准入前可没有 Run；准入后关联一个逻辑 Run，重试增加其 Attempt。取消未获准 Trial 可以没有 Run。Attempt 不同时持有 trial_id/run_id 两个执行归属。
- 排队时 Run 可以还没有原生会话；进入 running/waiting 状态时必须已有原生绑定和活动 Attempt。终态必须有 ended_at；终态不再向运行态迁移。重跑创建新的逻辑执行或按明确可重试规则创建新 Attempt，不改写历史成功/失败。
- `Run.succeeded` 表示 Agent 执行生命周期完成，业务成功由独立 VerificationResult 决定。Verifier 错误不能同时给业务成功分数。
- 工作区 VM 缺少终态结果时，`RunnerVmStoppedRequest` 的 `abandon=true` 随宿主签名停机证明提交。若已写入启动意图，`interruption` 提供原生 `native_session_id` 与 `native_run_id`，或仅提供 `unconfirmed=true`。未尝试启动或旧版 Runner 可以省略该字段。未派发 VM 和已有结果的回执都不能附加中断信息。重传须保持相同的任务、证明与中断事实。缺少原生用量时保持未知。
- Runner 上报的 `SourceEvent` 绑定 Attempt、流和租约。`attempt.result_observed` 报告原生结果，平台结合受信的执行核对决定终态。平台在业务事务内提交权威状态事件，首次受理在没有 Attempt 时写入 `accepted`、revision 1 和 seq 1。客户端收到的 `EventEnvelope` 携带平台分配的 event_id/seq，且只有 `platform` 或 `source` 一种内容。原生未知事件通过受限原始对象引用保留。
- `text.preview_delta` 和 `text.delta` 都用 `block_id` 和 `text` 传递增量。前者呈现 Harness 实际发出的临时消息，按持久游标去重后展示。最终已确认的回复由 `text.delta` 独立构成，正文和快照只拼接这一类事件。已按 `text.delta` 读取终态回复的客户端可以沿用原有逻辑。新客户端在显示最终回复时用已确认正文替换预览。
- Run 的 `GET /stream` 使用 Bearer 认证的 SSE。每条消息的 `data` 是一个完整的已提交 `EventEnvelope`，`id` 等于该 Run 的 `seq`。心跳是无游标的注释。客户端应用事件后保存游标，用 `Last-Event-ID` 或 `after` 恢复订阅，同时发送两者时数值须一致。订阅中断保留已应用的游标，下一次连接可按 HTTP 状态处理授权和历史恢复。
- `GET /v1/organizations/{organization_id}/projects/{project_id}/budget` 由具有项目读取权限的成员查询，返回数据库观测时间、策略标识、项目受理次数和并发预留。组织限额仅给出是否用尽的标志，不返回其他项目用量。剩余次数为 `run_limit - admitted_runs`，可用并发位为 `max(0, concurrent_limit - active_reservations)`。失败与取消仍计入受理次数，待停止确认和状态核对中的任务继续占用并发位。读取不产生预留，提交时仍由同一事务复核。设置金额策略的项目另返回 `spend`，包含单一币种、准入上限、每次预留、当前预留、已对账金额和待结算次数。可用金额为 `max(0, amount_limit - held - settled)`。项目未启用时省略该字段。
- Run 快照的 `events_pruned_through` 表示已过保留期的最大连续事件序号，范围从 0 到 `last_seq`。桌面时间线从最新留存页开始，每次读取至多 4 个事件。日志字段仅展示获准标识、时间、类型、状态、工具摘要与文字长度。正文、工具参数和租约信息不进入日志视图。快照与事件请求之间发生清理时，客户端显示过期提示并可重新定位。
- 读取带指令或输出的 Run 快照时，已绑定的执行尝试通过 `execution.attempt_id` 返回。仅在执行回执匹配该运行的工作区、原生会话、实例代次与 Harness 发布版本后返回 `execution.native_run_id`。缺少原生运行回执时，`run.native_session` 仅表示已分配的会话。终态清除活动尝试后仍可按原始归属查看执行记录。
- 请求带原始指令或最终输出的终态 Run 快照时，`activity.tools` 按事件顺序返回最近 12 条仍在保留期的工具调用摘要，仅含调用标识、结果状态和耗时。`has_earlier` 表示还有更早的留存调用，`pruned` 表示部分事件已过保留期。二者独立于采集状态 `activity.state`（终态事件中的 `activity_state`）。`closed` 表示原生流正常结束，`limited` 表示达到上限，`truncated` 表示存在缺口，`unavailable` 表示未确认流完整性。未关联原生执行时可省略状态。最终回复独立保存，不能由预览或工具摘要推断。
- Run 的 `GET /usage` 按 Attempt 分页，返回当前主体获准读取的模型与环境用量。`records` 的每项绑定 `attempt_id` 和原生 Run 标识 `source_id`。`precision=actual` 表示该原生 Run 明确报告了对应的 token 数，缺少的 input、output 或 total 保持缺失。会话级累计值无法归因给单次 Run。`precision=unknown` 表示已记录此次 Attempt，但尚无可归因的数量。收到相同原生 Run 的明确报告后，读口优先返回其中的实际计数。客户端可用 `next_cursor` 续读后续 Attempt。
- 运行用量页的可选 `spend` 表示本次运行的整笔预留与对账状态。各页重复该快照，不能跨页相加。`reserved` 已预留，`released` 表示没有进入执行且已释放，`awaiting_bill` 继续保留预留。仅 `settled` 带经运维核对的模型、环境及合计金额和时间。更正账单返回最新结果。明细只对仍有项目读取权的该运行所有者可见。金额以最多 12 位小数的十进制字符串传递。
- `gateway` 是当前 Run 的受管模型网关额度快照，在各页重复呈现，不能跨页累计。工作区 VM 在受理时固定请求次数、单次输出上限和累计输出预留上限。已授权请求数减已确认响应数代表仍在处理或回执缺失的请求数。授权按请求上限预留输出，响应较短或回执不明都不退回本次额度。迁移 036 后受理的 VM 运行还会返回 `max_tool_steps`、`authorized_tool_steps`、`max_input_tokens` 和 `reserved_input_tokens`。四项一起出现。每次工具调用独立授权，输入按规范化请求 JSON 在调整输出上限前的 UTF-8 字节数估算，每字节预留一个 token。`last_denial` 区分调用次数、输出、工具步数或输入额度不足。首次超限后阻止该 Run 的后续授权，已授权的操作可能继续。旧记录缺失的计数保持未知。无网关记录时不推断限额，也不把预留当作实耗。直接接入模型和供应商费用不受该上限约束。
- `environments` 记录平台对工作区的独占分配，一次 Attempt 一项，可以早于模型回执。起止时间来自平台数据库时钟，按毫秒截取。仅在起止时间齐备且顺序有效时给出 `duration_ms` 和 `precision=actual`。等待停止确认、旧记录起点缺失或时钟回拨时保留未知时长。可选 `limits` 来自冻结配置，代表额度。环境时长和额度均不代表 CPU 实耗或供应商账单。两类记录共用同一 Attempt 游标，无环境记录时省略 `environments`。
- `cost.precision=estimated` 代表受理时绑定的[运营方价格版本](../../deploy/workbench/README.md#publish-a-versioned-price-estimate)。单价和金额使用十进制字符串，返回币种、来源和版本。模型费按输入与输出分别乘以每百万 token 单价后相加再除以一百万。实际模型与配置不符、缺任一分项、已知总量和分项不一致时费用未知。环境费按每秒单价乘占用毫秒数再除以一千。改价和撤价仅影响之后受理的任务。没有计价依据时只返回 `cost.precision=unknown`，不提供金额和币种。估算不代表已结算或已设置金额上限。
- committed ACK 是每 `(attempt_id, stream_id)` 的最高连续提交序号。Schema 只能限制其整数形状，不能证明它没有越过缺口；平台必须根据持久记录计算。
- 会话历史按 Run 的受理时间倒序读取，同一时刻按 Run ID 排序。客户端使用上一页的 `next_cursor`，每一页都复核当前主体的项目读取权限。部署目录使用 `include_history=true` 时同时返回可读目标和当前提交可用性。Run 快照使用 `include_prompt=true` 时带回原始指令；`include_output=true` 且已有持久正文投影时返回 `output`，包含最多 262144 字符的 `text`（可为空）与安全整数 `through_seq`。投影和 Run 在同一数据库快照读取，`through_seq` 必须等于该快照的 `last_seq`；此跨字段关系须由运行时验证。缺失 `output` 不能解释为空回复或据此跳过未读事件。
- 事件游标超出保留窗口返回 HTTP 410、`CURSOR_EXPIRED`、`retry_class=after_reconciliation`。客户端重新授权请求 `include_output=true&include_prompt=true`，获取同一数据库快照内的 Run、正文、当前可见待处理交互和 `last_seq`；用投影**替换**本地正文并重设游标，再补取后续事件，避免重复拼接或从已裁剪的事件恢复空回复。每类交互最多 32 条，平台在创建时限制数量，快照必须完整返回当前可见范围。已过期或不再属于当前 Attempt 的交互不能用于响应。
- 相同 Workspace 的连续 Run 可以保留状态且只允许一个写者；Assignment/Grant 绑定平台恢复 epoch、工作区、实例、owner、租约代次和 scope。新操作逐次核对撤权与当前代次。
- `DeploymentRevision` 固定部署归属、两个发行包、集成模式、配置修订和执行目标；RuntimeInstance、部署能力、提交请求、Run 及 Assignment 均关联该修订。受理和派发前分别核对修订、配置和目标，避免排队中的 Run 误用替换目标。配置或目标改变须创建新修订并重新解析能力。未知的必需能力拒绝派发。`strong_stop` 要求该修订的 `reliable_stop` 为 supported，且满足后端的资源停止保证。受管不可信 KVM 要求 `workspace_vm`；外部服务至少需有独立可验证的 `process_tree`，并只操作该执行获准的资源。原生 abort 或断开流最多提供原生逻辑停止证据。
- `StopReceipt` 的 stopping/reconciling 返回 `stop_confirmed=false`，cancelled 返回 true。已确认终态不因迟到取消或完成而改写；终态前修订不符且无幂等重放结果时返回 `VALIDATION_FAILED`，客户端读取当前快照。Attempt 的 stop_evidence_id 引用受信资源证据。未启动取消须原子关闭或隔离仍可生效的派发，失联时保持 reconciling。
- 工作台的历史列表可返回独立的 `can_stop` 权限；运行端离线造成 `can_submit=false` 时仍可受理获准取消。旧服务未返回此字段时，客户端不推断它支持取消。用户停止接口仅接受 `user_requested`，管理/预算/策略原因需要独立授权；同键重放保留命令 ID 并返回当前状态，客户端继续以 Run 快照确认终态。
- 交互响应以服务端时钟和当前 Attempt、租约、请求修订、摘要、权限为准。已过期或被替换的交互返回 `INTERACTION_EXPIRED`，不再触发动作。重放前仍核验当前权限，已提交的相同响应只读回执。
- 输入和产物上传收到字节不等于 ready，必须再次完成对象存在/hash/大小校验。用户不能选内部 object key。下载由代理逐次授权，不对用户暴露内部长期签名直链。
- M2-07 用户上传只接受 `purpose=input`，使用获准主体的 `Idempotency-Key` 预备上传，再以精确 `Content-Length` 传输二进制并完成读回校验。`POST .../input-snapshots` 接受去重、有序的 `upload_ids`（最多 16 个），幂等地冻结为 `InputSnapshotResponse`；其中 `files` 仅含内容摘要、大小、类型、文件名和逻辑 ID，不含对象 key。工作台 `can_upload` 是当前目标权限与平台配置的能力提示，每次请求仍重新授权。`GET .../runs/{run_id}/artifacts` 返回 canonical `ArtifactList`；文件下载支持单个字节范围，非法或不可满足范围返回 416，每次续传重新认证，活动传输持续复核撤权。
- 所有金额使用十进制字符串；unknown 用量不得填 `0`。Server 提交的实际费用不因旧租约拒绝状态写入而丢弃。
- 草稿响应只接受所协商版本的字段，未协商新字段不默默生效；新增稳定字段的协商/降级在 M0 冻结。Handshake 可携带语法正确的未知版本，服务端无交集时返回 `VERSION_INCOMPATIBLE`，不能把它误判为坏 JSON。

## 不能由 Schema 证明的条件

以下是 M1/M2 与准入验证的必选测试，本轮格式校验不宣称它们通过：

| 必须实现的行为 | 对应证明 |
| --- | --- |
| 资源归属、角色、撤权、复合 FK 与连接池隔离 | 真实 Access/RLS 与跨组织/项目负向测试 |
| 授权复核、Run/Command、预留、job 同事务接受 | 真实 PostgreSQL/pg-boss 提交与回滚及重复投递 |
| Assignment 与 Grant 的 scope/owner/epoch/代次匹配，时间窗有效 | 当前平台记录及受信时钟检查，不能只验 JWT 过期 |
| Approval 参数摘要、有效期、当前 Attempt/授权版本、响应唯一性 | 重新查当前动作并原子 CAS；审批者来自认证身份 |
| InputResponse 与当前问题 kind/choices 对应、无重复 question_id | 当前 InputRequest 和业务约束检查 |
| SourceEvent/Envelope 的 run/attempt/scope 一致 | 当前 Assignment 校验及状态事务，guest 不能直接决定终态 |
| contiguous ACK、批次字节限制、快照/last_seq 一致 | 持久流与缺口重传测试、同一数据库快照、入口字节配额 |
| 停止、旧写者 fencing、恢复后的新 epoch | 真 VM/原生服务核对；失联不自动启动第二写者 |
| 对象真实 hash/大小、同一 owner、孤儿回收与撤权下载 | 真对象存储及 DB 失败/回滚、活动流撤权测试 |
| Trial 唯一矩阵、Agent Run 与 Verifier 归属、180 项不丢失 | 实验 manifest 与持久约束、独立评分和预算对账 |

## 显式会话分支

部署目录的 `harness` 与 `SessionBranchRef` 的 `source_harness`、`target_harness` 共用 `WorkbenchHarnessId`。原生驱动和符合命名约束的 `plugin-*` 都可出现在来源和目标记录中。此字段用于标识，实际准入仍由项目权限、部署绑定、可用能力和工作区状态决定。

同项目下，先用 `GET runs/{runId}/branch-inputs` 列出本人原始输入。以目标部署的主会话为路径，向 `POST sessions/{sessionId}/branches` 提交已结束的来源 Run、是否携带原指令、可编辑摘要及选定的文件 ID。使用独立幂等键重试同一请求。创建操作不会下发指令。

用 `GET /v1/workbench/deployments?include_history=true` 读取目标的 `handoff_mode`。受管目标（`managed`）新建子会话和独立工作区。专用目标（`fresh`）仅在切换 Harness 时允许明确提交 `reserve_fresh: true`，以独占未运行过的新会话；回执中的 `session_id` 与目标主会话相同，`reserved_fresh` 为真。预留后（`reserved`）可从目标重新打开，首轮下发须带匹配的 `handoff_source_run_id`。后续指令省略此字段，同键重试保留原请求。旧页面误发或以新键重复首轮均返回 409。已使用或没有独立新会话的专用目标（`unavailable`）无法接收另一条交接，原会话仍可按权限继续使用。

通过 `GET deployments/{deploymentId}/branches` 分页查找分支，`GET sessions/{sessionId}/branch` 读取来源、准备状态和新工作区。核对来源与目标 Harness 后向新会话提交 Run。专用会话已提前准备，交接记录中 `preparation` 为 `null`。携带所选文件时显式指定 `transfer.id`，后续无附件时使用新会话自己的空快照。源工作区、隐藏记忆、凭据和原生会话身份不随分支转移。

## 冻结条件与资料

M0-02 的 Interface 草稿供后续实现使用。正式准入冻结仍须结合 M0-03/04 的真实原生能力和 M0-05 的真实隔离验证，见[有限对账及剩余条件](../../research/m0-contract-admission.md)。当前 `0.1.0` 草稿尚无上线调用方；状态事件和快照改动属于首次冻结前的修订。对外支持须逐项实际验收。

规范和依赖来源：[JSON Schema draft2020-12](https://json-schema.org/draft/2020-12)、[OpenAPI3.1](https://spec.openapis.org/oas/v3.1.0)、[jsonschema4.26.0/MIT](https://pypi.org/project/jsonschema/4.26.0/)、[openapi-spec-validator0.9.0/Apache-2.0](https://pypi.org/project/openapi-spec-validator/0.9.0/)。

Runner 登记使用一次性票据和本机签发请求。握手、容量心跳、领取、续租、输入和终态回执要求有效的 Runner mTLS 身份。每个领取请求使用可恢复的请求 ID 和已证明的运行实例。运维撤销接口另核对运维证书及完整归属。[配置与使用](../../deploy/workbench/runner-api.md)

### 跨会话任务

`GET /v1/workbench/tasks` 按当前组织、账号和可读项目返回个人任务。每次条件请求重新检查权限，再判断 ETag。筛选与分页不改变总未读数。文本搜索使用 `POST /v1/workbench/tasks/search`，搜索词只放在请求体。游标绑定当前账号、组织、筛选条件和搜索词。

任务页的提醒最多返回 20 项，包含有权处理的待办和近两分钟内未读的结束或待确认事件。提醒不携带指令、文件名或回答内容。审批和提问仍经各自的受控接口读取和处理。对项目下的 `runs/{runId}/read` 提交当前 revision 可重复确认已读。版本过期返回 409，客户端应重新读取任务，保留新版本未读状态。

### 失败诊断和交互式再次执行

读取带指令或输出的运行快照时，`recovery` 提供诊断类别、最后保留的事件时间及可选的前后运行关联。执行状态核对期间不允许再次执行。模型类别只描述最近一次有对应证据的请求，网关没有响应状态时不推测供应商错误。

对符合条件的最新失败运行，用户确认外部影响后，可向项目下的 `POST runs/{run_id}/rerun` 提交 `expected_run_revision`、`acknowledge_side_effects: true` 和独立的 Idempotency-Key。只从原运行读取指令、配置、预算策略、能力要求与文件快照。202 仅表示受理。回执丢失先重新读取来源运行的 `next_run_id`，需再次确认时沿用原键。不同键尝试重复创建后继返回冲突。每次操作重查权限。

交互式重跑创建关联的新 Run，调度时产生独立 Attempt。原终态不可逆，旧审批不复用。此操作不适用于批测 Trial 内部的基础设施重试，后者仍由同一逻辑 Run 管理其 Attempt。

### Runtime discovery

Authenticated `GET /v1/workbench/harness-releases` returns a UUID-cursor page of non-secret release manifests and the ConfigurationOption schema as inert JSON text. `GET /v1/organizations/{organization_id}/projects/{project_id}/sessions/{session_id}/capabilities` requires project read access and personal Session ownership. A null release indicates no matching declaration. The server recomputes effective requirements on submission, combining the deployment policy, file snapshot and command's required_capabilities. See [catalog administration](../../deploy/workbench/runtime-catalog.md).

### 项目 MCP 安装目录

部署管理员通过 `GET /v1/organizations/{organization_id}/projects/{project_id}/mcp-installations` 分页读取本项目的安装记录。按 `installation_id` 排序，使用 UUID 游标，每页 1–50 条。返回服务版本、协议、工具及依赖技能摘要、路由与清单摘要、端点和版本化凭据引用、初次验证与撤销时间。已撤销记录保留供历史追溯。安装目录不授予运行权限。服务端操作见[安装与撤销](../../deploy/workbench/README.md#register-a-remote-mcp-service-for-one-project)。

### MCP 运行授权

`ConfigurationOption.mcp` 可绑定一至四份不同的已验证安装记录，要求显式 `tool_policy`。每份记录固定安装 ID、清单摘要、服务名、版本和工具名顺序。部署需包含安装依赖的全部技能版本。带 MCP 的配置使用 v5 摘要，旧组合保持原摘要且不自动获得权限。发布要求受管 Hermes VM 提供 `mcp_tools` 通过证据。客户端从 `SessionCapabilities.mcp` 读取授权范围，缺少证据或安装已撤销时禁止下发。凭据及真实服务地址仅由宿主网关解析。

### MCP 成员授权状态

安装目录的 `oauth_scopes` 表示每位成员须单独同意的完整范围。省略该字段的安装使用原项目凭据。安装清单和路由摘要同时固定该策略，修改范围后须重新安装并发布新修订。

`SessionCapabilities.mcp_authorizations` 仅返回当前成员、当前部署修订下的 OAuth 安装。每个安装最多出现一次，`installation_id` 必须匹配 `mcp`，`scopes` 沿用安装顺序。未授权时 `grant_id` 为 null，且 `missing` 包含 `mcp_tools`。非空 ID 只表示平台已记录授权，不能单独调用工具，也不保证上游仍接受该令牌。缺授权的提交返回 422 / `CAPABILITY_UNSUPPORTED`。撤销后旧 Run 不会自动使用后续授权。

### 从会话发起或撤销 MCP 个人授权

`POST .../sessions/{session_id}/mcp-authorizations` 接受 `McpConsentCommand`，返回 `McpConsentResult`。三个动作均绑定会话所属成员、部署修订、安装 ID 和清单摘要。

- `prepare` 提交 S256 challenge，返回票据、公开客户端 ID、授权端点、资源地址和权限范围。票据在三分钟后失效，同一会话、同一安装的新票据替代尚未交换的旧票据。
- `complete` 仅在主进程核对回调 state 后提交一次票据、授权码、verifier 和本机端口。服务端重建回调地址并核对 challenge，换取凭据后复核权限并激活。禁止记录正文或自动重试。结果不明确时刷新能力。
- `revoke` 传入当前授权 ID。重复撤销不会触及后续授权。返回 `cleanup_pending` 表示本地授权已撤销，上游清理待重试。撤销不回滚已发出的调用。

桌面页面只能传入部署、会话、安装和当前授权 ID。浏览器地址、票据、授权码和 verifier 不经渲染层，供应商令牌不发给桌面或 guest。

## Single-task comparison plans

Under `/v1/organizations/{organization_id}/projects/{project_id}/comparisons`, POST `/preview` with `ComparisonDraft` to resolve 2–16 distinct published targets belonging to the caller. Use a project input snapshot or null and select `harness` or `configuration`. A successful preview may contain blockers. POST to the collection with the same draft and returned `snapshot_sha256` only after resolving blockers. Include `Idempotency-Key` on both requests and reuse the creation key only to recover the same save. A changed snapshot requires a fresh preview. Configuration mode records differences but preserves mandatory permissions, file, approval and budget constraints.

GET the collection with optional `cursor` and `limit` or GET `/{comparison_id}` to retrieve the immutable project record. Plans expose pinned IDs and policy facts without credentials. Preview and save do not reserve funds, start a Run or grant access to another member's files.

Preview and save check the remaining project and organization Run allowances (`project_quota`, `organization_quota`), concurrency ceilings (`project_concurrency`, `organization_concurrency`) and available funds after holds and settlement (`spend`). The snapshot freezes policy terms. Changing balances alone leaves a valid plan unchanged as long as it still fits. The first start checks again. Changed frozen terms return `REVISION_CONFLICT`. Insufficient capacity returns `BUDGET_EXCEEDED` with no jobs created. After restoring capacity the caller can retry using the same key. Each candidate still checks its limits at admission, so later contention may prevent individual Runs.

### Execution and recovery

GET `/{comparison_id}/execution` on the comparison collection returns `ComparisonProgress`. An empty list means the plan has never been started. Candidates remain in the original order. The root session identifies the candidate. The assigned session is an isolated workspace. A Run ID appears only after successful admission.

POST to the same path with an idempotency key and `ComparisonCommand`. Send `action=start` and the reviewed snapshot digest to start once. Send `action=cancel` with that digest and the selected `root_id` to cancel one candidate. Both commands return current progress on replay. Reusing a key for another action fails. Only the creator with current submission rights may control the execution. Project readers can inspect progress. `stopping` and `reconciling` remain nonterminal.
### Recover a comparison rerun

Send GET `/v1/organizations/{organization_id}/projects/{project_id}/comparisons/{comparison_id}/rerun-receipt` with the original `Idempotency-Key`. Use the source comparison ID. The lookup checks current membership and only returns the requesting author's committed rerun of that source. It never starts work. A `NOT_FOUND` response may also mean the original submission is in flight. Retry only after explicit confirmation, with the original key and unchanged snapshot. Changing the selected preset cannot redirect a recovery. Reopening a project or signing in again never automatically resubmits a comparison.

## 任务集导入与发布

从 `GET /v1/workbench/evaluation-projects` 读取当前组织的可读项目和授权。以下路径均相对于 `/v1/organizations/{organization_id}/projects/{project_id}`。两个 POST 均需要 `Idempotency-Key`。预览和发布只对项目维护者开放。

1. `POST /datasets/preview` 接收 `DatasetImport`，校验内容后返回任务摘要、拟发布版本、上个版本 ID 和完整内容哈希。预览不创建版本。
2. `POST /datasets` 提交原始 `dataset` 和预览返回的 `sha256`、`previous_id`。同一项目导入相同内容返回原版本，包括曾经发布的旧版。相同名称下的修改创建后继版本，改名创建新的版本序列。并发提交不同内容时，落后的一方需重新预览。响应丢失时用相同请求键及内容重试。
3. `GET /datasets` 按发布时间倒序分页。`GET /datasets/{dataset_id}` 查看指定版本的任务样本。项目读者可见名称、许可、任务数、版本、发布身份、保密标记和内容哈希。保密版本对非维护者返回 `tasks: null`。避免在名称和许可字段包含业务数据。修改保密设置只影响新版本。

### 导入样例

```json
{
  "name": "示例计算",
  "license": "MIT",
  "confidential": false,
  "tasks": [
    {
      "id": "sum",
      "prompt": "计算 15 加 7，只返回整数。",
      "files": [],
      "require_approval": false,
      "success_condition": "去除首尾空白后与预期文本完全相同。",
      "verifier": { "kind": "exact_text", "expected": "22" }
    }
  ]
}
```

客户端单个文件上限为 1 MiB，使用 UTF-8。任务数为 1 到 500，同一任务集内 ID 唯一。每项最多 16 个输入文件，填写 `filename`、`size_bytes`、`sha256` 和标准带填充的 `base64`。文件名不能含路径或在规范化、忽略大小写后重名。哈希基于原始字节。输入摘要固定指令和有序文件元数据，评分摘要固定成功条件与评分规则。完整内容摘要还覆盖名称、许可、保密标记、任务顺序和审批要求。所有对象键按 UTF-16 代码单元升序排列，紧凑 JSON 的 UTF-8 字节计算 SHA-256。

`exact_text` 提供 `expected`，`artifact_sha256` 提供 `filename` 和 `sha256`。`file` 采用 `DocumentVerifier`，指定单个输出文件的 `filename`、与扩展名匹配的 `format` 及 1 至 16 个有序且不重复的 `checks`。见[规则与示例](../../apps/runner/evaluation/README.md#文档结构评分)。`code` 可采用 `CodeVerifier`，指定 `.py` 文件、`runtime` 为 `python3.12`，以及 1 至 8 组有序 `cases`。每组 `stdin` 互异，`expected` 为标准输出，两者分别限 8192 个字符。见[代码测试评分](../../apps/runner/evaluation/README.md#代码测试评分)。`browser` 可采用 `BrowserVerifier`，指定 `page_sha256` 和 1 至 16 项 `checks`。唯一输入 `page.html` 限 128 KiB，内容为 UTF-8，须与摘要一致。见[浏览器目标状态评分](../../apps/runner/evaluation/README.md#浏览器目标状态评分)。历史 `file`、`code`、`browser`、`judge` 引用及 `human` 提供独立评分版本 `version_id` 和 `sha256`。导入只验证引用格式。具体评分版本的可用性和匹配性由实验预检与评分服务核实。预览和读取响应均不返回标准答案、隐藏测试或附件正文。任务集发布不会启动模型、执行脚本或自动批准工具。
## 独立工作区可用量

`POST /v1/organizations/{organization_id}/projects/{project_id}/execution-workspaces/preview` 使用当前账号的访问令牌和 `Idempotency-Key`。请求包含 `platform_epoch` 和 1 至 32 个候选的根会话、发行包、部署修订、配置修订及配置摘要。只允许查询本人在当前项目有读取、提交权限的根会话。重复根会话拒绝，跨项目或越权时整批失败。平台代次不符返回 409。

按请求顺序返回根会话及状态。`dedicated` 提供当前未分配且健康的独立实例数 `ready` 及其中支持文件的数量 `files_ready`。`managed` 按需创建。`unavailable` 表示原部署或配置已无法匹配，不披露新配置。响应不含子会话、工作区标识和提供方地址。查询不分配资源，返回值不进入对比快照或实验清单摘要。

实验预检可同时传已发布的 `dataset_id`。响应的 `grading.dataset_id` 绑定该任务集版本，`grading.versions` 按主评分及附加评审使用的程序版本去重。每项包含 `version_id` 和 `available`。缺少对应版本表示无法核对。未指定任务集的对比请求沿用原格式。

`available` 估计本项目、当前平台代次下可用于新请求的一次性资源。只统计有有效心跳、证书及正容量的评分端上已启用且从未领取的资源，再减去同版本仍符合领取条件的排队请求，最低为零。已领取、过期或已完成的资源均不再计入。此值不反映即时并发数，不能保证后续 VM 启动或模型可用。接口不返回评分机、请求人、租约和隐藏答案。

## 实验清单与计划试验

项目级 `POST /experiments/preview` 和 `POST /experiments` 使用同一项目身份与各自的 `Idempotency-Key`。平台每次检查读取和提交权限。第一步提交 `ExperimentDraft`，第二步提交相同的 `draft` 和预检的 `sha256`。确认时重新读取已发布版本、授权、能力与预算，条件变化时返回冲突。确认响应中断后以原键和原内容重试。新实验使用新的 `experiment_id` 和确认键。已保存实验可由有项目读取权的成员通过 `GET /experiments` 分页列出，通过 `GET /experiments/{experiment_id}` 回读。

清单按任务集版本内顺序、草稿中的个人根会话顺序、重复序号展开。三个下标和试验序号从 1 开始。`(experiment_id, ordinal)` 是试验身份，等价的唯一坐标是实验、任务位置、候选位置与重复序号。每次最多选择 32 个不同部署，重复 1 到 100 次，单份清单最多 4096 项。预检保留不兼容的坐标和原因。全部不兼容时无法确认。缺少项目权限或引用了无权访问的会话时拒绝请求。保密任务只显示位置、内容摘要、评分类别及所需能力，不返回原始任务 ID、文本、附件名或答案。

- `baseline` 只允许稳定集成参与。`reliability` 单列可靠性实验，`exploratory` 允许预览阶段候选。用途进入清单摘要。
- 每个候选固定发布身份、模型端点引用、参数、工具和网络策略、环境与资源版本，初始记忆为空。可选的全体审批要求只能加强任务已有要求。文本匹配、产物摘要、文档结构、Python 用例和浏览器重放按各自的程序版本固定，外部评分版本保留 ID、材料哈希和评分条件摘要。在独立评分服务确认可用性前标为 `verifier`，不可执行。
- `max_runs` 和 `max_spend` 是实验限额。金额为项目币种十进制字符串，最多 12 位小数。规划预留只计算兼容项。启用金额策略后，`planned_hold` 为兼容项数乘 `per_run_hold`，再加 `verification_count` 乘 `per_verification_hold`。客观评分与模型评审分别计一次，只有模型评审的任务也只计一次。旧清单可以缺少这两个评分字段。有金额策略但未发布评分额度时，新实验预检返回 `unpriced_budget`。确认清单不扣费也不启动任务。实际准入仍须复核并预留。
- `estimate` 为每次运行的输入输出 token 和环境秒数假设，未填时为 null。候选费用按本候选兼容次数及冻结费率计算，模型和环境分别显示。无报价的部分为未知。不同币种不合并。此估算不包含评分和重试费用。
## 实验执行

项目路径下的 `/experiments/{experiment_id}/execution` 支持 GET 和 POST。读取返回原计划顺序的全部 Trial、运行状态、当前 Attempt、等待或失败原因和调用者的控制权限。`finished` 仅表示执行阶段已结束，评分结果独立记录。成功的 Trial 可携带 `verification`，对应最终确认的 `attempt_id`。评分进行时状态为 `pending` 或 `running`。终态为 `passed`、`failed` 或 `verifier_error`，附带 `reason`。文档或浏览器目标完成检查后返回按导入顺序排列的布尔数组 `checks`。浏览器目标不匹配返回 `state_mismatch`，操作格式无效或控件不可操作分别返回 `invalid_actions` 或 `action_unavailable`，后两者无检查数组。代码测试按输入顺序返回 `verdicts`，仅包含 `passed`、`wrong_output`、`runtime_error`、`time_limit` 或 `output_limit`。有失败用例时原因为 `tests_failed`。不返回用例内容和进程输出。缺少文件、源码超限或格式无效时只有原因，没有逐项结论。评分异常不计零分。

写入需要实验作者的提交权限、`Idempotency-Key` 和 `ExperimentCommand`。命令绑定已保存清单的 `sha256` 与最近读取的命令修订号 `revision`。初始修订号为 0，每次接受新命令增加 1。回执丢失时用相同键和正文重试，返回当前进度。复用键但改变正文或用旧修订号提交新命令会冲突。

- `start` 从已保存计划派发兼容项，不兼容项继续计入计划数量。
- `pause` 阻止新 Run 准入，`resume` 恢复派发。已受理 Run 仍受执行端、预算和审批约束。
- `cancel` 可在运行或暂停时提交。未准入项立即取消，已准入项沿用 Run 停止协议，存在未确认的运行时保留 `cancelling`。
未准入的 Trial 通过 `ExperimentProgress.items[].issue` 标明当前等待原因。`ORGANIZATION_CONCURRENCY`、`PROJECT_CONCURRENCY`、`EXPERIMENT_CONCURRENCY` 和 `PROVIDER_CONCURRENCY` 表示对应层级没有空闲名额。`PROVIDER_INTERACTIVE_RESERVE` 表示批量执行已达到服务商配置的批测上限。`PAUSED` 表示作者已暂停派发。等待原因会随资源变化，不能计为执行失败。进度响应不披露其他项目用量、账号标识或配额组成员。

`ExperimentDraft.retry_undispatched` 可选，缺省关闭，随实验清单一起固定。启用后，远程 Runner 在首次未获启动授权即过期，或 Broker 签名确认 VM 从未下发且没有执行记录时，最多再尝试一次。已授权执行仅发生超时不能触发重试。原 Trial、Run、预算预留和网关计数保持不变。

触发后，进度项保留 `retry`。`first_attempt_id` 和 `attempt_id` 分别指向首次及第二次尝试，`reason` 区分 `never_authorized` 和 `not_dispatched`，`first_environment_ms` 为首次环境占用毫秒数。外层 `attempt_id` 仍只表示当前活跃尝试，终态时为空。两次尝试都可按 Run 查询环境用量。

### 实验执行费用

`GET /v1/organizations/{organization_id}/projects/{project_id}/experiments/{experiment_id}/usage?after=0` 要求项目读取权限。实验作者可读，启用团队共享的项目还允许身份有效且有读取权限的团队成员查看。`after` 是不含自身的试验序号，默认 0，最大 4095。每次最多读取接下来的 30 项，保留未准入与不兼容项。每页的 `as_of`、汇总和明细来自同一数据库快照。翻页会重新核对完整实验，不能跨页累加汇总。

`billing.held` 包含执行中和待结算的预留，`pending_hold` 为其中待结算的部分。`amount`、`model` 和 `environment` 只计当前生效的结算单。更正后明细的 `previous_amount` 保存上一版金额。未设置金额策略的运行记为 `unpriced`，未生成运行的试验记为 `no_run`。金额以精确十进制字符串返回，`null` 表示没有对应记录，`"0"` 表示已记录为零。未结算估价按冻结价格和币种单列。

`usage` 仅累计有记录的字段，总量用整数字符串，以免超过 JavaScript 安全整数上限。各字段的 `*_known` 表示记录覆盖的尝试数。环境时间来自已记录的分配与释放，单位为毫秒。`items[].attempts` 按租约代次保留首次和重试的用量及费用。存储费用另计。

`grading` 单列独立评分次数、预留、结算与更正，`grading.items` 只含当前页的评分明细。通过 `ordinal` 关联试验，`judge` 区分模型评审和客观评分。准入后、尚未产生评分尝试时 `verification_id` 可为空，产生后采用同一评分证据 ID。模型 token 来源于评审回执，无法观测时为 null。客观评分仅产生环境费用，结算时模型金额为已确认的零。评分金额由运维核对实际账单后录入。

`grading.combined_amount` 是执行与评分已结算金额之和，`grading.combined_held` 是两类在途预留之和。没有相应记录时为 null。两者共同决定 `billing.over_limit`。这些合计覆盖整个实验，不能再加上执行明细或累加各页。项目额度的 `awaiting_bills` 包含两类待结算记录，每次运行最多一张执行账单和两张评分账单。

执行结束或取消后，在「查看实验报告」中点击「核对各候选费用」。客户端按原清单中的试验序号归集全部页面的账单。每个候选分别列出受理项数、已结算笔数和金额、执行模型、执行环境、评分及未结部分。重试金额已包含在执行费用中。存储账单按项目结算。点击「查看候选 … 的试验」可查看该候选的全部计划项，包括未受理项。

核对与导出对账报告共用费用读取权限。每页汇总及首批明细须与打开的报告一致，合并后再逐项核对执行、评分、预留和结算，最后复查权限与首批明细。跨页读取期间账单可能更正，各页各有采样时间。发现差异请刷新报告重新核对。

### 固定版本重跑

在桌面打开已保存实验，点击「预检固定版本重跑」。核对候选、试验矩阵、预算及差异，点击「确认保存重跑实验」。这会保存一份新清单，启动需要单独确认。原结果和费用留在原实验。模型具有随机性，即使条件一致也可能给出不同回复。

1. 使用与创建实验相同的预检和确认接口。客户端从已读取的来源清单复制 `draft`，更换 `experiment_id` 并设置 `rerun_of.experiment_id` 和 `rerun_of.sha256`。多次重跑时仅指向直接来源。原作者须保有项目读取与提交权，且能读取原部署。主进程不接受渲染层提供的替代参数。
2. 两次请求都从同组织、同项目、同作者的持久化清单重算来源摘要并复核请求。平台重新解析任务集、输入摘要、评分版本、原会话的部署与运行条件。平台、任务与评分、候选、兼容矩阵或预算策略变化时，预检返回相应的 `source_platform`、`source_tasks`、`source_candidates`、`source_matrix`、`source_budget` 阻塞项。已下线或不再授权的来源可能直接返回不可读取。恢复原版本后可以重新预检。不会自动替换模型、恢复已下线部署或放宽权限。
3. 剩余额度按当前账本核算，余额与原实验不同仍可预检。确认时条件与预检摘要不符会冲突。回执丢失时复用原确认键和原请求。新实验获得独立 Trial，执行时再校验冻结输入、文件和候选，按当前准入条件分配运行环境。原数据源、配置版本和镜像必须在平台保留。
4. 在「查看实验报告」中选择「对比历史实验」，按部署 ID 对齐候选，分别查看两次采样的通过、交付、评分覆盖与已结算费用。配置差异、缺席候选及未结束实验会提示。可靠性实验只与可靠性实验对照，两侧均须有权读取报告。

### 实验交换与轨迹

桌面文件选择器支持同时读取直接来源与固定版本重跑两份 `harniqo.exchange.v1`。按重跑的 `manifest.draft.rerun_of` 同时核对来源实验 ID 与原清单 SHA-256。除本轮实验 ID 和来源引用外，导出的清单字段必须一致。不得跨轮复用试验、运行、执行尝试、评分或结算记录。轨迹和评分先按实验分组，再在各自报告内核对。两轮同号试验可以各有一份轨迹。无法从脱敏字段还原原清单或核实签发者。

单任务对比报告的 `items[].harness` 和实验交换文件的 `manifest.candidates[].pin.harness` 共用 `ExportHarnessId`。它保留原生驱动和已规范化的 `plugin-*` 标识，允许读取旧报告中的 `other`。该占位值不能指定执行目标。控制面应用迁移 150 后，新签发的对比报告按实际插件标识计算摘要。已有文件和签发记录保持原样。

打开报告后点击「导出清单与报告」。展开已有终态运行的试验后，还可点击「导出脱敏轨迹」。有权读取实验报告的作者或项目共享成员可保存。轨迹导出另需对应运行与事件的读取权。主进程使用系统保存对话框，在写入前重新检查项目、费用访问权、清单摘要及试验归属。取消、权限撤销、数据变化或校验失败时不会写入不完整的目标文件。

- `harniqo.exchange.v1` 对应 [ExperimentExchange](schemas/contract.schema.json#/$defs/ExperimentExchange)。`manifest_sha256` 指向服务器原清单，导出文件经过字段筛选，无法用该值验证导出文件字节或证明其签发者。清单包含版本引用、输入与评分摘要、模型标识的 UTF-8 SHA-256、镜像、环境与试验矩阵。报告包含采样时间、全部计划结果、执行与重试身份、评分状态、费用与用量汇总。界面筛选不影响导出范围。普通导出省略账单明细。终态实验可额外选择“导出对账报告”。
- `harniqo.trace.v1` 对应 [TrialTrace](schemas/contract.schema.json#/$defs/TrialTrace)。按实验 ID、清单摘要、试验序号与 ID、Run、首次和最终 Attempt 关联报告。事件序号从 `pruned_through + 1` 到 `last_seq` 连续，已过期的前缀不可恢复。重复调用编号按 Attempt 隔离，`link` 只在本文件内连接工具开始与完成、子任务更新。未知事件映射为 `other`。单条轨迹最多 25 万个保留事件，单文件上限 64 MiB，超限会拒绝保存。
- 两份文件均为 UTF-8 JSON。省略指令、回复、上传文件、名称、端点、工具参数、原生调用标识、自由文本、人审意见和凭证。保留的内部 ID、摘要、费用和时间仍可能敏感，按项目数据规则分享。Harbor 的 ATIF 回执包含原文，不能当作本格式发布。导出文件供离线分析，无法直接导入执行。

在已安装工作区依赖的仓库根目录，用 Node 24.22.1 运行[离线读取示例](../../scripts/contracts/read-exchange.mjs)。第二个文件可选。程序以封闭契约验证结构，核对固定分母、候选限制、重复试验的不兼容原因、首次与最终统计、运行归属及轨迹连续性，输出汇总。核对失败返回非零，不请求平台或模型。统计一致不代表文件来源可信。

```sh
node scripts/contracts/read-exchange.mjs report.json trace.json
```

### 实验报告

`GET /v1/organizations/{organization_id}/projects/{project_id}/experiments/{experiment_id}/report` 返回 `harniqo.report.v1`。与用量接口共用授权规则。团队成员读取其他人的报告不会取得运行控制权或人审权限。响应以实验 ID、清单摘要和计划顺序绑定每个 Trial。进度、评分归档标识、人审计数、费用汇总和前 30 项账单共用一次数据库快照。通过原有授权接口单独查看原始指令、回复、轨迹、文件、评分证据和当前账单。已裁剪的轨迹有标记，后续查询可能反映更新的状态。

- 全部和各候选分别列出首次与最终结果。只允许首次未获授权或确认未下发的试验重试，首次记启动异常，最终取重试结果。重试消耗累加，计划分母不变。
- 有效评分仅含已归档的主评分通过和任务未通过。成功率为通过数除以有效数，评分覆盖率为有效数除以计划数。空分母显示无有效样本。附加评审与主评分相反时单列冲突，人审和附加评审不改写主评分。
- 不兼容、准入失败跳过、启动异常、运行异常、取消、等待、评分异常、缺少评分和未知均保留在计划内。执行成功但未见主评分记缺失，终态评分缺归档或运行仍在核对记未知。按相同任务与候选分组，至少两次有效评分的组中，同时出现通过和未通过的组占比表示重复结果波动。
- 交付率为已核验交付数除以计划数。仅主评分通过且回复摘要相符的项可计入。文件摘要、文件检查与代码评分还要复查运行、尝试、产物摘要及实际字节长度与内容。报告读取时再核验文件，缺失或损坏为不可用，存储超时或无法连接为未确认，均不计入交付。
- 时间以毫秒计，无法获取时为 `null`。等待从入队到首次分配或准入关闭，启动从首次分配到运行开始或结束，含未派发重试间隔。执行从运行开始计，减去审批和提问等待区间的并集。评分从首次请求到全部评分结束，含评分排队，并行时段只计一次。未结束的阶段截至查询时。账单沿用实验费用接口的实测、估算和未知口径。

### 模型评审

任务可用 `JudgeVerifier` 作为 `verifier`，也可在客观 `verifier` 旁增加 `judge`。二者不能同时为模型评审。预览仅增加 `judge_sha256`。发布者在任务集详情中可核对 `judge` 原文，其他项目成员不可读取评审标准。实验清单固定评审模型、配置 ID、条目数、程序与规则摘要。历史引用不会自动启用模型调用。

单独评审通过 `verification` 返回。附加评审通过同一 Trial 下独立的 `judge` 返回。两者各有评分 ID 和状态，附加评审不得改变主评分。模型判断仅保留按顺序排列的 `checks`，任一不通过为 `rubric_mismatch`。模型或配置不符、返回无效分别为 `JUDGE_ROUTE_MISMATCH`、`JUDGE_INVALID_REPLY`，均归类为评分异常。仅模型评审的 `complete.report` 可带 `usage`，包含服务商报告的 `prompt_tokens` 和 `completion_tokens`。缺失表示未知。重放不得更改用量。

### 试验抽样人审

项目实验的 `execution` 响应包含 `can_review`。有记录的试验额外返回 `review_count`。自动评分和附加模型评审均结束后可抽样，评分异常也可以复核。成员可查看次数，只有拥有本项目任务集维护权限的成员能查看人审材料和追加意见。

- `GET /v1/organizations/{organization_id}/projects/{project_id}/experiments/{experiment_id}/reviews?ordinal=1` 返回该试验的候选指令、成功条件、最终回复、摘要、评分明细、可选的模型评审标准及最近十条记录。按 `next_before` 传递可选的 `before` 继续向前翻页。不会返回隐藏用例、标准答案、原始附件或存储地址。
- `POST` 到同一路径，携带 `Idempotency-Key`、试验序号 `ordinal`、当前人审版本 `revision`、证据摘要 `evidence_sha256`、结论 `decision` 和理由 `reason`。结论允许 `pass`、`fail`、`uncertain`。服务端从身份上下文记录作者，首次意见基于版本 0。回执丢失后使用原键和原请求重放，撤权后不能重放。遇到版本冲突时重新加载并核对当前意见。
- 每次追加只增加人审版本。原始 Run、评分、实验控制版本和统计分母保持不变。证据摘要覆盖 `TrialReviewEvidence`，计算方式与实验清单相同。只读成员的实验进度不含理由或原文。

## 评分证据归档

有项目读取权限的成员可调用 `GET /v1/organizations/{organization_id}/projects/{project_id}/experiments/{experiment_id}/evidence/{verification_id}`。客观评分和模型评审各用自己的评分尝试 ID。服务端核验停机回执并结算后才提供归档。

`VerificationArchive.document` 是符合 `VerificationEvidence` 的 JSON 文本。用原文的 UTF-8 字节计算 SHA-256，与 `sha256` 比对，保留原有空格和键顺序。文件包含试验身份、输入和输出摘要、程序与规则版本、判定、停机方式及证明摘要。评分异常时 `score` 为 `null`，模型用量未知时 `judge.usage` 为 `null`。归档不提供原始回复、隐藏用例、评审标准正文或完整停机凭证。

在桌面实验页展开对应试验的评分，点击“查看评分证据”后可选择“保存评分证据 JSON”。选定位置后客户端重新读取并检查权限、试验归属和预览摘要，校验通过才写入文件。

## 独立评分接口

所有请求均通过 Runner mTLS 发送 POST。保留 `build_id`，不携带用户令牌。`verification_attempt_id` 独立于候选 Attempt 和 Trial。材料、答案及候选文件仅在有效租约下读取，禁止记录请求或响应正文。

1. `/runner/v1/verifications:claim` 提交 `request_id` 和专用 `resource_id`。无可领任务返回 204。响应不确定时重用相同请求与资源。未结算的过期请求只返回原时间戳的票据，用于撤销与核对。过期后禁止再次启动或读取材料。校验组织、项目、评分版本和 Broker 指派，保存租约中的身份、输出摘要和可空的文件摘要，以便材料交付中断时报告异常。
2. `/runner/v1/verifications/{verification_attempt_id}/material` 读取冻结规则和候选输出。文件元数据存在时从同一路径的 `artifact` 读取原始字节。只提交构建标识。拒绝自选路径和对象键。传输中断必须丢弃不完整内容。
   浏览器评分的 `material` 独有 `page_base64`，来自冻结的任务输入，`artifact` 为 null。候选回复 `output` 仅包含拟重放的操作。评分器验证页面、操作文本、规则和程序的摘要。
3. `/runner/v1/verifications/{verification_attempt_id}/complete` 提交 `proof` 与 `report`。证据必须匹配资源、签发方、工作区、代次和评分身份。无下发证明、超期停机或资源已停用时只能首次写入评分异常。原样重放已提交的签名与报告返回原结果，更改内容会被拒绝。

### 可靠性样本与终态对账

新建可靠性实验的 `draft.injections` 按注入位置列出从 1 开始的试验序号。序号按任务、候选和重复排序。每个样本须可执行且仅能属于一个位置。下发前中断要求启用确认未下发重试。基线和探索实验禁止带标记。旧版未标记可靠性实验可读，不能作为验收样本或直接确认新计划。

`report.reliability` 按序号给出观察结果。启动后失联样本的 `reconciliation_seq` 对应保留的运行状态事件。运行中取消样本命中时，`started_seq` 指向该 Run 保留的首条 `running` 状态事件。取消终态和运行编号不能单独证明已启动。旧报告若将缺启动事件的样本记为命中，须升级控制面和客户端后重新读取，保留原报告。待观察、未观察到、证据不足均不能计作命中。位置、判据与验收方法见[规模验收](../../scripts/qualification/evaluation/README.md)。

终态对账文件在 `report.ledger` 按每页 30 个计划试验保存完整 ExperimentUsage，含未执行项、各次 Attempt、评分、价目版本和结算编号。分页面独立记录采集时间。报告首页及试验详情按运行、首次与重试 Attempt、主评分及附加评审编号核对费用。详情可显示同一执行的最新结算，身份变化时隐藏费用并提示刷新。主进程与离线读取器[共用对账规则](../client/experiment-ledger.mjs)，逐笔复算全部分页的用量与费用，保留未知值和估算币种。各页重复的汇总只计算一次。主进程保存前重新检查读取权限，原始账务凭证仍须在平台侧复核。

## Project retention

GET /v1/organizations/{organization_id}/projects/{project_id}/retention reads both policies and the effective project rule. A null project value keeps that class indefinitely. A null organization value sets no minimum. With a finite project value the longer period wins. Either hold suspends cleanup. Days are 24-hour periods.

POST a RetentionChange with both revisions, a fresh Idempotency-Key and null confirmation to preview. The response shows the saved rules and a separate proposed effective rule for the current project. Project previews count one project. Organization previews aggregate all its projects. The inventory counts ready snapshot files once per file, runs, runs with retained events, published artifacts, comparisons and experiments, and input and output approval audit entries. Active, uncertain and unsettled counts may overlap. A protected record cannot be due. The forecast does not authorize individual deletions.

Confirm with the same key and body, replacing only confirmation with the returned digest. Changes to the selected revisions or aggregate forecast require another preview. Replaying a committed request returns its committed_revision alongside current rules, subject to current authorization. A changed request under a committed key conflicts. Use a new key for the next edit. Keep credentials and business samples out of the recorded reason.

## Task disposition

POST /v1/organizations/{organization_id}/projects/{project_id}/runs/{run_id}/disposition with a fresh Idempotency-Key and a DispositionCommand. Preview the anchor run or its session using action preview and a null confirmation. The personal task owner needs current project read access on every call. The server derives the session from the anchor. Scope and workspace checks do not accept arbitrary run lists.

Use the same key, scope, returned confirmation and action archive or restore. Mismatches require a fresh preview. The digest covers membership of the selected set, run and archive revisions, policy revisions and forecast. On success committed describes that command, while counts describe current state even on replay. A receipt cannot be used to confirm a new change. Replaying an earlier receipt does not undo later changes. Neither action erases content or changes the session's ability to accept new runs.

The optional trace_confirmation in a preview binds the deletion action to the reviewed event sequence ranges and the ordinary confirmation. Send action delete_traces with that distinct value in confirmation, the same scope and Idempotency-Key. This requires personal ownership and effective project retention administration. The whole selection must be eligible. Conflicts require a new preview. On success committed.changed counts runs that lost replay events. Retrying a committed request checks authorization and returns the original count with current inventory. Deletion does not include output projections, files or backups. Update desktop and control plane together for this schema extension.

For a file category, use action delete_inputs with inputs_confirmation or delete_artifacts with artifacts_confirmation. Put the selected digest in confirmation and reuse the reviewed key and scope. Both actions require current retention authority and task ownership. The server binds the exact objects and run associations to the preview. A change in policy, scope, sharing, expiry or writer state can invalidate it. Each request commits one complete category or none. The changed count is the number of distinct files removed from access. Optional file_removals counts distinct storage objects over the selected runs, including earlier requests. Pending objects still consume storage quota. Refresh the preview for current acknowledgements.

For delete_history or delete_audit use the distinct history_confirmation or audit_confirmation from the preview, with the same key and scope. Both require the owner and current retention administration rights. A manual history confirmation also covers eligible replay ranges. Each category is all-or-nothing. committed.changed counts histories or individual audit entries respectively. Audit removal includes the associated requests but leaves other records intact. categories.history.total counts remaining histories and can be smaller than runs.

A RunSnapshot with history_removed true has a marker in place of any requested prompt and empty output text if requested. Discard cached replies and disable retry and branching from the removed content. The Run ID, execution state, billing data and cursor floor remain valid. A new event reader may need to recover from CURSOR_EXPIRED through the snapshot.

For delete_reports the task owner must also be the report author with retention administration rights. Review report_selection and confirm with reports_confirmation, the original scope and key. Each item identifies a whole comparison or experiment and counts the admitted runs and human reviews for all candidates. Report IDs are scoped by kind. Do not submit if the selection is missing, contains duplicates or differs in size from categories.reports.total. A new annotation changes eligibility and invalidates the confirmation. committed.changed counts reports.

Retired reports disappear from task exports. Report generation, metrics and review evidence are no longer available. ExperimentUsage may include report_removed set to true. Invalidate any matching cached report before exporting, including when this marker first appears during final authorization after the save dialog. Usage, frozen manifests and execution state remain readable under their original rules.

Both task listing and search accept filter archived. Other filters, the unread total and ordinary outcome notifications exclude archived tasks. Outstanding approval and clarification alerts retain their independent access checks. A restored task keeps its previous read state.

## Task data export

POST /v1/organizations/{organization_id}/projects/{project_id}/runs/{run_id}/export with a TaskExportRequest. Reuse the disposition preview's Idempotency-Key, scope and confirmation. Each call rechecks access and streams a new archive. Range and query parameters are rejected. Refresh the preview after a revision conflict. An interrupted response must be discarded even if some files appear readable.

The response is an uncompressed USTAR archive of regular files with generated ASCII paths. manifest.json identifies the selected scope and ordered run IDs. runs/{id}/record.json carries the authorized snapshot, approval and clarification audit metadata, report references and file descriptors. runs/{id}/events-{first_seq}.json carries consecutive retained EventPage records with available native logs. Check events_pruned_through in the snapshot before interpreting the first event. Inputs and artifacts are keyed by ID under inputs and artifacts. The reports directory uses the existing ComparisonReport and ExperimentReport projections. Report generation times may differ from the task snapshot time.

The last file is receipt.json, one TaskExportReceipt followed by a newline. Its SHA-256 covers all preceding bytes up to the start of its header, including padding. Require the correct scope, session, anchor, confirmation, counts, canonical headers, zero padding and two final zero blocks. The digest detects corruption and truncation. It does not provide source authentication. Use an authenticated encrypted transport for sensitive data. The desktop separately computes the SHA-256 of the complete file and rechecks the preview before publishing it locally.

## 项目模型凭据

项目部署管理员可通过 `GET /v1/organizations/{organization_id}/projects/{project_id}/model-secrets/{secret_ref}` 查看 `ModelSecretInfo`。只返回引用、撤销状态、启用的绑定计数和确认用摘要。向同一路径发送 POST 时提供 `Idempotency-Key` 和 `RevokeModelSecret.expected_revision`。该摘要绑定项目、引用、撤销状态及启用的模板和配置组合。绑定已变化时返回 `REVISION_CONFLICT`。相同操作者重试相同命令返回撤销结果。轮换使用新引用和原有的草稿、模型检查与发布接口。

## 项目 MCP 凭据版本

`GET /v1/organizations/{organization_id}/projects/{project_id}/mcp-installations/{installation_id}/credential` 从已登记安装推导项目内的凭据引用和版本，返回 `McpSecretInfo`。安装撤销与凭据版本撤销分别记录。项目部署管理员确认影响范围后，向同一路径 POST `RevokeMcpSecret`，提交 `expected_revision` 和 `Idempotency-Key` 请求头。摘要绑定安装、有效授权、组合及模板，变化后需重新读取。同一操作编号仅能重放相同安装和确认摘要。响应只含引用、版本、撤销状态、绑定计数及摘要，不包含成员标识、授权值或服务地址。

### 管理变更审计

`GET /v1/workbench/audit` 返回 `AuditPage`。省略 `project_id` 时仅返回当前组织的组织级记录，要求 Owner 或 Admin。指定 `project_id` 时只读对应项目，要求 Maintainer 或组织管理继承。未启用团队的独立站点按已有项目读取、操作、部署管理和审批四项权限共同判定项目维护者。

每页最多 25 条，按记录写入序号倒序。将 `next` 原样用作同一范围内下一次请求的 `after`，空值表示结束。每次查询重新检查身份和权限。其他范围的游标不能复用。记录时间使用 UTC。角色、开关、修订和对象 ID 分别在 `before` 和 `after` 中展示。新增和移除记录相应一侧为 null。数据库运维操作和服务动作只显示来源类别，成员操作显示当前组织的成员编号。审批内容、OIDC 主体、原始配置和凭据值不进入此目录。
