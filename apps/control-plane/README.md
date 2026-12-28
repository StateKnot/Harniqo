# 控制面身份发现

M1-06 的公开接口 `GET /v1/auth/discovery` 返回部署配置的 OIDC issuer、桌面公开 client ID、scope 和 PKCE 要求。控制面和 Node 客户端使用同一份 draft 2020-12 契约校验这些字段。调用方可使用 `@harniqo/client` 的 `discoverPlatform` 从指定 HTTPS 或 HTTP origin 读取配置。独立部署或接入现有 OIDC 提供方的步骤见[身份服务配置指南](../../docs/operations/IDENTITY.md)。

从仓库根目录执行。使用已获准的 issuer 和公开 client ID。配置文件格式如下。

```json
{
  "issuer": "https://identity.example.invalid/realms/harniqo",
  "client_id": "harniqo-desktop",
  "required_scopes": ["openid", "profile"],
  "authorization_code_pkce_required": true
}
```

启动时将 TLS 证书与私钥通过文件路径交给进程。默认绑定 `127.0.0.1:10050`，实际部署由受信配置指定地址与端口。客户端以受信 CA 校验证书和主机名。

```sh
pnpm install --frozen-lockfile
export HARNIQO_DISCOVERY_FILE=/absolute/path/to/discovery.json
export HARNIQO_TLS_CERT_FILE=/absolute/path/to/tls.crt
export HARNIQO_TLS_KEY_FILE=/absolute/path/to/tls.key
pnpm --filter @harniqo/control-plane start
```

使用客户端可访问的 HTTPS origin 检查接口。在私有 CA 环境中为验证命令指定 CA 文件。

```sh
curl --cacert /absolute/path/to/ca.pem https://localhost:10050/v1/auth/discovery
pnpm --filter '@harniqo/control-plane...' -r typecheck
pnpm --filter @harniqo/control-plane test
```

局域网联调可显式设置 `HARNIQO_CONTROL_PROTOCOL=http`。HTTP 模式直接读取同一份发现配置，无需 TLS 文件。默认只监听本机，局域网客户端需使用通过 `HARNIQO_CONTROL_HOST` 配置的可达地址。

```sh
HARNIQO_CONTROL_PROTOCOL=http pnpm --filter @harniqo/control-plane start
curl http://127.0.0.1:10050/v1/auth/discovery
```

尚未配置身份提供方时，可在 HTTP 模式省略 `HARNIQO_DISCOVERY_FILE`。`GET /v1/auth/discovery` 此时返回 HTTP 503 和 `{"error":"identity_not_configured"}`。配置有效的发现文件后，重启服务即可获取身份元数据。HTTPS 模式启动时必须提供发现文件和 TLS 文件。

HTTP 仅用于无凭据的公开发现。OIDC issuer 仍要求 HTTPS，后续登录和受保护的 API 使用 HTTPS。

## Hermes 工作台业务接口

已配置身份和 PostgreSQL 的 HTTPS 控制面可加载工作台。公开发现仍可通过独立 HTTP 监听提供。HTTP 登录表单中的业务接口地址填管理员提供的 HTTPS 控制面 origin，桌面主进程经该 origin 调用版本握手、部署查询、指令提交、回执查询和 Run 状态/事件查询。

设置 `HARNIQO_WORKBENCH_FILE` 和 `HARNIQO_WORKBENCH_DATABASE_URL_FILE`。后者指向运行用户所有、权限为 `0600` 的独立文件，内容是 `harniqo_control` 登录角色的 `postgresql://` 连接字符串。远程数据库配置 `sslmode=verify-full`，使用进程受信任的 CA 或绝对路径的 `sslrootcert`。配置示例中的 UUID、主机和版本应换成部署的实际值。

