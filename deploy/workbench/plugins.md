# 安装外部 Harness 插件

Harniqo 在预览分支提供四个原生驱动和两类外部插件。服务端注册一个授权部署后，桌面客户端在 **指令 → Harness 部署** 中显示部署名和插件名。选择它，输入文本并发送。操作历史仍由 Harniqo 保存。账号只能看到项目授权的部署。

原生驱动保留各自的会话、工具、文件和停止语义。外部插件 v1 只声明 `new_session`，用于单轮文本任务。每个账号和部署使用独立上游资源。让另一个人使用时重新分配独立实例、凭据、目录和会话。切勿将同一上游会话跨项目复用。需要附件、审批、强停止、原生续聊、精确计费或记忆隔离的任务不能据此通过准入。对比或批测还需要独立的候选配置、容量和对应证据。

## 在桌面端确认接入

平台运维先[登记专属部署](#从现有服务注册一个部署)。项目维护者在 **部署与管理 → 项目部署管理** 选择标有 **待接入** 的部署。按部署 ID 核对同名服务，再确认插件名、服务版本、适配器、许可、镜像摘要、固定版本 ID 和使用范围。上游地址、令牌和模型密钥留在提供方。

1. 执行节点核对服务身份后，点 **确认接入**。未就绪时，先让提供方核对连接器和 Worker，点 **刷新运行状态**。版本或能力不符合项目要求时，界面会显示原因。普通的 **恢复接单** 不能完成首次确认。
2. 如遇网络中断，刷新后查看状态。仍显示 **重新确认接入** 时可继续，客户端沿用原操作编号。显示 **已接入** 后，已绑定本人且服务就绪的部署可以点 **前往指令**。有未发送的草稿时先处理草稿。为其他成员确认接入不会授予自己下发权限。
3. 确认接入本身不运行任务。在 **指令** 页核对当前目标，输入文本并点 **下发指令**，在同一页查看状态和回复。连接器在线只表明执行链路就绪，实际模型调用须另行核对。

## 等待回复时查看进度

当上游按 `dify-stream`、`trueforge` 或 `ag-ui` 发送 SSE 文本时，**指令** 页会显示 **执行中的回复**，**单任务对比** 的对应候选列会标出未完成的片段。完成后以核对过的完整回复为准。上游、代理或网关缓冲到最后才返回时，界面可能直接显示结果。使用 `sdk-provider.mjs` 的 `process` 部署仍按进程回执取结果，即使同名的 HTTP 部署支持流式文本。

升级时在接单前更新连接器和插件适配器，按实际版本登记摘要。保持该部署的状态目录和会话绑定。连接器按任务保存已解析的文本事件，Worker 从已确认的序号继续读取。预览有长度和事件数限制，未显示的部分不能用来判定成功。Dify Chatflow 还要等同一工作流成功结束。

客户端断线时重新打开原任务即可查看已保存的进度。若连接器与上游失联，且没有足够的结束证据，原任务会保留未知状态，不能自动重发或复用该实例。先由提供方核查原任务。重读预览不能恢复已断开的上游生成过程。

## 引用回复向同一插件提问

在 **指令** 或当前会话的 **运行历史** 选中一条成功回复，点 **引用这条回复**。保留需要的文字，再在 **文本指令** 输入新问题。点 **查看将发送的完整文本** 核对内容，最后点 **下发指令**。引用和新问题合计最多 16384 个字符，包含两段标题和换行。

插件收到一条独立指令。原问题、其他历史和附件不会自动带入。**移除引用** 会保留新问题。切到另一条历史记录时，先返回来源回复或移除引用才能发送。

## 把已完成的回复交给另一个 Harness

例如，让 OpenClaw 给出初稿，再请 LangGraph 复核。管理员需先应用控制面迁移 `148-plugin-handoff.sql`，在同一项目注册一个独立、未执行过任务的目标部署。目标插件须有有效的发行版本、`new_session` 能力和可下发权限。比较与评测专用的工作区不出现在交接列表中。

1. 在 **指令** 中打开已成功的运行，点 **选择交接目标**，核对目标部署和插件名。
2. 点 **将回复填入摘要**，删掉无需共享的内容，再写明要它做什么。已有摘要时该按钮不会覆盖草稿。回复超过 8192 个字符时需先精简。来源指令和附件默认不选，文本插件不接收附件。
3. 点 **预留并打开交接**。这一步会占用目标的新会话，尚未调用模型。关闭客户端后，可重新登录、选择该部署，点 **打开待发送交接**。
4. 核对输入框后点 **下发指令**。回复保存在目标的运行历史里。重开后从 **会话分支 → 打开交接** 查看来源运行、所选内容和下发状态。

目标沿用自己的模型与工作区。只有明确选入的文本会进入指令，源会话的记忆和工具状态留在原处。已使用的专用部署不能再次接收其他会话的交接。

## 当前验证范围

2026-12-30 的 [安装版单轮验收记录](../../docs/operations/m401-installed-plugins-2026-12-30.json) 覆盖 **24/26** 个插件。macOS arm64 独立安装的工程包经浏览器登录，在指令页选择部署，发送包含随机标记的文本。每条通过记录都核对了客户端提交次数、服务端 Run 与部署、持久化答案、真实模型网关响应及界面回复。验收使用临时 Linux 部署和受限的提供方桥接服务，结束后关停。默认工作台不会自动获得这些部署。

2026-12-31 在指定站点[逐个复验这 24 个插件](../../docs/operations/m401-installed-recheck-2026-12-31.json)，其中 12 个使用 `process-v1`。DSH、tRPC-Agent、Dify 和 TrueForge 在新配置中重开原任务，均显示原回复且未再次下发。复验使用受限的随机短指令。

2026-12-31 的[跨部署交接实测](../../docs/operations/m302-live-handoff-2026-12-31.json)覆盖原生 OpenClaw 和 LangGraph 进程插件。把 OpenClaw 的 24 填入摘要并补充加一要求，重登后确认发送得到 25。点「引用这条回复」要求翻倍，回复为 50。再次登录可打开原指令与 50。三条指令各占一次运行额度，预留、查看来源、重登都不消耗运行次数。此例依靠显式文本传递上下文，不能推断其他插件支持同一能力。

2026-12-31 的[真实实验导出与离线回读](../../docs/operations/m606-live-folder-2026-12-31.json)覆盖同一对候选。实验结束后点 **导出对账报告和评分原件**，选择保存位置。客户端会新建一个包含报告和两份评分文件的目录。未登录时点 **打开对账文件夹**，选中这个新目录即可查看评分。两份回复相同也要分别保留评分文件。用量未上报或未定价的条目无法计入完整成本。

服务探测成功后，若任务仍在等待，可根据上游状态排查。

- **Dify Chatflow** 已入队却未执行时，核对 API 和 Worker 是否连接同一个消息队列，检查 `workflow_based_app_execution` 是否有活动消费者。本次使用 Dify 1.21.1。先确认旧任务处置情况，避免重复执行。
- **TrueForge** 的 `model.message.delta` 也用于传递推理及元数据。更新至 `82f12529` 或后续版本的连接器并核对部署摘要，只将主线程 `content` 计入回复。结束仍需 `turn.done` 确认。

| 实际执行路径 | 已核对的上游 | 范围 |
| --- | --- | --- |
| 服务 API | Dify、SOAT、TrueForge | Dify 1.21.1 发布的 Chatflow 通过 HTTP 节点访问模型，再由 Answer 节点回复。SOAT 使用 Naturali Engine 的同步生成。TrueForge 读取主线程。 |
| CLI | Pi、Cline、Kilo Code、DSH、Goose、OpenHarness、OpenWorkBuddy、Letta | OpenWorkBuddy 使用 AijentraWork，Letta 使用 Letta Code 的本地后端，独立 Letta REST 服务待验。 |
| Python SDK | AG2、Agent Framework、Aider、AutoGen、CoPaw、CrewAI、Haystack、LangGraph、OpenHands、Semantic Kernel、Strands、tRPC-Agent | 每个任务使用独立进程。CoPaw 使用 QwenPaw，LangGraph 使用预构建 Agent。 |
| JavaScript SDK | Mastra | Agent.generate 单轮文本。 |

腾讯 agent-harness 0.1.6 在创建会话时要求登录。OAO 缺少接入获准模型的实例。两者均未通过。各模板对应的原生 HTTP 发行服务、Dify 自主 Agent、工具执行、多轮续聊、VM 隔离和批量评分需要各自的证据。DSH 一条指令产生两次网关响应，其中一次读取端提前关闭。不能据此按每条指令一次推理估算费用。

- [原生驱动及其证据要求](runtime-catalog.md)独立维护。工程预览不构成正式发行承诺。

## 选择插件

下表是可复制、修改和固定摘要的服务器模板。按部署版本核对路由、鉴权、健康检查和输入输出。把所有 `REPLACE` 换成实际值。`health` 必须是同一来源、无写入的 GET 路由。服务没有合适路由时，由提供方在自己的受控网关提供。服务注册不会启动、修改或下载第三方 Harness。

| HTTP 服务 | 模板 | 部署条件或上游接口 |
| --- | --- | --- |
| Dify | [dify](plugins/dify.json) | [应用 API](https://docs.dify.ai/en/api-reference/guides/get-started)，Chatflow 或 Agent，SSE 结束事件 |
| Letta | [letta](plugins/letta.json) | [Agent messages](https://docs.letta.com/api/resources/agents/subresources/messages/methods/create)，独立 Agent ID |
| LangGraph 与 deepagents | [langgraph](plugins/langgraph.json) | [Agent Server](https://docs.langchain.com/langsmith/agent-server) 的 runs/wait，配置 assistant 或图名称 |
| Mastra | [mastra](plugins/mastra.json) | [Agent](https://mastra.ai/reference/agents/agent) 的 generate 路由，返回 text |
| Haystack | [haystack](plugins/haystack.json) | [Hayhooks](https://github.com/deepset-ai/hayhooks/blob/main/docs/features/openai-compatibility.md) 发布的实际 Agent pipeline 名称 |
| TrueForge | [trueforge](plugins/trueforge.json) | [独立会话](https://github.com/truefoundry/trueforge/blob/main/docs/api/use-agent.mdx)，等待主线程 turn.done |
| OAO | [oao](plugins/oao.json) | [HTTP API](https://github.com/vectrix-ai/oao/blob/main/docs/reference/http-api.mdx)，替换项目及 Agent 版本 UUID，轮询同一 Run 并分页取最终消息 |
| SOAT / Naturali Engine | [soat](plugins/soat.json) | [Agent generation](https://github.com/naturali-ai/engine)，固定 agent ID，使用 wait=true 并读取 output.content |
| Strands | [strands](plugins/strands.json) | [AG-UI 服务](https://github.com/ag-ui-protocol/ag-ui/tree/main/integrations/aws-strands) |
| AG2 | [ag2](plugins/ag2.json) | [AG-UI 适配器](https://docs.ag2.ai/docs/user-guide/ag-ui/overview/) |
| CrewAI | [crewai](plugins/crewai.json) | 自托管的 [AG-UI](https://docs.ag-ui.com/concepts/events) 兼容路由 |
| tRPC-Agent | [trpc-agent](plugins/trpc-agent.json) | [Go AG-UI 服务](https://trpc-group.github.io/trpc-agent-go/agui/) |
| Microsoft Agent Framework | [agent-framework](plugins/agent-framework.json) | [AG-UI 服务](https://github.com/microsoft/agent-framework/tree/main/dotnet/src/Microsoft.Agents.AI.AGUI)，单独列出 |

AG-UI 需要可直接接收 RunAgentInput 并输出标准 SSE 的服务。仅安装一个开发库或配置一个模型端点无法接收这里的任务。按实际服务改 path 和 health。每个部署只用一种协议。

| 进程插件 | 模板 | 提供方需要准备 |
| --- | --- | --- |
| DeepSeek Harness | [dsh](plugins/dsh.json) | [headless profile](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/bundle/headless/README.md) |
| 腾讯 agent-harness | [tencent-harness](plugins/tencent-harness.json) | [独立 JSON-RPC 进程](https://www.npmjs.com/package/@tencent-ai/agent-harness)，见下文 |
| OpenWorkBuddy | [openworkbuddy](plugins/openworkbuddy.json) | [社区 CLI](https://github.com/CatCatUncle/openworkbuddy/blob/main/README.en.md) 的安静模式。自行核对[上游授权](https://github.com/CatCatUncle/openworkbuddy/blob/main/COMMERCIAL-LICENSE.md)，不随 Harniqo 分发 |
| OpenHarness | [openharness](plugins/openharness.json) | [oh 单轮输出](https://github.com/HKUDS/OpenHarness) |
| Pi | [pi](plugins/pi.json) | [Pi](https://github.com/earendil-works/pi) 的 print 模式 |
| CoPaw / QwenPaw | [copaw](plugins/copaw.json) | [agents chat](https://github.com/agentscope-ai/QwenPaw/blob/main/website/public/docs/cli.en.md)，在提供方进程配置中填入两个 Agent ID |
| OpenHands | [openhands](plugins/openhands.json) | [headless CLI](https://github.com/OpenHands/OpenHands-CLI) |
| Goose | [goose](plugins/goose.json) | [goose run](https://github.com/aaif-goose/goose/blob/main/documentation/docs/guides/goose-cli-commands.md) |
| Cline | [cline](plugins/cline.json) | [CLI](https://github.com/cline/cline/blob/main/apps/cli/README.md)，关闭自动批准，仅限不需要审批的任务 |
| Aider | [aider](plugins/aider.json) | [单次消息](https://aider.chat/docs/config/options.html)，关闭自动提交 |
| Kilo Code | [kilo-code](plugins/kilo-code.json) | [kilo run](https://kilo.ai/docs/code-with-ai/platforms/cli) |
| AutoGen | [autogen](plugins/autogen.json) | 已配置的 [AgentChat](https://microsoft.github.io/autogen/stable/user-guide/agentchat-user-guide/tutorial/agents.html) 实例 |
| Semantic Kernel | [semantic-kernel](plugins/semantic-kernel.json) | 有 get_response 方法的 Python ChatCompletionAgent |

WebArena、OSWorld、τ-bench、AgentBench、AgentCompass、MASEval、Kensa、PawBench、ClawBench、Arnes、Harness2、WorkBuddy-Bench 属于评测环境、数据集或评测工具。OpenLIT 和 ProofAgent 属于观测或专项评测。这里保留调研分类，未声明已导入这些基准。Open Design 是产品设计参考。

## 直接运行 SDK 或 Letta Code

没有现成服务时，可在独立、非 root 的 Linux 提供方沙箱运行 [SDK 入口](sdk-provider.mjs)。它使用上表 13 个 SDK 和 Letta Code 的本地后端，为同一个插件 ID 生成 `1.1.0` 的 `process` 清单。例如 LangGraph 的 Agent Server 使用 `plugins/langgraph.json`，预构建 Agent 通过下方命令生成专属清单。两条路径使用不同接口。修改清单后重新计算摘要。

1. 每个部署准备单独的空工作区、HOME、依赖和受限网络。把 Harniqo 源码挂载为只读，工作目录设为任务工作区。根据[实测版本](../../docs/operations/m401-installed-plugins-2026-12-30.json)和[对应入口的导入项](sdk/)固定该部署的依赖。Mastra 需要在模块可解析位置安装 `@mastra/core` 和 `@ai-sdk/openai-compatible`。Letta 需要 PATH 中的 `letta`。Python 入口使用 PATH 中的 `python3`。
2. 由提供方注入 `OPENAI_MODEL_NAME`、`OPENAI_BASE_URL` 和 `OPENAI_API_KEY`。使用该部署专属的模型访问权限。连接器令牌另以 0600 私有文件挂载。机密不得写到清单或镜像中。
3. 以下示例选择 OpenHands，将第一条命令生成的文件用于下节第 3 步。第二条命令在提供方沙箱中运行，与连接器共享回环网络。令牌与连接器的 `native-api-token` 一致。

```sh
umask 077
node "$repo/deploy/workbench/sdk-provider.mjs" openhands --manifest > "$root/plugin.json"
node "$repo/deploy/workbench/sdk-provider.mjs" openhands /run/harniqo/provider-token 10082
```

提供方只在回环地址监听，部署配置的 `nativeOrigin` 为 `http://127.0.0.1:10082`。启动前检查模型配置是否齐全、端点是否使用 HTTP 或 HTTPS，再导入 Python 或 Mastra 入口实际使用的 SDK。Letta Code 检查可执行文件。启动检查不发送指令，最长等待 60 秒，失败时不监听。生成清单无需安装 SDK。

### 在实验报告里查看模型用量

LangGraph 的 Python 提供方会随回复传递这一次完整调用的输入、输出和总 Token 数。只有一次请求和一次回复的消息历史可使用该条用量。计数缺失、不是正整数、总数与分项不符或包含多步消息时保留回复，用量显示未知。只统计 SDK 的结构化字段，正文里出现的数字不会计入账单。用量本身不能确定费用，仍需对应的价格和结算记录。

升级时同步更新 Python SDK 入口、进程提供方和连接器。旧的纯文本入口继续工作，旧记录中缺少的计数不补算。连接器会把回复和用量一起写入 SQLite，按原执行标识恢复时读取同一份回执。[指定站点核对](../../docs/operations/m606-langgraph-usage-2026-12-31.json)覆盖 LangGraph 1.3.6 单次真实运行至连接器重开。其他 SDK 需分别验证。

### 启动检查与故障处理

出现 `invalid_provider_configuration` 时核对三个模型环境变量。出现 `provider_sdk_unavailable` 时在提供方沙箱核对解释器、依赖版本、导入项和启动时间，修复后重启。心跳检查程序类型、协议和忙闲状态。实际登录、模型权限和回复仍需单独验证。每次调用启动新进程，提供方负责工作区清理、限制出网和回收子进程。客户端不能选择任意脚本。

## 从现有服务注册一个部署

1. 使用 [工作台部署指南](README.md) 的私有目录、Node 版本和数据库迁移流程。准备一个新的专属部署目录 `$root`，目录 0700、配置和私钥 0600。服务和 Worker 各用独立证书，沿用 [OpenCode 外部连接器的证书布局](opencode.md)。准备 `ca.pem`、`connector.pem`、`connector.key`、`worker.pem`、`worker.key`。服务端证书包含 127.0.0.1。
2. 用新的 Session、运行实例和版本 UUID 创建 `seed-input.json`，结构与工作台 seed 相同。`profile.harness` 与模板 id 一致，不填 outputApproval。准备 `native-api-token` 文件。服务方如有额外挂载的模型凭据，使用 `model-api-key` 保护回复，外部服务调用方无需复制上游模型密钥。
3. 复制清单，调整服务路由和标识，检查摘要。只使用自己信任的上游。清单不含密钥或服务器来源。

```sh
umask 077
node deploy/workbench/plugin.mjs list
install -m 600 deploy/workbench/plugins/pi.json "$root/plugin.json"
node deploy/workbench/plugin.mjs check "$root/plugin.json"
```

把输出中的 manifestSha256 和提供方地址写入 `$root/deployment.json`。以下端口仅为局域网开发配置的示例。明文上游限同机回环，异机上游使用受信的 HTTPS。桌面端的控制面发现保持支持 HTTP 与 HTTPS。

```json
{
  "nativeOrigin": "http://127.0.0.1:10082",
  "connectorPort": 10083,
  "manifestSha256": "REPLACE"
}
```

4. 在暂停任务准入时执行以下步骤。`$private` 是工作台私有引导目录，`$targets` 是 Worker 的私有目标目录。首次 connect 固定清单、身份和端口，生成 seed.json、connector.json、worker-target.json 及独立账本目录。已有目录不会被覆盖。

```sh
node deploy/workbench/plugin.mjs connect "$root"
node deploy/workbench/bootstrap.mjs "$private" "$root/seed.json"
```

5. 按[运行时证据规范](runtime-catalog.md#register-evidence)为自己的上游版本、镜像、适配器和已验证任务创建 release.json 和报告。只允许 `stage=preview`、`integration_mode=external_native`、`profile=external`、`stop_guarantee=none`。只标记已有证据的 `new_session` 为 supported。`harness_release_id` 与 seed 的 harnessReleaseId 匹配。`$release` 是本次声明的 id，`$revision` 是部署版本 ID。由服务管理器启动连接器并保留进程。

```sh
node deploy/workbench/bootstrap.mjs "$private" runtime import "$private/catalog/release.json"
node deploy/workbench/bootstrap.mjs "$private" runtime stage-external "$org" "$project" "$session" "$revision" "$release"
HARNIQO_CONNECTOR_FILE="$root/connector.json" node apps/runner/hermes-connector/main.ts
```

6. 在另一个进程执行 `node deploy/workbench/plugin.mjs publish "$root" "$targets"`。确认 Worker 已获得目标、健康租约有效、项目准入已恢复。迁移 149 的 `stage-external` 会在登记时暂停该部署接单。项目维护者在[桌面端确认接入](#在桌面端确认接入)后才能下发。原先由平台运维直接登记的部署保留其接单策略。更新或回滚要新建部署并切换，保留旧账本。禁止将账本迁移到其他账号。

## 插件参与对比与实验

桌面端选择 **比较完整配置组合**，或在 **批量评测 · 任务集与实验** 中选择 **探索实验**。选择同一项目下的插件部署和原生部署，使用单轮纯文本任务。插件处于预览阶段，不能用作正式基线。固定条件比较仍要通过全部条件检查。

同一清单可包含最多 32 个部署。首次使用超过 16 个候选的清单前，先通过正常升级流程应用迁移 `151-experiment-candidates.sql` 并更新控制面、Worker、桌面端和离线报告读取工具。旧版本可能拒绝较大的预检请求、报告或评分文件。迁移保留原清单及其摘要。

在[新建实验](../../apps/desktop/README.md#核对批量实验候选与故障样本m6-02)筛选 `plugin-` 并添加匹配项。候选来自当前项目中可提交的个人部署，每个实例占一个名额。同一种插件可能有多个实例。请按部署 ID 核对，按预算设定重复次数和并发。

### 下发前查看可用数量

在 **预览条件与预算** 或 **预检实验** 后，查看 **独立工作区**。保存后，启动按钮旁也会显示最新查询结果。点击 **刷新可用量** 可以再次查询，不会创建试验或预留资源。

- **已就绪** 只计算当前项目、账号、版本和平台代次下，连接器健康、尚未占用且从未执行过的独立实例。外部插件的交互实例不计入。每个兼容的重复试验各用一个新实例，并发设为 1 也不能复用。
- **至少还需** 指当前缺口。支持文件的实例已包含在就绪总数内。管理员可按下文登记新实例，也可以先检查现有连接器的心跳。补充后刷新即可。
- **按需创建** 表示平台将在派发时申请资源。查询失败时界面不保留旧数量。实际派发会重新核对版本、权限和资源，预检只反映查询时的情况。

### 用一道题核对两个部署

1. 项目维护者在 **批量评测 · 任务集与实验** 点 **载入单题纯文本示例 → 校验并预览**。核对题目、许可与保密设置后发布。已有相同版本时直接打开。示例只将加法题发给两个候选，评分器单独核对回复去掉首尾空白后是否等于 `25`。
2. 打开该版本，选一个原生部署和一个插件部署。选择 **探索实验**，重复次数和最大并发都设为 **1**。点 **预检实验**，核对两个部署的名称、Harness 和版本，确认可执行 2 项。
3. **确认保存实验** 后先记下实验 ID。启动前在 **独立工作区** 刷新并确认两侧各有一个就绪实例，或原生侧可按需创建。核对下方 **独立评分** 的文本匹配预计可用量至少为 2。若不足，请管理员为该项目补充同版本的[一次性评分资源](../runner/grading.md)并检查评分端心跳，再刷新。手动启动允许排队，安装版自动验收会在数量不足或无法核实时停止。**启动实验 → 确认启动实验** 会派发两项试验，可能产生费用。
4. 重新登录后打开 **查看项目实验**，按 ID 找到原实验。等独立评分完成，点 **查看实验报告 → 对照同题回复**。并排核对原生与插件部署的实际回复、主评分和交付状态。即使两次运行都成功，回复错误的候选仍应显示「任务未通过」。点对应列的 **查看试验 … 的明细 → 查看评分证据** 核对原件。
5. 在可读取账单和两份评分原件的账号下，点 **导出对账报告和评分原件**，选择保存位置。点 **打开对账文件夹**，选择新生成的子目录，按实验清单摘要、插件标识和评分 ID 核对两份结果。离线查看时也可从连接页进入。

控制面和客户端需一并更新。控制面迁移 150 保留单任务对比报告中的插件标识。旧报告的 `other` 仍可读取，无法据此还原原插件。

主评分已归档时，两列和各自明细的「指令与回复」都应显示「回复与主评分原件一致」。这项检查只确认评分对象。任务是否正确看主评分，产物是否可用看交付状态。任一列提示原件不一致时，保留该次试验记录，核对运行和评分归档后再判断。详见[同题回复对照](../../apps/desktop/README.md#并排核对同一任务的回复m6-06)。

预检会列出插件试验数。每项试验或单次对比中的每个插件候选都要分配一个独立实例。比如 2 个插件分别跑 3 道题、每题重复 2 次，两个插件各需 6 个独立实例。原生候选另行配置。预检不预留实例。出现「暂无独立工作区」时，管理员应核对相应部署是否有尚未分配且健康的实例。切勿让试验复用交互服务的会话。

### 复验 OpenClaw 与 LangGraph

[Ubuntu 原生安装作业](../../docs/operations/DESKTOP-E2E.md#ubuntu-安装版的双-harness-实验)使用独立虚拟环境。仅限 Ubuntu 24.04 x86_64 与 CPython 3.12，可用该环境的 Python 执行 `-m pip install --only-binary=:all: --require-hashes -r deploy/workbench/sdk/langgraph-linux-x64.lock` 后执行 `-m pip check`。不要与评分解释器共用环境。下文为连接指定部署的复验方式。

[本机安装版记录](../../docs/operations/m605-installed-grading-2026-12-30.json)中的两个程序使用受控模型。复验真实模型时使用已授权的模型网关，保留实际回复。用同一道题和 `exact_text` 核对各自结果，两个候选可以同时通过或同时失败。

1. 在独立验收项目中完成下方登记，分别绑定原生 `openclaw`、SDK 提供方 `plugin-langgraph` 和两个匹配同一评分版本的独立环境。控制面与原生连接器都须包含冷建会修复。冷启动时检查 `sessions.create` 耗时，保留上层截止时间和主动取消。
2. 按[安装版流程](../../apps/desktop/README.md)设置原生部署 ID，三个进程依次使用下列 `HARNIQO_SMOKE_MIXED_DRILL` 值。将占位符换为实际值。从第一次回执读取并保存 `id`、`sha`，后两次保持不变。只有第二次会发起付费执行。启动回执丢失时先核对原实验状态，避免重复提交。

   ```text
   save:openclaw:plugin-langgraph:<插件部署 UUID>
   start:openclaw:plugin-langgraph:<插件部署 UUID>:<id>:<sha>
   read:openclaw:plugin-langgraph:<插件部署 UUID>:<id>:<sha>
   ```

3. 等两份主评分归档就绪再执行 `read`。核对一次启动、两条不同的 Run、两套独立会话及评分原件。以每条 Run 的授权时间、工作区与上游记录核对指令和调用次数。确认 `compared` 为真，并分别匹配回执的 `trial`、`attempt`、`run`、`grade` 和归档摘要。模型调用、评分隔离和页面显示分别留证。

### 管理员登记

1. 按[升级流程](upgrade.md)完成数据库迁移 147，同步升级控制面与 Worker，完成上面的交互部署。核对提供方实际模型、端点、计算资源、网络、参数及权限，按 [ComparisonProfile](runtime-catalog.md#single-task-comparison-profiles-m5-01) 准备 `$profile_file`。插件 v1 只允许 `memory_policy=disabled` 及 `tool_policy={"read_inputs":false,"write_output":"disabled","clarify":false}`。外部服务也必须落实这些限制。无法核实就保留交互用途。
2. 为新实例创建独立私有目录 `$slot`，使用绝对路径。按交互部署的文件布局准备独立服务、可写卷、账本、服务令牌和两张新的连接器与 Worker 证书。使用单独的上游地址和连接器端口。`plugin.json` 与 `$root` 逐字节相同。`seed-input.json` 沿用原账号、项目和配置，只为 `sessionId`、`workspaceId`、`runtimeInstanceId`、`inputSnapshotId` 生成新 UUID。不同地址和证书不能单独证明上游已隔离，需核实实际进程和存储边界。
3. 在暂停准入期间执行。首次固定交互部署配置后，后续实例可沿用同一份配置。每个新目录只执行一次 `connect`。对该目录跳过交互部署的 seed 导入和 `stage-external` 或 `connect-external`，使用专用登记命令。

```sh
node deploy/workbench/bootstrap.mjs "$private" runtime pin-comparison \
  "$org" "$project" "$session" "$configuration_revision" "$release" "$profile_file"
node deploy/workbench/plugin.mjs connect "$slot"
node deploy/workbench/bootstrap.mjs "$private" runtime add-plugin-worker \
  "$release" "$profile_file" "$root" "$slot"
```

4. 由服务管理器为该实例单独运行连接器。另一个进程发布 Worker 目标，核对健康租约后恢复准入。

```sh
HARNIQO_CONNECTOR_FILE="$slot/connector.json" node apps/runner/hermes-connector/main.ts
# 在另一个进程执行
node deploy/workbench/plugin.mjs publish "$slot" "$targets"
```

登记同一实例可安全重试。已分配的工作区即使失败也不会重新进入可选池。新试验需要新实例。独立评分仍需配置[评分 Runner](README.md#independent-grading)。在桌面端打开 **查看项目实验 → 查看实验报告 → 查看试验 → 指令与回复**，核对部署、执行结果、主评分和交付状态。运行成功仅表示收到终态回复。

## 进程型提供方

### 连接器中断后查看原结果

复验历史单轮记录时，按当时实际使用的提供方选择升级路径。以下 21 个入口涉及新版进程协议，需在各自的新部署核对连接和回执。Dify、SOAT 和 TrueForge 仍按各自的服务接口核对。腾讯与 OAO 暂无成功的单轮记录。

| 部署入口 | 插件 ID 去掉 `plugin-` 前缀 |
| --- | --- |
| 由 `sdk-provider.mjs` 生成清单 | ag2、agent-framework、aider、autogen、copaw、crewai、haystack、langgraph、letta、mastra、openhands、semantic-kernel、strands、trpc-agent |
| 使用 `plugins/<id>.json` 并启动 CLI 提供方 | cline、dsh、goose、kilo-code、openharness、openworkbuddy、pi |

使用 1.1.0 的 CLI 模板或本版 SDK 生成的清单时，`protocol` 为 `process`。在 **任务中心** 打开原任务。若显示“核对中”，保留运行中的提供方并恢复原连接器及其状态目录。控制面会继续查询同一条记录。已成功的回复可在原任务和实验报告中查看。请勿重发指令或清空目录。

- 连接器在下发前核对同一来源的 `/health` 返回的程序标识和 `process-v1`。身份不符时不会发送提示词。普通第三方 JSON 或流式接口继续按原清单调用。
- 提供方只在内存中保留最近一次已确认的结果。连接器使用同一令牌只读请求 `GET /turns`，按程序、会话、执行编号和原始输入摘要核对回执，再执行与正常响应相同的大小和敏感内容检查。回执写入连接器私有 SQLite 后，可在提供方退出后继续读取。
- SDK 入口以前台进程承载单轮任务。程序正常退出但返回非零退出码或无有效答案时，可确认本次执行失败。只有已核对整个任务生命周期归该前台进程所有，才可在提供方私有 CLI 配置中设置 `"foreground": true`。代理常驻服务的 CLI 保持默认值。进程被信号中止、服务失联或回执不匹配时，继续核对，保留工作区占用。
- 如果提供方也重启并丢失未取回的回执，先由管理员核对原运行和副作用。这套机制不恢复上游多轮记忆，也不提供强制停机证明。

升级前排空旧部署。同步更新提供方、连接器及其依赖，用新清单和新的摘要登记独立部署，保留旧部署的状态目录和历史。旧版 `json` 清单保持原读取方式，不能在原状态目录内直接改成 `process`。

### 运行 CLI

启动检查在监听前确认程序在提供方的 `PATH` 中可执行，否则报 `missing_provider_program`。对于 Node 和 Python 入口，还需要确认受信脚本存在且可读，否则报 `missing_provider_entrypoint`。修复后重启提供方。检查不会运行 CLI、确认登录或验证模型权限。

仅在提供方预先隔离的非 root 沙箱中运行 [cli-provider.mjs](cli-provider.mjs)。每个部署单独分配工作目录、资源限额、网络出口和最小工具权限，连接器需能访问其回环服务。不要把项目源码、控制面目录或主机容器套接字挂到 Agent 的可写工作区。提供方负责隔离和进程回收。Harniqo 不会替外部服务创建沙箱。每次进程退出时标准输出必须只有答案，进度写到标准错误。

```sh
node deploy/workbench/cli-provider.mjs pi /run/harniqo/provider-token 10082
```

提供方令牌与连接器的 native-api-token 一致。程序读取受信的[进程配置](cli-profiles/)，一次接受一条任务。命令和参数由提供方安装，客户端只发送文本。腾讯模板要在沙箱中安装 `/opt/harniqo/tencent-turn.mjs`、锁定的 ws 8.x 依赖及独立的已登录 [agent-harness 0.1.6](https://www.npmjs.com/package/@tencent-ai/agent-harness/v/0.1.6)，使用仅当前用户可访问的 `/run/harniqo/agent-harness.sock`。它等待 ACP v2 前台完成事件。交互式审批和额外授权请求不会自动同意。此接入不包括腾讯托管产品。

AutoGen 和 Semantic Kernel 模板需要提供方在 `/opt/harniqo/` 安装 [sdk-turn.py](sdk-turn.py) 及受信的 `harniqo_deployment.py`，后者导出无参数的 `create_agent()`，返回已配好模型、工具与权限的实例。进程在当前任务结束后退出。模型和工具的配置归提供方所有。

## 自定义协议

对于同步 JSON API，只需提供新清单即可注册。示例读取 `answers` 中第一项的 `text`。替换只发生在完整的 JSON 值位置，支持 `$prompt`、`$session` 和 `$run`。模板不执行表达式。服务鉴权默认使用 Bearer，另可指定 `"auth":"x-api-key"`。固定查询选项 `"wait":true` 用于等待同步生成。需要新的传输协议时，提供方可以用专用桥接服务将任务转换为这个接口。

```json
{
  "schema": 1,
  "id": "plugin-my-agent",
  "version": "1.0.0",
  "protocol": "json",
  "health": "/health",
  "path": "/ask",
  "body": {"question": "$prompt", "session": "$session", "run": "$run"},
  "result": "answers.0.text"
}
```

服务端对每次执行先记录再下发，响应按大小、终态和凭据回显检查。普通接口遇到超时、重定向、响应截断或进程重启可能留下 unknown。连接器拒绝重复下发或声称强停止。先由提供方核对原任务及副作用，必要时停止上游并建立新部署，保留原始证据。使用专用进程协议时请参考[连接器中断后查看原结果](#连接器中断后查看原结果)。
