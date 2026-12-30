# M0-08 · 67 项交付索引和剩余投入估算

2026-12-22，依据开发分支 `bac60ff1`。这是待校准的排程草案。范围和每项完整退出条件以 [BACKLOG](BACKLOG.md) 为准。表中链接供定位交付物，不能单凭文件存在认定功能或验收通过。正式排期在 [M0-01～07 证据](M0-RESULTS.md)齐备、参与人员和资源窗口确认后冻结。

## 集中验收入口

2026-12-22 核对开发分支至 `62fb8246`（最近功能提交 `03aac9b9`）。下表按原任务给出交付入口和一份代表性记录，其他增量与失败历史见 [执行记录](BACKLOG.md)。记录内的版本是当时检查的版本。四项已有验收、62 项有可追溯源码的检查记录，M0-07 有资源快照。核对过程中补齐了 [M7-02 工作区分类预留](../operations/m702-workspace-reservations-2026-12-22.json)。旧宿主默认仍为全弹性，空闲时才能补录，容量演练前须核实实际登记。

1. 核对安装版 [下发](../../apps/desktop/src/renderer/workbench.tsx)、[桌面主进程](../../apps/desktop/src/main/workbench.ts)、[控制面](../../apps/control-plane/workbench-store/index.ts)、[执行端](../../apps/runner/supervisor/service.mjs) 的任务身份、事件、审批、文件及停止证明。M2-01 早期记录中分配给后续任务的对话与工作区路径已有实现。再沿 [Trial 调度](../../apps/control-plane/workbench-execution/trial-dispatch.ts) 核对比较、批测的真实执行、评分及重跑。未发现仍需先开发的必选链路，进入集中验收。运行结果以候选版本实测为准。
2. 按下表阶段门槛执行。先恢复指定执行机同步，保留可恢复点后部署同源候选和 Guest。M0-05 待真实 VM 隔离与恢复，M0-07 待资源确认，M0-08 待正式冻结。M5-06 待真实候选比较，M6-08 待 180 次 Trial 与对账，M8-04 待权限、供应链与许可结论。M7-08、M8-02、M8-03、M8-07 分别按表内双部署、原生安装、容量故障与发行用例执行，尚未执行的保持 TODO。
3. 对每个失败保留首次记录、实际版本、修复和复验范围。共享一次运行的证据时逐项验证判据是否相同。正式关闭以 [ACCEPTANCE](ACCEPTANCE.md) 和阶段 Issue 为准。

## 技术选择与资源前提

- [工作区](../../package.json)固定 Node 24.22.1、pnpm 11.5.2 和 TypeScript 6.0.3。[桌面](../../apps/desktop/package.json)使用 Electron 45.2.1。[控制面](../../apps/control-plane/package.json)使用 Fastify 5.12.8、Kysely 0.29.8 和 pg-boss 12.38.2。[Linux 包](../../deploy/private/bundle.py)按摘要锁定 PostgreSQL 17、对象存储、身份和密钥服务等镜像。执行机使用 Ubuntu 24.04 x64 的 KVM/QEMU/libvirt，具体宿主补丁、镜像和资源须随实际验收记录。
- [首批候选](../../RELEASE_NOTES.md)为 Hermes、OpenCode、OpenClaw 和 Octop 服务。逐个核对版本、原生命令、会话、权限、停机和用量来源。仍为预览，至少三个通过正式准入才能进行正式比较和批测。Octop SDK、委派 ACP 和 DSH 实验单列。模型资格记录含 qwen3.8-flash、deepseek-v4.1-flash。运行时严格按有效凭据、授权模型和预算，不据历史记录推定新的付费额度。
- [执行器试选](../../scripts/qualification/executor_comparison.py)用相同文件题、输入和回执丢失情形比较 Harbor 与 AgentCompass，关注结果保真、重复派发、身份及轨迹关联。[离线结果](../operations/m604-harbor-2026-12-21.json)均为 3/3。沿用[已接入的 Harbor 0.30.0](../../apps/runner/evaluation/README.md)，平台持有 Trial 身份、预算与调度。M6-04 仍须验证三个正式 Harness。M6-08 的 180 次基线、独立重跑和故障样本分别计量。
- 资源按[验收基线](../operations/ACCEPTANCE-BASELINE.md)登记。需要四种原生桌面组合、签名与公证、独立恢复目标、可用隔离执行和评分机、真实私有及 SaaS 环境。HTTP 与 HTTPS 入口、自有身份和外部 OIDC 均须覆盖。

