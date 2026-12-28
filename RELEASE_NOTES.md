# Harniqo 0.1.0 版本说明与支持矩阵

工程预览。当前尚未发布正式支持组合。客户端可按授权选择云端部署、发送指令、管理任务与比较结果。

Linux amd64 执行环境。模型列为计划核对的目标，正式支持精确到下方列出的模型、配置、能力和部署方式。其他组合均未获正式支持。

| Harness | 版本 | Adapter | 目标模型 | 级别 | 依据 |
| --- | --- | --- | --- | --- | --- |
| hermes | `a382af23f4c067d23463b5781958684c2cda82bc` | 0.1.0 | qwen3.8-flash、deepseek-v4.1-flash | 预览 | [检查](packages/adapters/hermes/adapter.test.ts) · [范围](docs/operations/m407-installed-switch-2026-12-28.json) |
| opencode | `1.19.5` | 0.1.0 | qwen3.8-flash、deepseek-v4.1-flash | 预览 | [检查](apps/runner/hermes-connector/opencode.test.ts) · [范围](deploy/workbench/opencode.md) |
| openclaw | `2026.10.8` | 0.1.0 | qwen3.8-flash、deepseek-v4.1-flash | 预览 | [检查](apps/runner/hermes-connector/openclaw.test.ts) · [范围](deploy/workbench/openclaw.md) |
| octop | `1.0.3b1` | 0.1.0 | qwen3.8-flash | 预览 | [检查](apps/runner/hermes-connector/octop.test.ts) · [范围](deploy/workbench/octop.md) |
| octop-harness | `1.0.5` | 无，SDK | qwen3.8-flash | 独立实验 | [检查](scripts/qualification/test_octop_sdk_restart.py) · [范围](research/octop-native-qualification.md) |
| octop-acp | `1.0.5` | 无，ACP | qwen3.8-flash | 独立实验 | [检查](scripts/qualification/test_octop_acp.py) · [范围](research/octop-acp-qualification.md) |
| dsh | `0.2.2-alpha.2` | 无，SDK | qwen3.8-flash | 独立实验 | [检查](scripts/qualification/test_dsh_operator.py) · [范围](deploy/qualification/dsh/qualification-results.json) |

## 镜像与限制

- **hermes** 支持当前工具策略配置。候选镜像逐块核对响应模型，每次最多缓存 2 MiB。续聊要求原始指令和已确认回答可核对。网关报告模型组，组内实际服务模型待核实。工作区 VM 与工具权限单独验收。 镜像 `sha256:aa17762d08f1acfa86575ca8f4d979c1e1fc07bc6af3b89f50c09175f6a5c3fb`。 Adapter 源码 SHA-256 `9616ab18b8ed45de2d0d0a6a697cc7148552fd015b56135af0d5ac76d919d01a`。
- **opencode** 支持专用服务与只读外接会话。要求服务端启用模型校验，每次最多缓存 2 MiB，校验后再交给 OpenCode。模型组名仅代表组。逐页核对会话，已确认的回复或文件操作记录不一致时禁止续聊。已受理的失败或取消轮次缺少可核对的摘要时，保留结果并要求新建会话。文件输出需另行审批，分支与强停止未开放。 镜像 `sha256:ef392b1148602b61ad4ea1e9dcca9b05337adc3c7ef9fc97434d632c69b8373c`。 Adapter 源码 SHA-256 `a16c81f8f6f5fe070d0e1645a91bacbcb5c81b40be7324f7bf544e028013ebcf`。
- **openclaw** 固定协议 4，要求包含响应模型校验的挂载，每次最多缓存 2 MiB。按设备和工作区绑定 Gateway，不能共用管理员身份。逐页核对已记录的指令、最终回答和所有助手步骤的模型与提供方，历史缺失或不一致时禁止续聊。 镜像 `sha256:eba17fa04b4ac5616496c2ce374a95afb6db6ff52d8bf73bf87dc8c7b8656cad`。 Adapter 源码 SHA-256 `920cc21fa582d02eb4a4552123e2d7e37d95f7c348821e4d96855bb61267d0b1`。
- **octop** 完整服务，按用户、专家与线程绑定。停止不保证撤回供应商请求。 镜像 `sha256:8dbb51439f4ff7597352035e30e7d0099e3ba6e143fd538c9a2f4a4cd0f932c7`。 Adapter 源码 SHA-256 `bd27351179208086835242ec737821782ff8e01ae5adde14462365fe6e3d1363`。
- **octop-harness** 独立 SDK 实验。受控模型下重启后可读历史并续聊。恢复审批时缺失原用户，禁止跨进程沿用审批。 镜像 `sha256:714e015d1c1281e1c91bd2ae67f39191b99c408eb7523b62a409831e912a73d5`。
- **octop-acp** 外层 Octop Harness 512，内层 OpenCode 1.19.5。分别记录调用、转换、用量和费用。 镜像 `sha256:2da776a4603d6cc979bb6fcd99dd5f07eec641c0c5810ba515299f0387f55eb0`。
- **dsh** 仅限预览 SDK 组合，缺细粒度取消。 镜像 `sha256:664991f530811b5390640625ea9fc585e2e279350170eb0101447aa56946c997`。

## 版本窗口

桌面与 Runner 使用契约 `0.1.0`，遵守平台返回的最低补丁版本。当前握手只接受 0.1 系列稳定补丁。握手成功不会扩大 Harness 支持范围。

升级前查看[兼容性与维护步骤](scripts/release/README.md#版本支持)，核对[测试用例](scripts/qualification/runtime-runs.md)。