```json
{
  "access": {
    "organizationId": "00000000-0000-4000-8000-000000000001",
    "issuer": "https://identity.example.internal/realms/harniqo",
    "jwksUri": "https://identity.example.internal/realms/harniqo/protocol/openid-connect/certs",
    "audience": "harniqo-workbench",
    "desktopClientId": "harniqo-desktop",
    "accessTokenProfile": "keycloak",
    "algorithm": "RS256"
  },
  "platform": {
    "platform_id": "00000000-0000-4000-8000-000000000002",
    "platform_epoch": "00000000-0000-4000-8000-000000000003",
    "build_id": "deployment",
    "software_version": "0.1.0",
    "selected_contract_version": "0.1.0",
    "supported_contract_versions": ["0.1.0"],
    "minimum_component_versions": {"desktop": "0.1.0", "runner": "0.1.0", "execution_agent": "0.1.0"},
    "feature_flags": []
  }
}
```

用独立迁移账号应用工作台存储 001、身份映射 002、[预算及队列 003](workbench-queue/README.md)、执行核对 004。运行账号与数据库迁移账号分离。身份配置中的 issuer 和 desktop client ID 必须与公开发现一致。Keycloak 新建 realm 的模板会给桌面 Access Token 添加业务 audience，已有 realm 需要管理员增加同名 audience 协议映射。外部提供方可发 RFC 9068 Access Token，并使用 `rfc9068`。需要分别配置身份映射、项目成员关系和运行预算。[独立身份服务](../../deploy/identity/standalone/README.md)

只有具备当前授权和有效执行就绪期限的目标出现在部署列表。受理时在数据库事务中再次校验目标和预算。实际执行还需要已登记的隔离运行环境及能验证当前授权和已服务模型的执行端。未接上该执行端的环境应保持目标停用，独立验证接口与队列。

接口集成验证使用一次性 PostgreSQL（数据库名 `harniqo_workbench_route_test`）及临时 HTTPS 测试身份提供方。通过私有环境变量 `HARNIQO_TEST_POSTGRES_URL` 提供本机回环数据库 URL，设置 `HARNIQO_TEST_HARBOR_PYTHON` 指向[固定版本的 Harbor 环境](../runner/evaluation/README.md)中的 Python 绝对路径后运行 `pnpm --filter @harniqo/control-plane test:workbench-routes`。

常规工作台集成测试会占用回环地址 `127.0.0.1:10010`。它以[受控网关](../../scripts/qualification/workbench_output_fixture.py)提供原生审批请求，通过 Hermes Adapter 和项目注册的 `harniqo_write_output` 工具读写临时工作区。首个请求被拒后检查目录为空，参数变化后须重新批准。此流程不启动上游 Hermes 或调用模型。

项目成员降为只读后，可按原会话和指令键查询本人已提交的回执。重新提交仍要求发送权限。另一个成员使用同一键无法取回原提交人的回执，失去读取权限后查询返回 403。

从仓库根目录运行以下命令可加入桌面进程重启、附件与历史恢复验证。还会由独立桌面进程读取受控的已取消和失败候选，以相同请求键提交两次选择，并回读实际导出的 JSON，核对选择与标注次数、回复和产物摘要、工具事件数及未知模型费用。批测部分由实验作者读取 180 项受控探索实验，核对六页账单和单条已取消运行的脱敏轨迹。沿用上文的一次性数据库及 Harbor 环境。各次重启使用独立进程加载编译后的桌面业务代码。另用三个不带本地回执的进程和新签发的测试令牌，从部署与会话历史恢复同一运行。分别核对 API 重启后的待回答与待审批状态、提交人与审批人的待办边界，以及裁剪事件后的原生执行标识和最终回复。恢复过程仅允许读取和版本握手。终态恢复后，测试在客户端把输入和产物的首次响应各截为四字节，再向原接口请求剩余字节，核对 206、版本和另存文件的完整摘要。测试使用受控执行端，不启动 Electron 窗口。

```sh
apps/desktop/node_modules/.bin/tsc -p apps/desktop/tsconfig.test.json
HARNIQO_TEST_DESKTOP_RECOVERY=1 node --test apps/control-plane/workbench-routes.integration.ts
```