## 估算口径

单位为维护者人时，含剩余实现复核、准备、操作和结果对账。已验收项计 0。单项按单模块 3～4 小时、跨组件 5～8 小时、多环境 10～18 小时初估。合计 **413 人时**，另预留 25% 的修复与复验时间后约 **516 人时**。这是容量假设，尚无实际人员承诺。外部等待、无人值守的执行时间和新发现的重大实现缺口单独估计。第一批实测后按实际工时校准。

按主责工作面汇总，产品 0，架构 7，集成 47，执行 25，发行 43，运维 83，平台 92，桌面 74，评测 42。主责表示工作分配建议，不代表已任命人员。平台负责控制面和存储，执行负责宿主与 Runner，集成负责 Harness，评测负责数据和评分，桌面负责用户工作流，运维负责站点，发行负责安装、签名与发布。架构和产品负责准入决策。

| 阶段 | 正式验收前置 | 剩余人时 | 通往本阶段完成的最长链中，属于本阶段的任务 |
| --- | --- | ---: | --- |
| M0 | 无 | 23 | M0-07 → M0-05 → M0-02 → M0-08 |
| M1 | M0 | 41 | M1-01 → M1-02 → M1-04 → M1-06 → M1-07 |
| M2 | M1 | 46 | M2-01 → M2-02 → M2-04 → M2-05 → M2-07 |
| M3 | M2 | 33 | M3-01 → M3-03 → M3-04 → M3-06 → M3-07 |
| M4 | M2 | 52 | M4-07 |
| M5 | M3、M4 | 25 | M5-01 → M5-02 → M5-03 → M5-04 → M5-05 → M5-06 |
| M6 | M5 | 52 | M6-01 → M6-02 → M6-05 → M6-06 → M6-07 → M6-08 |
| M7 | M4 | 68 | M7-08 |
| M8 | M6、M7 | 73 | M8-01 → M8-02 → M8-06 → M8-07 |

前置阶段的所有任务均需通过。M4-07 另等 M3，M7-08 另等 M6。因此 M4 和 M7 的其他工作可与前置交互或批测并行。若独立任务均能并行且无资源争用，最长依赖链累计 **233 小时**。这个下界用于判断并行机会，不承诺交付日期。缺证书、硬件或故障域可能改变实际关键路径。

M0-07 → M0-05 → M0-02 → M0-08 → M1-01 → M1-02 → M1-04 → M1-06 → M1-07 → M2-01 → M2-02 → M2-04 → M2-05 → M2-07 → M3-01 → M3-03 → M3-04 → M3-06 → M3-07 → M4-07 → M5-01 → M5-02 → M5-03 → M5-04 → M5-05 → M5-06 → M6-01 → M6-02 → M6-05 → M6-06 → M6-07 → M6-08 → M7-08 → M8-01 → M8-02 → M8-06 → M8-07

## 逐项工作

每行还继承上表的阶段门槛。额外前置中两位数字表示同阶段任务尾号，M 加数字表示整个阶段。AC 列列出主要场景编号，仅用于导航。表中顺序服务于集中验收，不限制开发期独立实现。

