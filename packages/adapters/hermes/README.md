# Hermes Run 事件

`HermesAdapter.followEvents(nativeRunId, after, signal?)` 读取当前部署的 `GET /v1/runs/{run_id}/events`。调用方应先根据已授权的执行记录确认部署、会话和 Run 的绑定。

- 首次订阅传 `null`。Hermes 从原生 `seq = 0` 起发事件。重连时传调用方已持久化的最后一个原生 `seq`，Adapter 将其原样写入 `Last-Event-ID`，包括 `0`。
- 每条产出保留原生 `run_id`、`seq`、`event` 和其余 JSON 字段。消息增量来自 `message.delta` 的 `delta`，工具事件来自 `tool.started` 与 `tool.completed`。两次订阅同一 Run 时，原生事件的身份由部署、Run 和原生序号共同确定。
- 固定版本把最近 1,000 个队列项（含结束哨兵）保存在进程内。超出保留窗口时，Hermes 发送 `replay.truncated`。Adapter 报告同名含义的 `replay_truncated` 错误。遇到跳号或重复序号时报告 `event_gap`，Run 身份不匹配时报告 `identity_mismatch`。如果进程重启或回收 Run，事件端点可能返回 `not_found`。
- 读到原生 `: stream closed` 时迭代结束。提前断开（包括慢消费者被服务端断开）报告 `network_error`。调用方可以从已持久化的原生序号重新订阅，或通过 `AbortSignal`、退出迭代主动释放连接。订阅只发送 GET。
- 每帧上限 256 KiB，含注释、字段和换行。等待响应头使用 Adapter 超时。收到响应头后的无活动超时取 30 秒和此配置中的较大值，覆盖上游 10 秒心跳。原生错误正文和凭据不会进入错误消息。

Runner 持久化事件时，应让源事件与已消费原生序号的推进保持一致，按已授权事件投影生成客户端可见的内容。工具输出、推理内容和上游诊断可能出现在原生字段中。平台持久事件使用平台自己的序号，供客户端断线恢复。`: stream closed` 只表示订阅结束，Run 的执行结果仍由其状态和会话结果决定。

以上行为对应固定 Hermes 提交 `a382af23f4c067d23463b5781958684c2cda82bc` 的 `gateway/platforms/api_server_runs.py`（`_RunStream`、`_handle_run_events`）和 `gateway/platforms/api_server.py`（`_sse_frame`）。仓库内的准入探针覆盖断开后携带原生游标再次订阅的路径。[Hermes 准入探针](../../../scripts/qualification/probe_hermes.py)

## 不支持的原生操作

原生 JSON 接口或事件订阅返回 HTTP 405 或 501 时，Adapter 抛出 `unsupported_operation`。
连接器在已授权请求中用 HTTP 422 传回固定错误码，丢弃上游正文。404 仍表示资源不存在，
403 表示权限不足。运行前的能力检查仍按部署版本、模式与证据决定是否可以提交。

专用 Worker 在授权启动后收到关键操作不受支持的错误时，写入
`native_operation_unsupported` 状态原因。工作台跟随该事件提示用户避免重复下发，
后续状态变化时清除提示。此错误不证明进程已退出，原任务的执行身份与停止证明要求保持不变。
可选事件订阅异常只影响进度采集，最终回复仍通过同一会话与运行记录独立核对。

## 发布文件的一次性审批

`harniqo_write_output` 在创建文件前请求人工审批。对锁定的 Hermes 版本，`inspect` 只投影唯一的已知发布动作，核对原生执行代次、调用标识、Attempt、目标文件、类型、解码后字节数及内容 SHA-256。提示脱敏改变摘要、出现多个并发提示或未知动作时不提供批准入口，原生等待超时后拒绝。

`respondApproval` 重新读取同一原生 Run 的当前提示，核对参数、身份与期限后仅提交 `once` 或 `deny`。连接器要求活动执行授权，停止权限不足以响应。收到 `resolved` 只确认 Hermes 接受决定，文件实际发布仍以运行结果和产物校验为准。此处约束协作式工具调用，不能替代外部工具或产物出口自身的授权。

## 单次 Run 的模型用量

`inspect` 从固定版本的 `GET /v1/runs/{id}` 读取已结算 admission 的用量。Adapter 核对 Run 和会话，再根据 `object=hermes.run`、32 位十六进制 `admission_id`、正整数 `execution_generation` 和终态识别这类回执。成功、失败、取消或中断的 Run 均可带有原生已报告的 token 数量。

| 固定版本中的来源 | 数据含义 |
|---|---|
| `gateway/run_turn_runner.py` 的 `_run_conversation_with_approval` | Hermes 在执行本次对话前后记录输入和输出计数，将该次执行的增量写入 `captured.usage`。 |
| `agent/managed_worker.py` 的 `accept_result` 及 worker 的执行回执 | 固定 worker 上报本次执行的 `_turn_input_tokens` 和 `_turn_output_tokens`。owner 把它们投影为本次回执的 `usage`。 |
| `gateway/platforms/api_server_authority_runs.py` 的 `run_projection` | 用本次 admission ID 取回已保存的 `usage`。`api_server_runs.py` 的 `_durable_run_status` 将该投影与可用的实际运行模型一同返回。 |
| `gateway/platforms/api_server_runs.py` 的 `_run_usage` | 旧分支直接读取 `session_*` 计数并可能填零。该分支及会话概要中的计数不参与单 Run 记账。 |

Adapter 仅接受相加一致的非负安全整数。Hermes 在供应商未报告用量时也可能保留零值。两项均正时返回 `tokens.input`、`tokens.output` 和 `tokens.total`，只有一项为正时仅返回该项。全零、缺失或矛盾时省略 `tokens`。这些数量描述 Hermes 已记录的用量。供应商账单、折扣和币种需要各自的计费凭据，Run 回执缺少这些信息时金额为未知。

模型取自原生 `runtime.model` 或已结算 admission 的 `usage.runtime.model`。两者冲突时省略模型。顶层 `model`、`requested.model` 和默认配置都不能证明实际服务模型。

## 原生续聊的历史校验

连接器处理续聊时先检查执行授权、原生实例和会话。固定版本的 Hermes 可以在保留会话 ID 的同时改写历史。连接器按执行日志中同一工作区、同一原生会话的已结束执行顺序，从最早一页开始核对消息。每页最多 32 条，跨页保留当前轮，逐条检查消息 ID 递增，并核对每轮指令摘要和已有的最终回答。启用文件功能时按原 Attempt 和输入快照还原附加的文件说明，核对时无需读取或保留原始文件。

验证通过后直接复用原生会话，不再请求创建会话。缺少本地执行记录、空历史、顺序或内容不匹配、压缩换代后无法证明连续性时，按原有流程隔离未启动的执行，确认停止后向工作台返回续聊失败。服务暂时不可用或分页响应格式错误时保留待核对状态。用户仍可查看平台保存的历史。

原生接口的消息没有 Harniqo 的 Attempt ID 字段。这里按顺序和内容核对上下文，不提供原生工具轨迹完整性证明。核对和下发分为两次操作，必须保持工作区单写者约束。