桌面恢复模式还会在一次性测试库中插入延迟执行的触发器，在指令事务提交前仅断开本次连接。依次检查 503、五类记录全部回滚、客户端查询原命令返回 404、同键重试成功后丢失响应、再次查询和同键回放。最终命令、运行、首条事件、队列作业、预算预留各一份，改动指令后沿用请求键返回 409。真实模型和存储恢复点模式不注入数据库断线。

生产环境收到 503 时，先用原请求键查询该会话的提交回执。收到回执就打开原运行，确认查无记录时才以同键同内容重试。无法查询时保留原请求键和输入快照，以免重复执行。

M1-05 和 M4-05 的撤权验收分别使用全新的一次性数据库。默认流程撤销 MCP 后，检查提交返回 422 且没有新建 Run。再按以下命令单独验收模型撤权，保留 MCP 授权，等 HTTPS 测试端返回首段数据后通过工作台撤销模型引用。上下游都应断流，旧任务的模型和工具调用均应返回 403，未完整接收的响应不计为确认。任务结束后，沿用旧配置提交应返回 409 且没有新建 Run。虚拟机回执使用测试输入，实机隔离另验。

```sh
HARNIQO_TEST_MODEL_WITHDRAWAL=1 HARNIQO_TEST_DESKTOP_RECOVERY=1 node --test apps/control-plane/workbench-routes.integration.ts
```

要单独验证指令提交时 API 进程中止，在同一套一次性路由测试环境中取消设置 `HARNIQO_TEST_DESKTOP_RECOVERY`、`HARNIQO_TEST_LONG_STREAM`，执行以下命令。先编译上面的桌面测试进程，保留临时数据库和受控网关配置。

```sh
HARNIQO_TEST_API_CRASH=1 node --test apps/control-plane/workbench-routes.integration.ts
```

测试另占用 `127.0.0.1:10087`。它分别在入队尚未提交、提交后尚未返回回执时中止独立 API 子进程。每次重启后先查原命令。第二次重启后，空白桌面进程先从任务列表找回原指令，再核对同键重放、内容冲突、已提交事件和预算记录。此模式与真实模型、存储恢复点模式互斥。

要复现长任务断流，在上述桌面恢复命令前再设置 `HARNIQO_TEST_LONG_STREAM=1`。仅用于一次性数据库和受控原生执行端。该模式为测试部署设置 32 KiB 输出额度，桌面主进程读取 Runner 持久化的 1,001 段带编号的中文预览。首次 HTTPS 订阅在第二段的第一个汉字中途断开，重连请求中的游标与 Last-Event-ID 必须相同。测试核对剩余 1,000 条在 5 秒内补齐、完整文本逐段相符，并继续走原任务的取消和费用核对。仅计从再次读取到预览恢复的时间，正式负载参见[容量与故障用例](../../scripts/qualification/capacity/README.md)。

## 后台 Hermes Worker

使用独立的 `harniqo_worker` 数据库登录角色运行 Worker。将它的连接字符串保存到权限为 `0600` 的文件，设置 `HARNIQO_WORKER_DATABASE_URL_FILE`。直连 Worker 还需设置 `HARNIQO_WORKBENCH_FILE`，读取与同一控制面一致的 `platform` 对象（可单独导出仅含此字段的只读 JSON）。配置变更后同步重启 Worker。缺少平台信息时不启动。Worker 配置文件由管理员维护，通过 `HARNIQO_WORKER_FILE` 指定，包含 `targets` 数组、`concurrency`（1–8）和 `pollIntervalMs`（100–60000）。

每个 target 配置 `origin`、`caFile`、`certFile`、`keyFile` 和固定的 `binding`。binding 的组织、项目、主体、工作区、部署/配置/输入/预算修订、运行实例、Harness 发行包、平台 epoch 及实例代次须与数据库中的同一目标一致。Worker 从这些目标推导可处理的项目范围，调用地址和客户端证书由部署配置决定。

