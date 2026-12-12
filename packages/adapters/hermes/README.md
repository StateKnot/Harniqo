# Hermes Run 事件

`HermesAdapter.followEvents(nativeRunId, after, signal?)` 读取当前部署的 `GET /v1/runs/{run_id}/events`。调用方应先根据已授权的执行记录确认部署、会话和 Run 的绑定。

- 首次订阅传 `null`。Hermes 从原生 `seq = 0` 起发事件。重连时传调用方已持久化的最后一个原生 `seq`，Adapter 将其原样写入 `Last-Event-ID`，包括 `0`。
- 每条产出保留原生 `run_id`、`seq`、`event` 和其余 JSON 字段。消息增量来自 `message.delta` 的 `delta`，工具事件来自 `tool.started` 与 `tool.completed`。两次订阅同一 Run 时，原生事件的身份由部署、Run 和原生序号共同确定。
- 固定版本把最近 1,000 个队列项（含结束哨兵）保存在进程内。超出保留窗口时，Hermes 发送 `replay.truncated`。Adapter 报告同名含义的 `replay_truncated` 错误。遇到跳号或重复序号时报告 `event_gap`，Run 身份不匹配时报告 `identity_mismatch`。如果进程重启或回收 Run，事件端点可能返回 `not_found`。
- 读到原生 `: stream closed` 时迭代结束。提前断开（包括慢消费者被服务端断开）报告 `network_error`。调用方可以从已持久化的原生序号重新订阅，或通过 `AbortSignal`、退出迭代主动释放连接。订阅只发送 GET。
- 每帧上限 256 KiB，含注释、字段和换行。等待响应头使用 Adapter 超时。收到响应头后的无活动超时取 30 秒和此配置中的较大值，覆盖上游 10 秒心跳。原生错误正文和凭据不会进入错误消息。

Runner 持久化事件时，应让源事件与已消费原生序号的推进保持一致，按已授权事件投影生成客户端可见的内容。工具输出、推理内容和上游诊断可能出现在原生字段中。平台持久事件使用平台自己的序号，供客户端断线恢复。`: stream closed` 只表示订阅结束，Run 的执行结果仍由其状态和会话结果决定。

以上行为对应固定 Hermes 提交 `a382af23f4c067d23463b5781958684c2cda82bc` 的 `gateway/platforms/api_server_runs.py`（`_RunStream`、`_handle_run_events`）和 `gateway/platforms/api_server.py`（`_sse_frame`）。仓库内的准入探针覆盖断开后携带原生游标再次订阅的路径。[Hermes 准入探针](../../../scripts/qualification/probe_hermes.py)
