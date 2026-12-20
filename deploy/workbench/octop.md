# Octop 完整服务 · 专用部署预览

适用 M4-04。此配置将一个平台主体、工作区与部署绑定到一个独占的 Octop 普通用户、专家和原生线程。桌面沿用工作台的目标选择、指令、历史、停止和任务恢复。模型通过服务原生提供方设置。原生回复必须与实时消息中的模型记录、绑定线程和提交前的历史摘要一致。未取得单轮计数时，费用和用量显示未知。

默认使用文本和原生续聊。可选文件模式提供输入快照和逐次审批的新文件下载。强停止、分支、跨进程继续生成和 ACP 委派均未开放。服务本身不承诺终止已发给模型提供方的请求。安装版、固定镜像及实际模型的集中验收尚未执行。其他实验运行方式的身份与结果见[分项说明](../../packages/adapters/octop/README.md)。

## 准备

在 Linux amd64 专用主机使用仓库固定的 Node 版本与控制面依赖。先排空旧任务并应用[数据库迁移](README.md)至 060。使用受信任的非 root 部署账号。控制面仍可使用 HTTP 或 HTTPS。Worker 和连接器通过双向 TLS 通信。Octop 的 HTTP 与 WebSocket 端口仅发布到宿主机回环，使用独立 Docker 网桥，只允许访问获准的模型服务，禁止其他容器接入。WebSocket URL 含临时令牌，容器日志驱动固定为 none，不要启用请求 URL 采集。

新建独立物理目录 `$private`，权限 0700，放在仓库外。以下文件需归部署账号所有，使用单链接、0600 权限。

| 文件 | 内容 |
| --- | --- |
| `seed-input.json` | 完整的个人部署 seed，使用全新的部署、版本、运行实例、工作区和平台会话标识。设置 `profile.harness` 为 `octop`。线程由服务分配，不填 `octopThreadId`。如需文件，创建前设置 `profile.outputApproval` 为 `true`，纯文本部署省略该字段 |
| `model.json` | `base_url` 为已批准的 HTTPS OpenAI 兼容前缀，`model` 为裸模型标识 |
| `model-api-key` | 提供方密钥，仅用于初始化服务 |
| `deployment.json` | 仅含 `imageId`、`networkId`、`nativePort`、`connectorPort`。使用 [E36 完整服务镜像](../../research/octop-native-qualification.md) 和独立网桥的完整 ID。两个端口取 10000–10100 范围内的不同空闲端口，排除 10023 |
| `ca.pem`、`connector.pem`、`connector.key`、`worker.pem`、`worker.key` | 同一 CA 签发的不同证书与对应私钥，连接器证书包含回环 IP SAN。CA 私钥不放在这里 |

在仓库根目录运行以下命令。准备阶段不会提交模型任务。

```sh
node deploy/workbench/octop-provision.mjs prepare "$private"
```

准备流程核对镜像、网络和双向 TLS 身份，创建独立容器，初始化 SQLite，配置提供方和专用普通账号，关闭可禁用工具（文件模式保留 `write_file`）并建立私有专家和空线程。管理员密码保存在 `octop-admin-password`，运行账号密码保存在 `native-api-token`。两者均不挂进容器。服务自身的 `home` 持久数据含提供方配置，也须按密钥保护。初始化中断时保留目录，依据 `container-id` 核对服务与线程，避免重复创建。确认容器已退出且进程 ID 为零后才写出发布配置。

## 注册及运行

按现有 bootstrap 流程应用生成的 `seed.json`，用[目录管理命令](runtime-catalog.md)关联该部署和有真实证据的专用预览版本。镜像、版本与发布证据必须吻合。新会话和原生续接分别需要支持证据。不得借用 SDK 或委派实验报告。用服务管理器运行连接器，随后将目标发布到 Worker 管理的 `$registry` 目录。

```sh
HARNIQO_CONNECTOR_FILE="$private/connector.json" node apps/runner/hermes-connector/main.ts
```

```sh
node deploy/workbench/octop-provision.mjs publish "$private" "$registry"
```

必须保留原容器、原生配置、工作区和连接器账本。运行时每个 Attempt 在原生发送前持久化。连接中断不会自动重发。若原生结束和模型已确认而历史尚未写入，只重读该线程。结果未确认或历史前缀不匹配时禁止将其视为成功。用户停止仅在当前连接上请求原生取消，最终释放取决于宿主机对本次独占容器的退出证明。取消后若历史发生未经确认的变化，拒绝续接。

## 文件与审批

仅在全新专用服务启用。准备阶段用管理员配置原生工具审批，运行账号仍为普通用户。禁止在服务外修改全局工具策略或共享该专家。运行账号只能查询审批总开关，无法读取管理员配置的完整工具清单。若修改过策略，应停止该目标并重新核准。版本目录必须同时具备 `files` 与 `tool_approval` 的原生证据，Worker 必须接入文件存储。已有纯文本目标继续用只读对话模式，不在原目标上切换配置。

工作台上传后，连接器将输入快照放入本轮专用目录。文件模式使用 `craft`，每轮和每次续传显式指定 `hitl_policy.mode=ask`。仅接受本轮 outputs 目录下一个新的 UTF-8 文件，单次上限 2 MiB。禁止覆盖、子目录和批量批准。拒绝后继续同一会话。连接器重启后从同一线程恢复未决审批，原生请求已消失或决策回执不明时不可重发。此时需停止并核对任务，不能发布该次产物。

集中验收时在指定主机和安装版上核对真实用户与模型映射、连续两轮、断线与进程重启、原生取消、写进程退出、历史不符、账号撤权、模型替换、身份隔离、带输入的审批与拒绝、原生审批丢失、字节一致的下载和分项费用。按 AC-16 为完整服务、底层 Harness 和委派保留各自结果。