多个部署共用一个 Worker 时，`concurrency` 至少为 2 才能并行。某个连接器等待响应时只占一个名额，同一任务不会同时调度两次。启动时若某个固定连接器的证书不可读，日志会记录 `connector_configuration_unavailable` 和实例编号。其他有效目标可继续使用，补齐原路径的证书后等待健康检查重试。若全部固定目标都无法加载且未配置托管目录，Worker 会退出。替换已加载的证书仍需重启。

```sh
pnpm --filter @harniqo/control-plane worker
```

服务管理器以 SIGTERM 停止 Worker 时，它先终止轮询并等待当前调用收敛，再关闭队列和数据库连接。下一次启动按持久状态恢复任务。原生提交回执不明的任务保持核对状态，避免重复触发 Agent。连接器需要单独部署在获准执行宿主。[Worker 行为](workbench-worker/README.md) · [专用 Hermes 连接器](../runner/hermes-connector/README.md)

## 从请求编号定位后台执行

在获准查看运维日志的主机上，按下列顺序查询。只共享排障需要的最小范围。日志不授予项目内容读取权限。

1. 工作台响应头 `X-Request-Id` 由服务端生成。错误体的 `request_id` 与它一致。用编号查 API 的 `workbench_error`，其中只有时间、事件名、请求编号、状态码及错误类别。鉴权失败时不记录来访者指定的组织、项目或对象编号。
2. 成功提交、查询回执、重跑和停止分别产生 `command_receipt`，对应 `submit`、`lookup`、`rerun` 和 `stop`。请求编号不同的重试可返回同一份回执。客户端只保留任务编号时，可直接从 `run_id` 反查。停止命令有独立的命令编号。
3. 用组织、项目、Run 和原始执行命令编号查 Worker 的 `execution_binding`，取得 `attempt_id`、`runtime_instance_id`。同一 Worker 缓存最近 1024 个 Attempt，重启或淘汰后可能再次记录。此事件只表明匹配到执行目标。实际启动、完成及停止以持久化运行事件和执行回执为准。排队中、分配前被取消或日志缺失时，可能查不到该事件。

私有安装的 API 日志可按请求编号筛选。示例只输出匹配的结构化记录。Worker 位于另一台主机时，在相应主机或集中日志系统查询。

```sh
journalctl -u harniqo-private-api.service --since '30 minutes ago' -o cat |
  jq -Rc --arg id "$REQUEST_ID" 'fromjson? | select(.request_id == $id)'
```

## API 存活、就绪和基础指标

私有安装通过 systemd 为 API 分配 `/run/harniqo-private-api`。手动部署在 Linux 上将 `HARNIQO_MONITOR_DIRECTORY` 指向服务用户拥有、模式 0700 的独立运行时目录。每个副本使用各自的目录。省略该变量时关闭监控套接字。目录不可用、路径过长或套接字被占用时，配置了监控的服务启动失败。监控入口只在 Unix 套接字监听，禁止转发到公开网关。

```sh
socket=/run/harniqo-private-api/monitor.sock
curl --fail --unix-socket "$socket" http://localhost/healthz
curl --fail --unix-socket "$socket" http://localhost/readyz
curl --fail --unix-socket "$socket" http://localhost/metrics
```

- `/healthz` 报告进程能否响应。数据库故障时可以继续存活，避免因同一依赖故障反复重启副本。
- `/readyz` 检查可写主库、平台接单状态及工作队列。排空、封存、只读升级预览、检查出错或超出 2.5 秒返回 503。健康副本返回 200。每次提交仍要通过授权、项目配额、具体部署健康及事务内接单检查。
- `/metrics` 输出 Prometheus 文本。就绪值 `harniqo_api_ready` 为 0 时仍可采集。请求数与累计耗时只按请求类别和状态码段聚合，进程重启后重置。采集器使用本机受控账户。监控请求自身不计入业务接口请求数。