| 原任务 | 主责 | 额外前置 | 人时 | AC | 交付入口 | 实现检查与已有证据 |
| --- | --- | --- | ---: | --- | --- | --- |
| M0-01 产品 | 产品 | — | 0 | 03 | [PRD.md](../../docs/product/PRD.md) | [既有验收](M0-RESULTS.md#任务状态) |
| M0-02 契约 | 架构 | 05 | 4 | 04、06、29 | [openapi.json](../../packages/contracts/openapi.json) · [run-lifecycle.json](../../packages/contracts/run-lifecycle.json) | [首次契约核对](../operations/m002-contract-interface-2026-11-06.json) · [握手复验](../operations/m002-agent-compatibility-2026-12-22.json) |
| M0-03 首个 Harness | 集成 | — | 0 | 05、09 | [run_hermes_qualification.py](../../scripts/qualification/run_hermes_qualification.py) | [既有验收](M0-RESULTS.md#任务状态) |
| M0-04 多 Harness | 集成 | — | 0 | 15、16 | [m0-runtime-evidence-matrix.md](../../research/m0-runtime-evidence-matrix.md) | [既有验收](M0-RESULTS.md#任务状态) |
| M0-05 执行隔离 | 执行 | 07 | 12 | 12、13、30 | [workspace-vm.md](../../deploy/runner/workspace-vm.md) · [workspace_network.py](../../apps/runner/resource_broker/workspace_network.py) · [workspace-model.ts](../../apps/control-plane/workspace-model.ts) | [开发记录](../operations/m005-workspace-bindings-2026-12-22.json) |
| M0-06 开源与供应链 | 发行 | — | 0 | 26 | [LICENSE](../../LICENSE) · [DEPENDENCIES.md](../../docs/compliance/DEPENDENCIES.md) | [既有验收](M0-RESULTS.md#任务状态) |
| M0-07 验收与资源 | 运维 | — | 4 | 23、24、25 | [ACCEPTANCE-BASELINE.md](../../docs/operations/ACCEPTANCE-BASELINE.md) | [资源快照](../operations/m007-resource-readiness-2026-11-06.json) · [四组合构建](../operations/m007-component-builds-2026-12-22.json) |
| M0-08 排期与准入 | 架构 | 01、02、03、04、05、06、07 | 3 | 15、18 | 本表 · [executor_comparison.py](../../scripts/qualification/executor_comparison.py) | [开发记录](../operations/m008-delivery-index-2026-12-22.json) |
| M1-01 工程/CI | 发行 | — | 5 | 01、25 | [desktop.yml](../../.github/workflows/desktop.yml) · [build.mjs](../../apps/desktop/scripts/build.mjs) | [开发记录](../operations/m101-native-inputs-2026-12-22.json) · [内部安装](../operations/m101-native-install-2026-12-27.json) |
| M1-02 数据/存储 | 平台 | 01 | 6 | 01、27、31 | [release-schema.ts](../../apps/control-plane/release-schema.ts) · [recovery.ts](../../apps/control-plane/workbench-assets/recovery.ts) | [开发记录](../operations/m102-restored-files-2026-12-22.json) |
| M1-03 身份/桌面 | 桌面 | 01 | 6 | 02 | [oidc.ts](../../apps/desktop/src/main/oidc.ts) · [login-session.ts](../../apps/desktop/src/main/login-session.ts) | [开发记录](../operations/m103-login-lifecycle-2026-12-22.json) |
| M1-04 授权/协作 | 平台 | 02、03 | 6 | 02、03、27 | [team.ts](../../apps/control-plane/workbench-access/team.ts) · [team.tsx](../../apps/desktop/src/renderer/team.tsx) | [开发记录](../operations/m104-run-inputs-2026-12-22.json) |
| M1-05 Secret | 平台 | 04 | 5 | 03、12 | [provider-token.ts](../../apps/control-plane/provider-token.ts) · [mcp-oauth.ts](../../apps/model-egress/mcp-oauth.ts) | [开发记录](../operations/m105-output-credentials-2026-12-22.json) |
| M1-06 平台契约 | 平台 | 04 | 6 | 04、28、29 | [workbench-routes.ts](../../apps/control-plane/workbench-routes.ts) · [index.ts](../../apps/control-plane/workbench-queue/index.ts) | [开发记录](../operations/m106-submission-recovery-2026-12-22.json) |
| M1-07 桌面基础 | 桌面 | 06 | 4 | 02、06、25 | [environments.ts](../../apps/desktop/src/main/environments.ts) · [app.tsx](../../apps/desktop/src/renderer/app.tsx) | [开发记录](../operations/m107-project-directories-2026-12-22.json) |
| M1-08 可观测 | 运维 | 06 | 3 | 07、26 | [workbench-monitor.ts](../../apps/control-plane/workbench-monitor.ts) · [audit.tsx](../../apps/desktop/src/renderer/audit.tsx) | [开发记录](../operations/m108-access-changes-2026-12-22.json) |
| M2-01 Runner | 执行 | — | 5 | 14、30 | [api.ts](../../apps/control-plane/runner-registration/api.ts) · [service.mjs](../../apps/runner/supervisor/service.mjs) | [开发记录](../operations/m201-runner-2026-12-12.json) |
| M2-02 沙箱 | 执行 | 01 | 8 | 12、13、30 | [workspace_vm_base.py](../../scripts/deploy/workspace_vm_base.py) · [managed-vm.mjs](../../deploy/workbench/managed-vm.mjs) · [workspace-vm.mjs](../../apps/runner/supervisor/workspace-vm.mjs) | [开发记录](../operations/m202-isolated-workspaces-2026-12-22.json) |
| M2-03 Adapter | 集成 | — | 5 | 05、08、09 | [adapter.ts](../../packages/adapters/hermes/adapter.ts) · [persistent.ts](../../apps/runner/hermes-connector/persistent.ts) | [开发记录](../operations/m203-unsupported-operation-2026-12-22.json) |
| M2-04 部署/配置 | 平台 | 02、03 | 5 | 05、14 | [managed-preparations.ts](../../apps/control-plane/workbench-store/managed-preparations.ts) · [deployment-preparations.tsx](../../apps/desktop/src/renderer/deployment-preparations.tsx) | [开发记录](../operations/m204-managed-host-2026-12-15.json) |
| M2-05 执行可靠性 | 平台 | 04 | 8 | 04、07、08、28 | [index.ts](../../apps/control-plane/workbench-execution/index.ts) · [dispatch.ts](../../apps/control-plane/runner-registration/dispatch.ts) | [开发记录](../operations/m205-vm-interruption-2026-12-15.json) |
| M2-06 会话/事件 | 桌面 | 05 | 4 | 06、29 | [run-stream.ts](../../apps/desktop/src/main/run-stream.ts) · [workbench.tsx](../../apps/desktop/src/renderer/workbench.tsx) | [开发记录](../operations/m206-terminal-activity-2026-12-15.json) |
| M2-07 文件/产物 | 平台 | 05 | 6 | 11、31 | [store.ts](../../apps/control-plane/workbench-assets/store.ts) · [files.ts](../../apps/runner/hermes-connector/files.ts) · [files.ts](../../apps/desktop/src/main/files.ts) | [开发记录](../operations/m207-native-file-2026-12-22.json) |
| M2-08 用量/预算 | 平台 | 04 | 5 | 13、22 | [limits.ts](../../apps/control-plane/workbench-usage/limits.ts) · [run-usage.tsx](../../apps/desktop/src/renderer/run-usage.tsx) | [开发记录](../operations/m208-execution-limits-2026-12-20.json) |
| M3-01 对话 UI | 桌面 | — | 4 | 05、06、29 | [run-activity.tsx](../../apps/desktop/src/renderer/run-activity.tsx) · [run-history.tsx](../../apps/desktop/src/renderer/run-history.tsx) | [开发记录](../operations/m301-native-log-2026-12-20.json) |
| M3-02 连续工作 | 桌面 | 01 | 5 | 06、09 | [session-branches.tsx](../../apps/desktop/src/renderer/session-branches.tsx) · [session-branches.ts](../../apps/control-plane/workbench-store/session-branches.ts) · [外部部署预留](../../apps/control-plane/workbench-store/148-plugin-handoff.sql) | [开发记录](../operations/m302-cross-harness-2026-12-20.json) · [插件回复交接](../operations/m302-plugin-handoff-2026-12-30.json) |
| M3-03 人工审批 | 平台 | 01 | 5 | 03、10 | [tool-approvals.tsx](../../apps/desktop/src/renderer/tool-approvals.tsx) · [store.ts](../../apps/control-plane/workbench-execution/store.ts) | [开发记录](../operations/m303-output-approvals-2026-12-20.json) |
| M3-04 用户输入 | 桌面 | 03 | 4 | 04、06、10 | [question-inbox.tsx](../../apps/desktop/src/renderer/question-inbox.tsx) · [submission-cursor.ts](../../apps/desktop/src/main/submission-cursor.ts) | [开发记录](../operations/m304-clarification-2026-12-20.json) |
| M3-05 文件体验 | 桌面 | 01 | 5 | 11、31 | [preview.ts](../../apps/desktop/src/main/preview.ts) · [artifact-preview.tsx](../../apps/desktop/src/renderer/artifact-preview.tsx) | [开发记录](../operations/m305-artifact-preview-2026-12-20.json) |
| M3-06 任务中心 | 桌面 | 03、04 | 5 | 06、25 | [task-center.tsx](../../apps/desktop/src/renderer/task-center.tsx) · [tasks.ts](../../apps/control-plane/workbench-store/tasks.ts) | [开发记录](../operations/m306-task-center-2026-12-20.json) |
| M3-07 失败与恢复 | 桌面 | 02、06 | 5 | 07、08、09 | [run-recovery.tsx](../../apps/desktop/src/renderer/run-recovery.tsx) · [run-diagnostic.tsx](../../apps/desktop/src/renderer/run-diagnostic.tsx) | [开发记录](../operations/m307-run-recovery-2026-12-20.json) |
| M4-01 目录/能力 | 集成 | — | 3 | 15 | [runtime-catalog.mjs](../../deploy/workbench/runtime-catalog.mjs) · [runtime-catalog.tsx](../../apps/desktop/src/renderer/runtime-catalog.tsx) | [开发记录](../operations/m401-runtime-catalog-2026-12-20.json) |
| M4-02 OpenClaw | 集成 | 01 | 8 | 05、09、10、15 | [gateway.ts](../../packages/adapters/openclaw/gateway.ts) · [openclaw-provision.mjs](../../deploy/workbench/openclaw-provision.mjs) | [开发记录](../operations/m402-openclaw-provision-2026-12-20.json) |
| M4-03 OpenCode | 集成 | 01 | 8 | 05、09、10、15 | [server.ts](../../packages/adapters/opencode/server.ts) · [opencode-provision.mjs](../../deploy/workbench/opencode-provision.mjs) | [开发记录](../operations/m403-opencode-diagnostics-2026-12-20.json) |
| M4-04 Octop | 集成 | 01 | 10 | 09、10、16 | [service.ts](../../packages/adapters/octop/service.ts) · [octop-provision.mjs](../../deploy/workbench/octop-provision.mjs) · [run_octop_acp.py](../../scripts/qualification/run_octop_acp.py) | [开发记录](../operations/m404-octop-usage-2026-12-20.json) |
| M4-05 配置/扩展 | 平台 | 01 | 7 | 03、10、12 | [deployment-configuration.tsx](../../apps/desktop/src/renderer/deployment-configuration.tsx) · [workspace-mcp.ts](../../apps/control-plane/workspace-mcp.ts) | [开发记录](../operations/m405-mcp-consent-2026-12-21.json) |
| M4-06 生命周期 | 运维 | 05 | 8 | 09、14 | [deployment-admission.ts](../../apps/control-plane/workbench-store/deployment-admission.ts) · [rollout-export.mjs](../../deploy/workbench/rollout-export.mjs) · [workspace_vm_transfer.py](../../scripts/deploy/workspace_vm_transfer.py) | [开发记录](../operations/m406-vm-transfer-2026-12-21.json) |
| M4-07 多集成准入 | 集成 | 02、03、04、06、M3 | 8 | 15、16 | [runtime-matrix.mjs](../../deploy/workbench/runtime-matrix.mjs) · [runtime-matrix.yml](../../.github/workflows/runtime-matrix.yml) | [开发记录](../operations/m407-runtime-matrix-2026-12-21.json) |
| M5-01 对比配置 | 桌面 | — | 3 | 17、19 | [comparisons.tsx](../../apps/desktop/src/renderer/comparisons.tsx) · [execution-manifest.ts](../../apps/control-plane/workbench-store/execution-manifest.ts) | [开发记录](../operations/m501-comparison-2026-12-21.json) |
| M5-02 执行隔离 | 平台 | 01 | 6 | 12、17、22 | [comparison-dispatch.ts](../../apps/control-plane/workbench-store/comparison-dispatch.ts) · [128-workspace-file-requirements.sql](../../apps/control-plane/workbench-store/128-workspace-file-requirements.sql) | [开发记录](../operations/m502-file-slots-2026-12-22.json) |
| M5-03 对比工作台 | 桌面 | 02 | 3 | 17 | [comparison-results.tsx](../../apps/desktop/src/renderer/comparison-results.tsx) | [开发记录](../operations/m503-project-artifacts-2026-12-22.json) |
| M5-04 指标/选择 | 桌面 | 03 | 4 | 17、21 | [comparison-analysis.tsx](../../apps/desktop/src/renderer/comparison-analysis.tsx) · [comparison-analysis.ts](../../apps/control-plane/workbench-store/comparison-analysis.ts) | [开发记录](../operations/m504-measurements-2026-12-21.json) |
| M5-05 复用/重跑 | 平台 | 04 | 3 | 17、19 | [comparison-reuse.tsx](../../apps/desktop/src/renderer/comparison-reuse.tsx) · [comparison-reuse.ts](../../apps/control-plane/workbench-store/comparison-reuse.ts) | [开发记录](../operations/m505-reuse-2026-12-21.json) |
| M5-06 纵向验收 | 评测 | 05 | 6 | 10、17、22 | [README.md](../../examples/evaluation/comparison/README.md) · [comparison-cases.mjs](../../scripts/qualification/comparison-cases.mjs) | [开发记录](../operations/m506-matrix-requirements-2026-12-22.json) |
| M6-01 任务集 | 评测 | — | 3 | 18、19 | [datasets.ts](../../apps/control-plane/workbench-store/datasets.ts) · [datasets.tsx](../../apps/desktop/src/renderer/datasets.tsx) | [开发记录](../operations/m601-datasets-2026-12-21.json) |
| M6-02 清单/矩阵 | 平台 | 01 | 4 | 18、19 | [experiments.ts](../../apps/control-plane/workbench-store/experiments.ts) · [experiments.tsx](../../apps/desktop/src/renderer/experiments.tsx) | [开发记录](../operations/m602-experiments-2026-12-21.json) |
| M6-03 调度/预算 | 平台 | 02 | 8 | 13、18、22 | [experiment-dispatch.ts](../../apps/control-plane/workbench-store/experiment-dispatch.ts) · [trial-dispatch.ts](../../apps/control-plane/workbench-execution/trial-dispatch.ts) | [开发记录](../operations/m603-m605-grading-spend-2026-12-21.json) |
| M6-04 执行器接入 | 评测 | 02 | 6 | 05、18、19 | [harniqo_harbor.py](../../apps/runner/evaluation/harniqo_harbor.py) · [harbor.ts](../../apps/control-plane/workbench-execution/harbor.ts) | [开发记录](../operations/m604-dispatch-2026-12-21.json) |
| M6-05 独立评分 | 评测 | 02 | 10 | 12、20 | [verifier.py](../../apps/runner/evaluation/verifier.py) · [grading.mjs](../../apps/runner/supervisor/grading.mjs) · [trial-reviews.tsx](../../apps/desktop/src/renderer/trial-reviews.tsx) | [开发记录](../operations/m605-verification-archive-2026-12-21.json) |
| M6-06 结果分析 | 评测 | 03、04、05 | 5 | 21、22 | [experiment-report.ts](../../apps/control-plane/workbench-store/experiment-report.ts) · [experiment-report.tsx](../../apps/desktop/src/renderer/experiment-report.tsx) | [开发记录](../operations/m606-experiment-report-2026-12-21.json) |
| M6-07 重跑/交换 | 桌面 | 06 | 4 | 19、21 | [experiment-exchange.ts](../../apps/desktop/src/main/experiment-exchange.ts) · [experiment-history-comparison.tsx](../../apps/desktop/src/renderer/experiment-history-comparison.tsx) | [开发记录](../operations/m607-rerun-exchange-2026-12-21.json) |
| M6-08 规模验收 | 评测 | 07 | 12 | 18、19、20、21、22 | [README.md](../../scripts/qualification/evaluation/README.md) · [check-scale.mjs](../../scripts/qualification/evaluation/check-scale.mjs) | [开发记录](../operations/m608-scale-qualification-2026-12-21.json) |
| M7-01 私有安装 | 运维 | — | 8 | 01、23 | [control.py](../../deploy/private/control.py) · [execution.py](../../deploy/private/execution.py) · [README.md](../../deploy/private/README.md) | [开发记录](../operations/m701-linux-bundles-2026-12-22.json) |
| M7-02 SaaS | 运维 | — | 10 | 03、12、23 | [fleet.py](../../deploy/saas/fleet.py) · [edge.py](../../deploy/saas/edge.py) · [工作区预留](../../apps/control-plane/workbench-store/129-workspace-reservations.sql) | [开发记录](../operations/m702-workspace-reservations-2026-12-22.json) |
| M7-03 备份/恢复 | 运维 | 01、02 | 10 | 01、24 | [backup_job.py](../../deploy/private/backup_job.py) · [data_recovery.py](../../deploy/private/data_recovery.py) · [recovery.md](../../deploy/private/recovery.md) | [开发记录](../operations/m703-online-2026-12-21.json) |
| M7-04 升级兼容 | 运维 | 03 | 8 | 14、24 | [runner_cutover.py](../../deploy/private/runner_cutover.py) · [rollout.py](../../deploy/saas/rollout.py) | [开发记录](../operations/m704-saas-rollout-2026-12-22.json) |
| M7-05 运营配额 | 平台 | 01、02 | 6 | 13、22 | [spend.mjs](../../deploy/workbench/spend.mjs) · [project-budget.tsx](../../apps/desktop/src/renderer/project-budget.tsx) | [开发记录](../operations/m705-usage-limits-2026-12-22.json) |
| M7-06 执行运维 | 运维 | 01、02 | 6 | 07、24、30 | [main-operations.ts](../../apps/control-plane/main-operations.ts) · [alerts.yml](../../deploy/operations/alerts.yml) | [开发记录](../operations/m706-execution-operations-2026-12-22.json) |
| M7-07 数据/诊断 | 平台 | 01、02 | 6 | 03、26、31 | [workbench-retention.ts](../../apps/control-plane/workbench-retention.ts) · [diagnostic.ts](../../apps/desktop/src/main/diagnostic.ts) | [开发记录](../operations/m707-restore-retention-2026-12-22.json) |
| M7-08 双模式演练 | 运维 | 04、05、06、07、M6 | 14 | 23、24 | [dual-site-drill.md](../../deploy/operations/dual-site-drill.md) · [bootstrap.mjs](../../deploy/workbench/bootstrap.mjs) | [开发记录](../operations/m708-restored-site-2026-12-22.json) |
| M8-01 桌面发行 | 发行 | — | 10 | 25 | [distribution.mjs](../../apps/desktop/scripts/distribution.mjs) · [sign-update.mjs](../../apps/desktop/scripts/sign-update.mjs) | [开发记录](../operations/m801-desktop-updates-2026-12-22.json) |
| M8-02 三端流程 | 桌面 | 01 | 18 | 02、06、25 | [DESKTOP-E2E.md](../../docs/operations/DESKTOP-E2E.md) · [installed-dialogue.mjs](../../apps/desktop/scripts/installed-dialogue.mjs) · [安装版混合实验](../../scripts/qualification/installed-mixed.sh) | [开发记录](../operations/m802-installed-dialogue-2026-12-22.json) · [Ubuntu D07 子项](../operations/m802-installed-mixed-2026-12-30.json) |
| M8-03 性能/故障 | 运维 | — | 12 | 13、24、30 | [README.md](../../scripts/qualification/capacity/README.md) | [开发记录](../operations/m803-capacity-2026-12-22.json) |
| M8-04 权限/供应链 | 发行 | 01 | 12 | 03、11、12、26、27 | [isolation-drill.md](../../deploy/operations/isolation-drill.md) · [materials.py](../../deploy/private/materials.py) · [source.py](../../scripts/release/source.py) | [开发记录](../operations/m804-public-native-2026-12-22.json) |
| M8-05 可重建开源交付 | 发行 | 04 | 6 | 01、26 | [restore.sh](../../scripts/release/restore.sh) · [CONTRIBUTING.md](../../CONTRIBUTING.md) · [SECURITY.md](../../SECURITY.md) | [开发记录](../operations/m805-source-delivery-2026-12-22.json) |
| M8-06 版本支持 | 集成 | 02、03 | 5 | 15、16 | [support.mjs](../../scripts/release/support.mjs) · [runtime-support.json](../../deploy/workbench/runtime-support.json) | [开发记录](../operations/m806-model-support-2026-12-22.json) |
| M8-07 发布演练 | 发行 | 05、06 | 10 | 23、24、25、26 | [RELEASE-DRILL.md](../../docs/operations/RELEASE-DRILL.md) · [drill.mjs](../../scripts/release/drill.mjs) | [开发记录](../operations/m807-release-drill-2026-12-22.json) |
