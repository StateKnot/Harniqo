# Harniqo 开发任务清单

进度更新：2026-12-27。原 67 项中，4 项已验收，53 项已实现待集中验收，6 项进行中，4 项待执行实装或演练。已进入[集中验收](DELIVERY.md#集中验收入口)。仅 ACCEPTED 计入已验收。

计划基线见 [ROADMAP](ROADMAP.md)，实现设计见 [ARCHITECTURE](../architecture/ARCHITECTURE.md)，详细验收方法见 [ACCEPTANCE](ACCEPTANCE.md)，本轮脱敏结果见 [M0 执行证据索引](M0-RESULTS.md)。每行是后续开发与验收单元，可按实现需要继续拆成子任务；拆分不能删除原验收条件。交付物是否已存在及通过验收，以状态和对应证据为准。

## 状态与依赖

`TODO → IN_PROGRESS → IMPLEMENTED → VERIFIED → ACCEPTED`；确有缺失外部条件时记 `BLOCKED` 并记录原因。`VERIFIED` 需要真实集成证据；`ACCEPTED` 需要覆盖本任务全部验收条件。

按用户 2026-12-10 指令执行[先全量开发、后集中验收](MAINLINE.md#开发与集中验收顺序)。下表的阶段门槛用于正式验收；开发按实际实现依赖推进。完整实现标记“已实现，待集中验收（IMPLEMENTED）”，子项单独记录，纯验收任务保持待执行；既有已验收结果不回退，也不自动扩大范围。

| 阶段 | 任务数 | 任务状态分布 | 正式验收前置门槛 |
| --- | ---: | --- | --- |
| M0 | 8 | 4 ACCEPTED，1 IMPLEMENTED，3 IN_PROGRESS | M0-01/03/04/06 完成；契约待冻结，生产执行准入与资源落实继续 |
| M1 | 8 | 8 IMPLEMENTED | M1-01 工程、M1-06 身份发现和 M1-07 HTTP/HTTPS 环境探测已按[主线排程](MAINLINE.md)取得子项证据。M1 整体验收需通过 M0 基线 |
| M2 | 8 | 8 IMPLEMENTED | M1 身份、存储、契约与 CI 通过 |
| M3 | 7 | 7 IMPLEMENTED | M2 真实闭环通过 |
| M4 | 7 | 7 IMPLEMENTED | M2 核心契约通过；完整交互依赖 M3 |
| M5 | 6 | 5 IMPLEMENTED，1 IN_PROGRESS | M3、M4 正式准入通过 |
| M6 | 8 | 7 IMPLEMENTED，1 IN_PROGRESS | 执行依赖 M5 公共能力；任务集/评分设计可提前 |
| M7 | 8 | 7 IMPLEMENTED，1 TODO | M4 后可开发运营项；最终联调依赖 M6 |
| M8 | 7 | 3 IMPLEMENTED，1 IN_PROGRESS，3 TODO | M6、M7 通过，原生系统和签名资源到位 |

同一阶段内，先做被其他任务使用的契约与数据，再接通接口、执行端和界面。可以并行实现独立模块；阶段的开发交付齐备后推进后续开发，阶段关闭仍要求全部相关任务验收。任务进展在文末执行记录中登记；阶段表随实际结果更新。

## M0：范围、契约与真实技术准入（8 项）

| ID | 工作面 | 要完成的开发准备或验证 | 交付物 | 验收条件 | 状态 |
| --- | --- | --- | --- | --- | --- |
| M0-01 | 产品 | 固定私有部署/SaaS 的操作者、资源权限与关键用户流程；明确首版边界和导航 | PRD、用户流程、权限矩阵 | 部署、持续对话、审批、文件交付、单任务对比、批量评测均有完整输入/结果/失败流程；没有“默认支持所有 Harness” | ✅ 已开发完成（ACCEPTED，产品规格） |
| M0-02 | 契约 | 定义资源归属、Deployment/RuntimeInstance、Trial→Run→Attempt、状态、命令、事件、能力、文件授权及组件握手；审阅深模块 Interface | 技术架构、Schema/OpenAPI 初稿、状态与时序图、契约测试清单 | 重复命令、断线、取消竞态、未知执行、过期审批和不兼容组件均有确定行为；客户端与 Runner 无需了解内部表结构；文档不替代 Schema 与真实准入 | IMPLEMENTED（[代理握手与契约复验](../operations/m002-agent-compatibility-2026-12-22.json)已通过，真实隔离准入和冻结待完成） |
| M0-03 | 首个 Harness | 在真实环境固定 Hermes 候选版本，使用两个获准的可替换模型端点，验证工具闭环、拒绝、取消和原生续聊；不满足则记录替代决定 | 可重复验证脚本/测试、原始日志、版本及模型证据 | 实际模型 ID/endpoint 与配置一致；任务真调用工具并产生文件；停止得到执行端确认；缺失能力没有被模拟成成功 | ✅ ACCEPTED · 已开发完成（固定受控组合；能力限制见证据索引） |
| M0-04 | 多 Harness | 对 OpenClaw、OpenCode、Octop 服务、Octop Harness 和 DSH 做最小能力验证；比较 HarnessRouter 复用成本；锁定 3 个正式目标和 Octop 交付边界 | 能力矩阵、接入顺序、复用/自建决策及各候选证据 | 完整服务、底层 Harness、外部 ACP 委派分别记身份；每个正式目标有运行证据；淘汰或预览有具体原因 | ✅ 已开发完成（ACCEPTED；三个正式开发目标及Octop/DSH具体范围已锁定，非正式Adapter交付） |
| M0-05 | 执行隔离 | 验证 KVM/libvirt 权限、实际 VM 启停、网络、文件、镜像、资源限制和回收；确定控制面与执行面的实际部署位置 | 一种真实可用的隔离后端、验证报告、执行拓扑 | VM 内 Agent 无法访问宿主控制身份、Docker socket、管理网和其他组织数据；VM 故障可确认并回收；不能只检查设备存在 | IN_PROGRESS（封闭基线通过，前两轮 NIC 失败保留，第三轮 82 检查通过且精确临时策略已恢复。固定实例组期限/进程恢复、v2 实际 CPU/内存/swap 与 CPU 压力、有界 console、本地 SQLite 事件 spool 恢复/容量停止、显式 Host QEMU OOM 恢复、四操作本地 IPC 身份/ACL、专用稳定账号、跨 UID 服务上下文和 bootstrap API ACL 有子项证据。[Supervisor 满盘处理](../../deploy/runner/supervisor.md#full-state-volume)与[工作区挂载核对](../../deploy/runner/workspace-vm.md#check-workspace-isolation-before-admission)已接入，完整生产执行边界未验收） |
| M0-06 | 开源与供应链 | 按已确定的 MIT 保留/补齐正式 LICENSE 与作者声明，清点拟复用代码、依赖、任务数据、图标、字体和二进制；形成版本策略 | MIT LICENSE、第三方来源清单、依赖基线与关键 ADR | 许可证覆盖拟分发范围；非商业/附加授权项目没有进入默认商用发行；无未经确认来源的拷贝 | ✅ 已开发完成（ACCEPTED，当前来源与依赖基线） |
| M0-07 | 验收与资源 | 锁定正式支持 OS/架构/版本、原生 CI 与签名资源、目标并发、事件延迟、RPO/RTO、保留期、预算渠道和备份位置 | 验收基线、容量/SLO 表、外部资源阻塞表 | 所有阈值有数字、负载条件和验证方法；缺少签名、模型、存储或隔离资源时有明确解除条件；不假定 Ubuntu 可替代三端 | IN_PROGRESS（E79 已核主机和原生构建资源；仍需登记目标桌面、签名和独立备份资源） |
| M0-08 | 排期与准入 | 汇总验证结果，锁定具体技术版本、首批模型与 Harness、主评测执行器试选方法；估算 67 项任务并识别关键路径 | 决策记录、更新后的本清单、投入与排期 | M0-01～07 有验收证据；关键可行性问题已解决；后续任务的负责人/工作面、前置条件和估时可执行 | IN_PROGRESS。已核对[67 项交付与检查记录](DELIVERY.md#集中验收入口)。正式冻结依赖 M0-01～07 证据、资源和实际人员安排。 |

## M1：安全工程底座（8 项）

| ID | 工作面 | 要开发什么 | 交付物 | 验收条件 | 状态 |
| --- | --- | --- | --- | --- | --- |
| M1-01 | 工程/CI | 在服务器安装并锁定 Node LTS/pnpm；建立 monorepo、依赖锁、类型检查与三端原生构建 CI；实现版本产物标识 | 工程骨架、CI、三端内部验收包 | 干净 checkout 按文档可构建；macOS/Windows/Linux 均由原生环境构建并安装冒烟；包可追溯源码提交 | 已实现，待集中验收（IMPLEMENTED）。工具链、依赖锁、三端构建和来源回读、安装版检查已接入。当前版四组合已有[同源原生构建](../operations/m007-component-builds-2026-12-22.json)，目标系统安装仍待验。 |
| M1-02 | 数据/存储 | PostgreSQL Schema、事务/迁移、对象存储授权接口、数据归属和基础恢复流程 | migrations、存储模块、备份恢复脚本 | 空库初始化与已有数据升级均通过；恢复后的业务记录和对象一致；数据路径不由客户端直接决定 | 已实现，待集中验收（IMPLEMENTED）。发布迁移、授权、文件回收、备份和恢复核对已接入。本机真实对象服务与物理备份联合恢复通过，独立备份介质与完整站点恢复待验。 |
| M1-03 | 身份/桌面 | OIDC 授权码+PKCE、系统浏览器登录、回调、防伪 state、刷新/撤销、OS 凭据存储；私有部署身份配置 | 身份服务与三端登录流程 | 过期、重放、错误回调、退出和撤权被正确处理；生产不启用测试身份；Token 不进入 renderer 存储或日志 | 已实现，待集中验收（IMPLEMENTED）。浏览器 PKCE、系统凭据存储、续期、过期与退出撤销、私有身份和外部 OIDC 配置已实现。[独立身份服务续期与撤权](../operations/m103-live-session-2026-12-27.json)在本机临时环境通过。三端安装版、外部身份与实际传输撤权待验。 |
| M1-04 | 授权/协作 | 组织、项目、邀请、成员、角色与资源授权；建立跨组织资源的负向测试 | 管理 API/UI、角色矩阵、授权中间件 | 两组织互猜资源 ID、下载、订阅、列表、修改均被拒绝；撤权对现有连接与后续命令生效 | 已实现，待集中验收（IMPLEMENTED）。组织、邀请、成员角色、项目授权、共享任务及输入与产物、审批和代停路径已实现。[成员名单撤权与过期响应](../operations/m104-roster-withdrawal-2026-12-27.json)已通过本机分项复验。AC-02/03 真实双组织、三端与传输中撤权待验。 |
| M1-05 | Secret | 密钥引用、加密存储/秘密提供方、按任务临时取用、轮换、失效、日志脱敏；限制客户端可见内容 | Secret 接口、凭据设置 UI、轮换流程 | API 不返回明文长期凭据；日志/错误/导出不泄露；撤销后新执行不能继续使用旧授权 | 已实现，待集中验收（IMPLEMENTED）。模型引用、MCP 授权与版本管理、OpenBao 按需取用、轮换和失效、原生回复及文件凭据检查和日志脱敏已实现。实装轮换撤权、日志及导出检查待验。 |
| M1-06 | 平台契约 | 实现 `/v1`、版本握手、幂等命令接受、事务内任务登记、持久事件与 SSE 鉴权/补取骨架 | contracts/client 包、控制面基础接口 | 重复提交返回同一逻辑结果；同键异内容拒绝；事务失败无半成业务；不兼容组件得到可操作错误 | 已实现，待集中验收（IMPLEMENTED）。版本协商、命令回执、事务入队、事件补取和跨重启核对已接入，[指令丢失回执复验](../operations/m106-ac04-receipt-2026-12-22.json)通过服务端并发、回滚与响应断开场景，[桌面进程恢复与授权](../operations/m106-desktop-recovery-2026-12-22.json)通过本机和 Linux 运行矩阵，待安装版验证 |
| M1-07 | 桌面基础 | 环境连接与证书校验、组织项目导航、受限 IPC、升级兼容提示、基础组件与无障碍/键盘流程 | 三端客户端骨架与安全边界 | 可连接多个平台环境并隔离本地凭据；恶意 URL/IPC/Markdown 不能调用本机任意能力；渲染器不具 Node 权限 | 已实现，待集中验收（IMPLEMENTED）。HTTP/HTTPS、多环境凭据隔离、按组织入口和项目导航、受限 IPC、兼容提示与键盘流程已接入。[HTTP 登录后补齐工作台地址](../operations/m107-http-workbench-2026-12-27.json)已在 Mac 工程包与受控界面分项复验。三端安装与真实多组织切换待验。 |
| M1-08 | 可观测 | 结构化日志、错误分类、关联 ID、审计事件、健康/就绪检查、基础指标 | 观测与审计模块、诊断说明 | 一次请求能追到后台任务；敏感 payload 不默认采集；身份、配置和授权改变可审计；日志有轮转/保留限制 | 已实现，待集中验收（IMPLEMENTED）。指令关联、错误分类、私有健康与指标、日志轮转模板、身份与配置授权审计及桌面查询已接入。真实多节点诊断、日志保留和撤权验收待执行。 |

## M2：第一个 Harness 的真实端到端闭环（8 项）

| ID | 工作面 | 要开发什么 | 交付物 | 验收条件 | 状态 |
| --- | --- | --- | --- | --- | --- |
| M2-01 | Runner | 一次性登记、短期服务凭据/mTLS、心跳、容量、撤销、租约与安全拉取任务 | Runner 服务与登记/撤销 API | 未登记或已撤销 Runner 不能领任务；断线重连身份一致；证书与注册令牌不泄露给 Agent | IMPLEMENTED（已实现，待集中验收）。一次性登记与证书轮换、容量心跳、撤销、定向领单、租约及重连恢复已接入工作台。指定服务器 Linux 服务实装、安装版与真实模型、故障和负载列入集中验收。 |
| M2-02 | 沙箱 | 实现 M0 选定 VM 后端；在工作区根目录的 images/ 保存镜像/归档/写入层及清单，完成构建/校验、HOME/工作区、网络/CPU/内存/磁盘/时长限制及销毁 | 执行后端、镜像与 SHA-256 清单、资源清单 | 不同组织、未授权工作区、不同 Trial/候选的文件和记忆隔离；同一获准工作区连续 Run 可保留状态且保持单写者；超限终止可见；异常进程与 VM 可定位和回收；Agent 不能访问管理接口；镜像位置和校验符合规范 | 已实现，待集中验收（IMPLEMENTED）。基础盘、托管分配与销毁、执行租约和资源限制已接入。托管候选与 Trial 独立分配、满载等待及确认后回收已实现。[KVM 双虚机文件指令](../operations/m202-hermes-pair-2026-12-24.json)通过。跨租户文件与记忆隔离、故障和超限待验。 |
| M2-03 | Adapter | 实现首个通过 M0 准入的真实 Adapter，保留 native session/run/tool ID，提供能力与原始事件 | 首个 Adapter、契约测试及锁定运行包 | 新建、执行、事件、停止、原生会话和文件按声明工作；不支持操作返回类型化错误；真实模型调用证据完整 | 已实现，待集中验收（IMPLEMENTED）。固定 Hermes 版本、适配器指纹、能力登记、原生身份和事件、停止与文件工具已接入。[Hermes 原生历史回退](../operations/m203-native-continuity-2026-12-27.json)已分层核对。旧版两轮实测单独保留，新版真实模型和能力矩阵待验。 |
| M2-04 | 部署/配置 | 实现首个托管部署、运行配置快照、模型和资源选择、启动/健康/失败/排空状态；提供最小可用桌面操作 | 部署与配置 API/UI、实际健康核对 | 用户在客户端完成配置、部署并启动真实任务；服务启动成功需通过健康和身份检查；失败可诊断并清理 | 已实现，待集中验收（IMPLEMENTED）。常驻目标选择、健康及安装版真实任务通过。项目部署、成员授权、排空/恢复、配置修订、专用 Hermes 与托管 VM 准备、诊断、重试和清理已实现。指定环境安装版完整配置、KVM 冷启动与真实执行、故障和清理仍待验收。 |
| M2-05 | 执行可靠性 | Run/Attempt、队列消费、幂等、租约/fencing、原生进程核对、取消与终态竞态、重启对账 | 执行协调器与恢复/取消测试 | 杀 Worker 不静默丢任务；旧进程未确认终止前无第二执行写同一工作区；取消仅在执行端确认后到终态；状态不明进入 reconciling | 已实现，待集中验收（IMPLEMENTED）。常驻执行、有限授权、停止证明及冷启动恢复已有实测。专用 Hermes 与出站 Runner 执行、取消、启动回执、Worker 硬退出后同 Attempt 终态与产物恢复、VM 中断与停机核对已实现。[桌面停止与重开](../operations/m205-stream-stop-2026-12-26.json)通过受控网关集成测试。指定环境的 AC-07/08 与容量仍待集中验收。 |
| M2-06 | 会话/事件 | 会话归属、持久流、游标补取/去重、流量上限、断线恢复、历史分页和桌面基础对话 | Session/Run API、事件存储、对话与重连 UI | 退出桌面后云任务继续；API/客户端重启后补全历史与状态；大事件不撑爆内存；终态可重新查询 | 已实现，待集中验收（IMPLEMENTED）。安装版基础对话已验证。历史分页、断线续读、原生预览与工具结果、连续确认与重传、终态工具摘要和过期提示已实现。[无本地回执恢复、待办刷新与长回复](../operations/m206-history-reconnect-2026-12-27.json)已在受控环境复验。指定环境三端安装版、真实执行与网络负载待验。 |
| M2-07 | 文件/产物 | 输入上传、快照/hash、大小/类型限制、隔离挂载、产物提交、对象授权和下载追溯 | 文件 API、输入/产物存储与 UI | 输入不随源文件后续修改而变；路径穿越/符号链接不能越界；下载绑定归属与有效期；产物能追到 Run/Attempt | 已实现，待集中验收（IMPLEMENTED）。已覆盖快照、授权、上传恢复、Hermes 工具、Runner 发布、下载追溯及回收。[单次续传和撤权](../operations/m207-range-recovery-2026-12-27.json)通过本机分项。Hermes 单产物上限 2 MiB，真实隔离与安装版待验。 |
| M2-08 | 用量/预算 | 从第一条运行记录模型/环境用量、精度与来源；预留、释放、并发配额、超时/步数/token 限制 | 用量账本、预算准入与执行限制 | 重复命令不重复预留；失败/取消保留已产生费用；未知费用不显示为零；预算口径与在途请求边界可查 | 已实现，待集中验收（IMPLEMENTED）。含模型与环境用量、并发与金额预留、释放和对账、超时、受管工具步数与输入输出额度。真实 VM、模型、异常停止与在途费用待验。 |

## M3：完整可持续使用的工作台（7 项）

| ID | 工作面 | 要开发什么 | 交付物 | 验收条件 | 状态 |
| --- | --- | --- | --- | --- | --- |
| M3-01 | 对话 UI | 文本流、工具时间线、步骤/子任务、运行状态、原生标识、原始日志入口、长历史与虚拟列表 | 完整对话工作台 | 用户可区分生成、工具执行、等待和未知状态；重复/乱序事件不产生重复内容；大日志不会阻塞交互 | 已实现，待集中验收（IMPLEMENTED）。长历史虚拟列表、会话及运行身份、生成与工具实时状态、步骤和子任务、留存时间线与按页脱敏原始日志已接入。[登录首屏与两轮下发](../operations/m301-command-view-2026-12-26.json)已完成受控界面复验。三端实装、真实并发与大日志性能待验。 |
| M3-02 | 连续工作 | 原生续聊与历史关联、显式分支、Harness 切换时的摘要/输入传递与新会话身份 | 会话管理与分支 UI/API | 原生续聊真实使用相同原生状态；不支持时明确拒绝；切换不伪装成无损迁移，来源和新身份可追溯 | IMPLEMENTED · 已实现，待集中验收。原生续聊与明确拒绝、独立分支、跨 Harness 摘要与文件交接、身份追溯和首轮确认已开发。[交接刷新与来源校验](../operations/m302-handoff-refresh-2026-12-27.json)通过受控桌面回归。 |
| M3-03 | 人工审批 | 工具动作授权、审批等待/允许/拒绝、参数摘要、授权人、TTL、审计、撤权与竞态处理 | 审批服务及工作台流程 | 改参、过期、跨 Run/Attempt 或撤权用户不能批准；拒绝真实阻止动作；重启恢复待审批且旧决定不被错误重放 | 已实现，待集中验收（IMPLEMENTED）。工作台与专用 Worker、Runner 接通 Hermes 文件审批，旧镜像不具备此能力。[双人审批与撤权](../operations/m303-approval-conflict-2026-12-26.json)已在独立环境验证。 |
| M3-04 | 用户输入 | 澄清问题/结构化回答、附件与输入快照、输入校验、发送去重、失败草稿恢复 | 输入与澄清 UI/API | 问题有归属和有效状态；迟到回答不作用于新 Attempt；附件处理错误不丢失文本；重复发送只接受一次 | 已实现，待集中验收（IMPLEMENTED）。工作台回答、接管、去重和草稿恢复已接通。[提问撤权与草稿恢复](../operations/m304-answer-access-2026-12-26.json)通过桌面回归。 |
| M3-05 | 文件体验 | 安全文本/图片/PDF/办公产物预览、文件列表与差异、下载/另存、外链与主动内容限制 | 产物面板与受限预览 | 不可信脚本/HTML/文件名无法执行本机代码或窃取会话；不支持格式提供受控下载；文件显示来源和完整性 | 已实现，待集中验收（IMPLEMENTED）。已接入受限预览、跨运行文件比较、来源校验与受控另存。[单次续传和撤权](../operations/m207-range-recovery-2026-12-27.json)通过本机分项。[多文件另存与预览失效](../operations/m305-save-status-2026-12-26.json)通过桌面回归。 |
| M3-06 | 任务中心 | 跨会话任务列表、过滤搜索、运行/等待/失败入口、通知、未读、断网状态、资源清理入口 | 任务中心与三端通知 | 用户离开会话仍能处理审批和查看结果；通知不泄露敏感内容；搜索遵循项目/组织权限；系统通知权限被拒仍可用 | 已实现，待集中验收（IMPLEMENTED）。跨会话检索与结果、待办、通知未读、重连及托管实例清理。[同项目恢复任务位置](../operations/m306-task-reconnect-2026-12-26.json)通过受控桌面回归。三端安装版和实际授权变化仍待验收。 |
| M3-07 | 失败与恢复 | 明确区分模型错误、授权、限流、执行失败、流中断与状态不明；提供恢复、诊断、显式新 Attempt 和取消处理 | 类型化错误与恢复交互、故障回归 | 断网不会显示任务已停；重复点击不重复执行；外部副作用不自动重放；没有可恢复能力时说明可选操作 | 已实现，待集中验收（IMPLEMENTED）。分类诊断、恢复读取、取消和显式再次执行，保留失败记录并限制重复受理。 |

## M4：多 Harness、配置与部署生命周期（7 项）

| ID | 工作面 | 要开发什么 | 交付物 | 验收条件 | 状态 |
| --- | --- | --- | --- | --- | --- |
| M4-01 | 目录/能力 | 发行包、Adapter/镜像版本与来源、能力证据、配置 Schema、正式/预览/不兼容状态 | 运行时目录 API/UI、能力注册表 | 每项支持声明对应版本和测试结果；未知能力不视为支持；所需审批/文件/停止能力缺失时流程启动被阻止 | 已实现，待集中验收（IMPLEMENTED）。目录、版本与证据、配置 Schema、部署和任务能力准入已接入。[交接目标能力检查](../operations/m401-target-capabilities-2026-12-27.json)通过受控窗口验证。[OpenClaw 网关重启和历史回退](../operations/m402-gateway-restart-2026-12-26.json)更新了固定摘要，完整 AC-15 待验。 |
| M4-02 | OpenClaw | 按 M0 结论实现 Gateway 原生接入、身份与权限、会话/事件、审批、恢复、取消和文件/用量映射 | OpenClaw Adapter 与真实测试 | 通过所声明能力的契约与负向用例；跨租户不能复用管理员身份；不能把连接重建当作原生断点恢复 | 已实现，待集中验收（IMPLEMENTED）。专用 Gateway、设备授权、续聊、事件、文件审批、回执恢复、取消、用量与 Worker 注册已接入。[OpenClaw 网关重启和历史回退](../operations/m402-gateway-restart-2026-12-26.json)与[OpenClaw 早期回复与分页](../operations/m402-paged-continuity-2026-12-27.json)已分层核对，真实组合及隔离待验。 |
| M4-03 | OpenCode | 按 M0 结论实现 Server 原生接口、认证、会话/权限、事件、文件、取消与模型配置 | OpenCode Adapter 与真实测试 | 固定版本和目标模型下通过契约套件；鉴权失败、模型变更与文件越界可见；不静默切换实际模型 | IMPLEMENTED · 已实现，待集中验收（原生服务、会话与指令、事件、文件审批、停止和失败诊断）。[OpenCode 重启与续聊](../operations/m403-reply-continuity-2026-12-26.json)与[OpenCode 早期回复与分页](../operations/m403-paged-continuity-2026-12-27.json)已分层核对，待安装版与目标模型验证。 |
| M4-04 | Octop | 实现完整服务连接；分别评估底层 Octop Harness 与外部 ACP 委派，明确模型/专家/用户映射、审批和重启能力 | Octop 服务 Adapter、分项能力与实验身份报告 | 原生对话/取消/历史/文件按声明可用；外层和内层费用归因分开；不通过项明确预览或阻塞，不用外链冒充集成 | IMPLEMENTED · 已实现，待集中验收（完整服务、文件审批、停止恢复、分层用量与实验身份报告）。[Octop 长会话与身份复核](../operations/m404-thread-history-2026-12-26.json)和[Octop 指令与模型回执](../operations/m404-dashboard-prompt-2026-12-27.json)已在受控接口核对。[Octop SDK 与委派对账](../operations/m404-acp-attribution-2026-12-27.json)分项通过，三种执行方式分别待验。 |
| M4-05 | 配置/扩展 | 版本化模型、skills、MCP、工具、审批与记忆配置；连通性测试、OAuth 授权范围、发布/弃用 | 配置中心、安装/验证流程、不可变快照 | 发布后旧 Run 配置不改变；未经授权工具不能挂载；MCP/插件依赖与 Secret 引用可追溯；变更先验证后生效 | 已实现，待集中验收（IMPLEMENTED）。配置发布与弃用、预检、模型连通性、工具审批、技能、记忆、MCP 验证安装及受管 VM 调用、个人 OAuth 授权与撤销已接通。[原任务的配置明细](../operations/m405-run-settings-2026-12-26.json)已受控验证，真实供应商、OpenBao、三端实装、VM 隔离与指定站点历史快照待验。 |
| M4-06 | 生命周期 | 连接外部服务与托管部署分开；状态核对、暂停接新任务、排空、升级、版本固定、兼容迁移与回退 | 部署管理 UI/API、升级/回退作业 | 升级不强杀活动会话；旧会话归属不丢；数据不兼容时必须执行匹配迁移/备份流程；外部服务不被越权管理 | 已实现，待集中验收（IMPLEMENTED）。外部连接权限、暂停排空、版本固定、升级与回退、专用及 VM 工作区迁移恢复已实现。[多成员升级和回退](../operations/m406-member-transfer-2026-12-27.json)已受控验证，真实多成员故障切换、恢复和权限待验。 |
| M4-07 | 多集成准入 | 对正式目标、Octop 与预览项执行统一契约及故障套件；形成发布兼容矩阵 | ≥3 个正式集成、能力报告、回归 CI | 至少三种正式 Harness 核心能力通过；每个可选能力分别验收；审批需要型任务不会被自动允许；失败适配不影响其他部署 | 已实现，待集中验收（IMPLEMENTED）。共用结果检查、原生证据矩阵与适配器回归 CI 已接入。[共享 Worker 故障隔离](../operations/m407-worker-isolation-2026-12-27.json)和[客户端恢复时的契约校验](../operations/m407-desktop-recovery-startup-2026-12-27.json)已受控验证。≥3 个正式准入、可选能力与真实故障隔离待验。 |

## M5：单任务并排对比（6 项）

| ID | 工作面 | 要开发什么 | 交付物 | 验收条件 | 状态 |
| --- | --- | --- | --- | --- | --- |
| M5-01 | 对比配置 | 从已发布配置创建候选；冻结同一输入/环境/记忆、预算、模型与权限，提示不兼容差异 | 对比 Schema、创建 UI 与快照 | 修改原配置不影响已建对比；原生 Harness 与委派组合分别显示；模型不兼容时明确阻止或拆分实验问题 | 已实现，待集中验收（IMPLEMENTED）。候选预检、快照、保存、回看与[对比预算与冻结快照](../operations/m501-comparison-budget-2026-12-27.json)、[对比附件与候选权限](../operations/m501-comparison-attachments-2026-12-27.json)已有受控回归，实装与真实环境待验。 |
| M5-02 | 执行隔离 | 复用 Run/Attempt 编排独立工作区的并行执行、单候选取消、总并发与预算限制 | 对比执行 API、独立任务与状态 | 至少三个正式 Harness 真执行同一任务；互不污染文件/记忆；一个失败或取消不丢弃其余结果 | 已实现，待集中验收（IMPLEMENTED）。独立工作区、文件能力匹配、持久调度、预算并发、单项取消与进度恢复已覆盖。[三个候选并行与结果保留](../operations/m502-comparison-isolation-2026-12-27.json)受控验证通过，三个正式 Harness 实跑待验。 |
| M5-03 | 对比工作台 | 并排文本、工具过程、状态、产物与错误；单独进入各原始运行 | 多栏对比界面 | 不只比较最终文案；任务身份和输入一致性可查；断线回来仍恢复同一对比，未完成候选清楚可见 | 已实现，待集中验收（IMPLEMENTED）。并排结果、原始运行、项目成员产物读取与撤权、[对比重连恢复](../operations/m503-comparison-reconnect-2026-12-26.json)已回归。[候选进度与费用总览](../operations/m503-comparison-costs-2026-12-27.json)定位已回归。实装及真实多 Harness 对比待验。 |
| M5-04 | 指标/选择 | 展示等待/启动/执行耗时、工具/人工干预、模型与环境费用精度；用户标注与选择 | 指标聚合、人工比较记录 | 缺失用量不当零；取消/失败仍计已消费资源；选择记录标明任务范围，不自动推出全局最优 Harness | 已实现，待集中验收（IMPLEMENTED）。分段耗时、工具和干预统计、费用精度、[候选进度与费用总览](../operations/m503-comparison-costs-2026-12-27.json)及任务范围内的标注与选择已回归，实际账单及多端联调待验。 |
| M5-05 | 复用/重跑 | 保存项目预设，复制对比或明确创建新执行，导出可追溯结果 | 预设与导出/重跑流程 | 重跑有新 ID 且关联原配置/来源；旧结果不被覆盖；导出遵循权限，凭据不进入导出 | 已实现，待集中验收（IMPLEMENTED）。版本化项目预设、复制、原快照重跑与权限受控摘要导出已接入客户端。[重跑回执恢复](../operations/m505-rerun-recovery-2026-12-27.json)已通过受控联调，真实执行与计费待验。 |
| M5-06 | 纵向验收 | 通用文件任务、代码任务与人工审批任务的真实对比回归；对接 M6 公共清单 | 三类对比证据、公共执行接口 | 用户从创建、执行、失败处理到选择/导出走通；原始事件、产物和费用与展示一致 | IN_PROGRESS。已完成公共执行清单、M6 复用、预检与下发能力复核及[三类用例](../../examples/evaluation/comparison/README.md)开发。[失败、取消与对比导出](../operations/m506-comparison-export-2026-12-26.json)受控联调已通过。[候选指标与账单核对](../operations/m506-export-measurements-2026-12-27.json)和[选择、版本复用与导出](../operations/m506-choice-reuse-2026-12-27.json)已通过受控联调。三端安装版、三个正式 Harness、真实文件与费用核对待验。 |

## M6：可复现的批量评测（8 项）

| ID | 工作面 | 要开发什么 | 交付物 | 验收条件 | 状态 |
| --- | --- | --- | --- | --- | --- |
| M6-01 | 任务集 | Dataset 版本、任务输入/hash、许可、成功条件、导入校验、样本预览、保密标记 | 任务集 API/UI、初始 20 个获准任务 | 重复导入行为明确；修改产生新版本；输入与评分契约完整；无权分发的公共基准不随发行包内置 | 已实现，待集中验收（IMPLEMENTED）。任务集导入、样本预览、项目发布与历史版本、保密标记、输入与评分摘要及 20 项 MIT 示例。[任务集摘要与权限核对](../operations/m601-dataset-integrity-2026-12-27.json)已通过受控联调。 |
| M6-02 | 清单/矩阵 | 不可变 Manifest、候选×任务×重复；资源/记忆/网络/审批/模型/版本/评分冻结与预检 | 实验 Schema、创建/预估/确认 UI | 20×3×3 精确生成 180 个计划 Trial；不兼容项可见且有身份；改配置创建新实验；所有实际版本可追溯 | 已实现，待集中验收（IMPLEMENTED）。实验清单冻结、逐项预检与预算、确认保存及历史回读，受控 180 项矩阵入库。[矩阵筛选与清单核对](../operations/m602-matrix-integrity-2026-12-27.json)受控联调通过。 |
| M6-03 | 调度/预算 | Trial/Attempt、队列、公平调度、组织/项目/实验/Provider 并发、预留/释放、暂停/取消/重试与断点核对 | 实验协调器、预算账本联动 | 重启恢复计划与用量；不因重试改变 180 分母；没有二次启动同一未确认执行；费用包含评分与环境和重试 | 已实现，待集中验收（IMPLEMENTED）。含公平调度与并发限制、暂停取消、未下发重试、断点核对、原生执行与独立评分金额预留、释放和追加账单更正。[实验控制回执恢复](../operations/m603-control-recovery-2026-12-27.json)已通过受控联调。待验证真实恢复、并发容量和供应商对账。 |
| M6-04 | 执行器接入 | 用同一小任务集对 Harbor、AgentCompass 做验证并选一套；打通原生 Adapter、轨迹和结果交换 | 一个主执行器集成、版本与转换说明 | 平台仍持有 Trial 身份与预算；原生提示词/工具被转换时明示；三种正式 Harness 真跑通，不同时维护两套主调度 | 已实现，待集中验收（IMPLEMENTED）。Harbor 授权接入两种原生派发路径，终态回执持久化与恢复已通过受控回归。[回执与桌面轨迹核对](../operations/m604-trace-reconciliation-2026-12-27.json)通过。待 Linux 实装、三种正式 Harness 及真实批测。 |
| M6-05 | 独立评分 | 代码测试、文件/办公结构、浏览器目标状态等 Verifier；评分 VM、隐藏输入、LLM Judge rubric 与人审 | 评分服务、任务类型插件、证据产物 | Agent 无法改评分脚本/隐藏测试/奖励文件；评分器错误独立分类；客观失败不被 Judge 覆盖；人工干预单列 | 已实现，待集中验收（IMPLEMENTED）。含文本、摘要、文档、Python、浏览器、独立模型评审和抽样人审，分别保存原始结果、冲突和人审意见。支持逐次导出评分证据及独立费用归属。[评分冲突与试验身份](../operations/m605-grade-identity-2026-12-27.json)已受控回归。待验证生产 VM、真实模型、隔离、恢复及安装版导出。 |
| M6-06 | 结果分析 | 首次与最终结果、任务/基础设施/评分错误、成功率分母、交付率、重复波动、耗时与费用对账 | 结果 API、报告页面、逐 Trial 钻取 | 180 项全部有状态；缺失/跳过/取消/未知显式列出；可从汇总追到 Attempt、原始轨迹、评分、产物和费用 | 已实现，待集中验收（IMPLEMENTED）。固定分母报告、交付核验、逐项追溯与费用对账已接入。[从分歧组追到原始运行](../operations/m606-source-drilldown-2026-12-27.json)已受控验证。[批测分母与跨页追溯](../operations/m606-experiment-reconciliation-2026-12-26.json)已受控回归，正式基线待验。 |
| M6-07 | 重跑/交换 | Manifest/报告导出，固定版本重跑，轨迹交换、对比历史实验、权限与脱敏 | 导出格式、重跑入口、互操作说明 | 输入/配置/环境可重新获取并校验；模型随机性不承诺逐字一致；重跑关联来源不覆盖首次；导出不含 Secret | 已实现，待集中验收（IMPLEMENTED）。已接入固定版本预检与关联重跑、历史条件对照、按权限脱敏交换和离线读取。[重跑预留与候选核对](../operations/m607-rerun-budget-2026-12-27.json)已受控回归。[固定版本重跑与历史差异](../operations/m607-fixed-rerun-2026-12-26.json)已完成受控复验。 |
| M6-08 | 规模验收 | 运行无故障注入的 180 个计划 Trial 基线；另建在 Manifest 标记用途、注入位置和样本的可靠性实验覆盖执行失败、重试、评分错误和取消；复核统计/预算 | 可重跑清单、完整报告与抽样证据 | 180 个基线 Trial 与额外 Attempt 精确对账；故障验收结果不混入自然效果榜单；预留/实耗/释放和各类失败可解释；重跑不污染原实验 | IN_PROGRESS。开发准备已完成。[首次与重试环境用量](../operations/m608-retry-duration-2026-12-27.json)已核对。[取消样本启动事件与轨迹](../operations/m608-running-cancellation-2026-12-27.json)已做受控回归，真实基线、重跑、故障样本与费用验收待集中执行。 |

## M7：私有部署、SaaS 与生产运营（8 项）

| ID | 工作面 | 要开发什么 | 交付物 | 验收条件 | 状态 |
| --- | --- | --- | --- | --- | --- |
| M7-01 | 私有安装 | 受支持拓扑的 Compose/安装包、完整依赖、OIDC/存储/Secret、镜像来源、配置校验；离线安装路径 | 私有部署包与安装/卸载/诊断文档 | 在干净环境按文档安装，使用客户自己的依赖完成对话和实验；不隐含官方 SaaS 控制面或未声明外网服务 | 已实现，待集中验收（IMPLEMENTED）。[离线安装、诊断与卸载](../../deploy/private/README.md)、[执行节点](../../deploy/private/execution.md)和同源双包已交付。[私有执行节点登记](../operations/m701-private-enrollment-2026-12-27.json)通过本机回归。AC-23、AC-26 待干净环境受限网络安装与真实对话、实验。 |
| M7-02 | SaaS | 独立控制/执行拓扑、组织生命周期、服务配置、限流与滥用防护、执行网络边界、容量与缩放 | SaaS 配置与隔离回归 | 不互信组织的文件、记忆、Secret、管理身份和执行资源无法越界；耗尽一个租户配额不拖垮其他租户；部署满足已冻结目标 | 已实现，待集中验收（IMPLEMENTED）。组织状态、限流、站点绑定、独立 Worker、[分离部署和容量预留](../../deploy/saas/fleet.md)已实现。[评分登记与令牌受众](../operations/m702-tenant-enrollment-2026-12-27.json)已完成双组织配置回归。跨租户、执行网络与真实故障域容量待验。 |
| M7-03 | 备份/恢复 | 数据库、对象、配置、原生持久状态和密钥依赖的备份；异地保存、保留和定时完整恢复 | 备份作业、恢复手册与演练报告 | 从独立备份重建服务，恢复业务与文件可用；实际 RPO/RTO 达到 M0 目标；仅有备份成功日志不算通过 | 已实现，待集中验收（IMPLEMENTED）。[在线与维护窗口备份](../../deploy/private/recovery.md)、异地发布、授权切换、执行恢复和业务演练已实现。[任务附件和产物恢复](../operations/m703-task-recovery-2026-12-27.json)已在本机新卷通过 HTTPS 核对。AC-24 独立站点与 RPO/RTO 待验。 |
| M7-04 | 升级兼容 | 平台/Runner/客户端版本窗口，迁移、排空、灰度、回退前检、失败升级处理 | 版本管理、升级与回退流程 | 新客户端连接受支持旧服务；拒绝不兼容操作有说明；旧二进制不能直接读取不兼容新状态；回退使用匹配备份或验证迁移 | 已实现，待集中验收（IMPLEMENTED）。[版本窗口、排空、迁移、私有灰度及 Runner 切换](../../deploy/workbench/upgrade.md)与 [SaaS 按组织分批升级、失败交接](../../deploy/saas/rollout.md)。[旧平台指令下发与版本拒绝](../operations/m704-desktop-compatibility-2026-12-27.json)已完成受控复验。 |
| M7-05 | 运营配额 | 组织/项目并发、预算、存储、用量汇总、预留对账、异常告警、管理员调整与审计 | 运营 API/UI、账本和预算报告 | 重复任务和故障不会重复扣记；模型/环境/评分费用分开且精度明确；外部 BYOK 不承诺无法兑现的精确硬封顶 | 已实现，待集中验收（IMPLEMENTED）。[用量、限额、权限与调整审计](../../deploy/workbench/README.md#usage-and-administrative-limits)及[账单与预留对账](../../deploy/workbench/README.md#project-spending-and-reconciliation)。[待结笔数与账单核对](../operations/m705-pending-ledger-2026-12-26.json)及[并发账单更正与断连重试](../operations/m705-overlapping-corrections-2026-12-27.json)已完成受控复验。 |
| M7-06 | 执行运维 | 真实进程/VM/对象与平台记录定期对账，孤儿回收、故障重试边界、容量排队与告警 | 对账/回收作业、运维面板与告警规则 | 故障 VM 和失联 Worker 的真实执行/在途消耗先核对，仅释放确认未消费预留；活跃执行不被误回收；旧进程没停不能仅靠租约过期再启一个 | 已实现，待集中验收（IMPLEMENTED）。[执行运维、文件巡检、回收与告警](../../deploy/operations/README.md)。[直连 Worker 失联与恢复](../operations/m706-direct-worker-2026-12-26.json)及[失联 Runner 离线停止证明与迟到回执](../operations/m706-offline-stop-2026-12-27.json)已完成受控复验。 |
| M7-07 | 数据/诊断 | 输入、历史、原始轨迹、产物与审计的保留/删除/导出；用户预览脱敏诊断包、默认遥测策略 | 数据管理 UI/API、保留作业、诊断工具 | 撤权后下载/订阅失效；删除覆盖相关对象和备份处理说明；诊断包不自动外传且不含明文 Secret/私有业务样本 | IMPLEMENTED。[诊断与遥测](../../apps/desktop/README.md#脱敏诊断包与遥测)、[保留设置](../../deploy/workbench/README.md#retention-administration)、[个人归档与删除影响预览](../../apps/desktop/README.md#任务归档与删除影响)、[任务与会话导出](../../apps/desktop/README.md#导出任务与会话数据)、[到期执行轨迹清理](../../apps/desktop/README.md#清理到期执行轨迹)、[输入和产物清理](../../apps/desktop/README.md#清理到期输入和产物)、[运行历史和审批审计清理](../../apps/desktop/README.md#清理运行历史和审批审计)、[比较和实验报告清理](../../apps/desktop/README.md#清理到期报告)、[备份恢复后清理](../../deploy/private/recovery.md#恢复前核对已清理数据)已实现，待集中验收。[诊断保存与清理撤权](../operations/m707-diagnostic-retention-2026-12-26.json)及[任务导出取消与撤权](../operations/m707-export-access-2026-12-27.json)已完成受控复验。 |
| M7-08 | 双模式演练 | 在私有和 SaaS 配置分别执行安装、核心工作流、断网/重启、恢复、升级与故障对账 | 两套部署的验收报告、故障手册 | 同一契约在两种部署通过；容量/单点/外部依赖和成本精度如实记录；若启用收费，支付、幂等 webhook、退款/欠费和账本须另行完成，未通过不开放付费 | TODO。已编制[双部署演练与故障手册](../../deploy/operations/dual-site-drill.md)，私有和 SaaS 均有文件恢复检查入口。两套实站演练与最终报告待集中验收。 |

## M8：三端与开源正式发布（7 项）

| ID | 工作面 | 要开发什么 | 交付物 | 验收条件 | 状态 |
| --- | --- | --- | --- | --- | --- |
| M8-01 | 桌面发行 | 目标 OS/架构安装包、macOS 签名与公证、Windows 签名、Linux 包管理、更新签名/完整性与发布渠道 | 三端正式包、更新元数据与校验值 | 在真实系统安装与登录；发布来源可信；更新失败可恢复；不把缺签名内部构建宣称为正式发行 | 已实现，待集中验收（IMPLEMENTED）。[Ubuntu deb 与签名 APT 快照](../operations/DESKTOP-UBUNTU.md)、[macOS 原生发行流程](../operations/DESKTOP-MACOS.md)、[Windows MSIX 发行流程](../operations/DESKTOP-WINDOWS.md)已实现。[签名更新与失败恢复](../operations/DESKTOP-UPDATES.md)已接入，[更新中断与撤回恢复](../operations/m801-update-recovery-2026-12-27.json)完成受控复验，正式签名及四种原生组合待集中验收。 |
| M8-02 | 三端流程 | 完整对话/审批/文件/对比/实验/通知/断网/重开/升级/回退、可访问性与平台差异回归 | 原生 E2E 与人工验收记录 | 每个声称支持的 OS/架构组合有证据；Linux 服务验收不能替代 macOS/Windows；已知平台限制公开 | TODO。已准备[安装版端到端入口与人工判据](../operations/DESKTOP-E2E.md)。[重开提交次数核对](../operations/m802-run-counts-2026-12-27.json)已修正。四种真实桌面组合均待集中执行。 |
| M8-03 | 性能/故障 | 按 M0 负载执行容量、流量、对象量、长会话、长任务、限流、API/DB/Worker/执行 VM 故障与恢复 | 容量/SLO、故障报告及运行参数 | 达到冻结目标；无重复写工作区、静默丢任务或无限积压；观测、告警、预算和回收均工作；结论带实际负载 | TODO。已准备[负载采样、报告与故障步骤](../../scripts/qualification/capacity/README.md)。真实容量、调度公平性、长任务和故障恢复待集中执行。 |
| M8-04 | 权限/供应链 | 跨组织/项目测试、原生连接权限、恶意产物、出网与 VM 边界、依赖/镜像来源及分发资料核查 | 隔离与发布检查报告、SBOM/NOTICE | 必选安全用例通过，重大已知问题关闭；真实凭据、内部地址、用户对话/代码不进入公开仓库或发布证据 | IN_PROGRESS。已接入[桌面](../compliance/DEPENDENCIES.md#m8-04-桌面发行材料)与[离线分层清单](../compliance/DEPENDENCIES.md#同版材料补录与镜像分层)、[原生文件](../../deploy/private/README.md#离线交付材料)、[公开源码检查](../../scripts/release/README.md)及[跨组织回归](../../deploy/operations/isolation-drill.md)。[三端四份内部归档](../operations/m804-native-archives-2026-12-26.json)已核对。[原生声明随包核验](../operations/m804-native-materials-2026-12-27.json)已接入。正式包、原生依赖、许可、出网与隔离仍待验。 |
| M8-05 | 可重建开源交付 | 干净公开源码构建/测试/部署；维护 README、配置示例、架构、贡献、许可、升级、故障与安全报告渠道 | 源码发行包、完整文档与第三方声明 | 新环境无内部私有文件也能完成声明的构建部署；示例任务可运行；许可证覆盖全部分发物；仓库来源与包可追溯 | 已实现，待集中验收（IMPLEMENTED）。[源码包与还原](../../scripts/release/README.md)、[第三方声明](../../THIRD_PARTY_NOTICES.md)、[贡献与故障](../../CONTRIBUTING.md)、[私密报告](../../SECURITY.md)。[macOS 源码还原与构建](../operations/m805-mac-restore-2026-12-27.json)通过。独立环境部署、真实任务和完整分发审查待集中执行。 |
| M8-06 | 版本支持 | 固定 Harness/Adapter/镜像/模型兼容矩阵、稳定/预览标识、已知限制、升级回归与维护规则 | 支持矩阵、release notes、兼容 CI | ≥3 正式集成的支持范围有测试链接；Octop 分项状态明确；上游新版本不未经验证自动变成正式支持 | 已实现，待集中验收（IMPLEMENTED）。[版本说明及支持矩阵](../../RELEASE_NOTES.md)、[维护流程](../../scripts/release/README.md#版本支持)、[兼容 CI](../../.github/workflows/runtime-matrix.yml)。[版本登记、任务可用性与冲突报告](../operations/m806-catalog-scope-2026-12-27.json)完成受控复验。正式组合、真实升级及三种 Octop 身份仍待集中验收。 |
| M8-07 | 发布演练 | 演练安装包/镜像发布、灰度、撤回、服务回退、备份恢复、事故处置和发布责任交接 | 发布清单、演练证据、最终验收记录 | M6/M7 及本阶段必选条件全部通过；无未解释的阻塞；版本可追溯且可恢复。仓库维护与开源发布已获授权，实际发布仍须通过上述门槛 | TODO。已准备[回读工具与演练清单](../operations/RELEASE-DRILL.md)，待集中执行。 |

## 执行记录

任务状态按已取得的证据推进；规划、实现、组件验证和真实准入分别记录。当前 M0-01、M0-03、M0-04、M0-06 已验收；M0-03 的范围限于固定受控组合的技术验证。原始报告留在受控环境，公开摘要统一见 [M0 执行证据索引](M0-RESULTS.md)。以下记录按执行批次保留，早期失败不因后续通过而改写。

| 日期 | 对象 | 状态 | 本次结果 | 后续动作 |
| --- | --- | --- | --- | --- |
| 2026-10-29 | 开发规划 | 文档完成 | 命名、架构基线、9 阶段、67 项任务和验收规则已形成；应用尚未实现 | 历史规划起点；当前执行状态见以下 M0 记录 |
| 2026-10-29 | M0-01 | ✅ 已开发完成 / ACCEPTED | [PRD](../product/PRD.md) 覆盖两种部署操作者、权限矩阵、导航及六条输入/结果/失败流程，8 项文档验收检查通过 | 应用功能仍由 M1–M8 实现和真实验收 |
| 2026-10-29 | M0-06 | ✅ 已开发完成 / ACCEPTED | 当前自有 MIT 范围、架构依赖/运行时许可与分发边界、20 包精确锁和 434 个官方 hash 来源已清点；干净服务器安装验证通过 | 新增依赖、镜像/二进制分发继续履约，不跳过 M1/M2/M8 核对 |
| 2026-10-29 | M0-02 | IMPLEMENTED | 60 定义、18 路径、自包含 OpenAPI、107 样例与 15 生命周期案例在指定服务器验证通过；空环境完整 hash 锁安装与复跑通过 | 结合真实原生 Harness/生产隔离准入后冻结，整项尚未验收 |
| 2026-10-29 | M0-03 早期两工具批次 | IN_PROGRESS（历史） | 两 Provider 协议通过；Hermes 镜像及 74 包离线锁定输入构建通过，归档已保存。两个独立配置真实完成原生工具/回执/文件/鉴权/SSE 子项；重启历史恢复及一次原生续聊通过。14 项原生驱动组件、14 项 wheelhouse 边界测试通过；完整结果见 [证据索引](M0-RESULTS.md) | 该批次两配置 canonical Run 均未报告有效模型，严格准入失败；当时取消和人工审批拒绝尚未验证。失败保留，后续固定四工具批次另行登记 |
| 2026-10-29 | M0-05 | IN_PROGRESS | 第三次封闭 KVM 基线通过：2 VM 各 2 次冷启动、44 项 Guest 检查、4 份完整 console，错误和清理错误均为 0；基础镜像及 3 个既有 domain 不变，临时资源已回收 | 保留前两次 console 失败历史；继续验证选择性出网、lease/fencing、资源耗尽与故障恢复 |
| 2026-10-29 | M0-05 失败留证 | VERIFIED（仅组件） | 本机及指定服务器各 4 项测试通过，服务器耗时 1.025 秒；覆盖部分报告超时、第二轮恢复检查失败、drain 补收快照及成功状态；合成 Guest 只使用 UNIX socket | 结果见 [M0 证据索引](M0-RESULTS.md)；组件测试不替代真实 VM 证据，M0-05 仍为 IN_PROGRESS |
| 2026-10-29 | M0-07 | IN_PROGRESS | 验收基线与外部资源表已形成 | 原生三端 CI/签名、容量与备份资源继续实测 |
| 2026-10-29 | M0-03 | ✅ ACCEPTED · 已开发完成 | 固定四工具 Hermes 组合的两个实际模型/endpoint 身份、真实工具/文件、原生审批拒绝、运行中取消及当前镜像重启后原生续聊均有证据；观察器14项、生命周期11项、操作者13项组件验证通过 | 支持范围为本次明确版本化的受控组合；locked-stream 断线会中断，重启后旧 Run 查询404，历史/续聊恢复另有证据；不声称通用工具、崩溃续跑或生产VM隔离完成。详见 [M0证据索引](M0-RESULTS.md) |
| 2026-10-29 | M0-04 | IN_PROGRESS | 固定 OpenCode1.19.5 修复镜像已构建并启动；官方输入、版本、动态库及非root读取检查通过；真实原生read/write/read与精确目标审批有记录，12项组件测试在本机及服务器通过；DSH、Octop各层、HarnessRouter保留独立结论 | 原自动探针因终态字段判据超时仍保留失败；实际子项独立补证，尚未取得三个正式目标的完整最小运行证据。详见 [M0证据索引](M0-RESULTS.md) |
| 2026-10-29 | M0-04 OpenCode增量 | VERIFIED（所列原生子项）；M0-04仍IN_PROGRESS | 沿用1.19.5/`810c0eba1a7348036f8bdf61e6632d0c36c6876c`修复镜像，两个模型smoke、Qwen实际重启后原生续聊、精确拒绝及观察到SSE文本后的取消共5用例自动通过；19项组件本机/服务器通过；容器PID0后回收、日志保留、端口释放。证据E23–25 | 独立HTTP发送目标/served-model未知；SSE durable重放、执行中崩溃续跑、非合作工具停止及生产隔离仍待验证；不改早期失败 |
| 2026-10-29 | M0-04 Octop Harness | VERIFIED（固定SDK组合子项）；M0-04仍IN_PROGRESS | 1.0.5/`76cd38d7b8ffc66c28ba24ad60bbab206a95d3ac`，93包官方hash闭包禁网构建；归档及SHA保存。4个Qwen用例共9次HTTP：首精确审批失败保留，独立allow/deny/cancel通过；SQLite关闭重构后历史一致；早期6准备器/9探针及3真实SDK组件通过，最终38项回归见E28。证据E26–28 | 只证明可信合成SDK组合；重构history不等于进程重启续聊；第二模型、完整服务、ACP委派和生产VM隔离不继承 |
| 2026-10-29 | M0-04 Octop服务/OpenClaw | IN_PROGRESS（准备） | Octop1.0.3b1固定服务锁201发行物，5个sdist在固定无网非root builder构建成功，完整镜像/启动未完成；OpenClaw仍准备，未登记镜像/原生通过结果。Octop范围见E29 | 分别补最终归档/来源、服务实际启动与原生能力证据；ACP独立验证；OpenClaw完成后新增证据，不以准备状态关闭M0-04 |
| 2026-10-29 | M0-05 NIC资格 | FAILED（真实运行）；M0-05仍IN_PROGRESS | 两轮各2真实KVM、专用无forward/DNS/DHCP网络及独立nwfilter；Host TLS canary阳性对照成功，Guest合法TLS超时，负向未执行。第二轮ARP正常、清理零错误、原对象/base不变、端口释放；固定canary无模型调用。证据E30 | 管理员读取有效规则/精确路径证据，确保专用bridge:10018合法入站后完整重跑；UFW配置DROP不等于已证明唯一根因；不放开全局策略 |
| 2026-10-29 | M0-05网络护栏/评审 | VERIFIED（仅组件/文档） | 6项组件本机/服务器通过，含缺阳性对照不能通过、子网重叠与身份不符拒绝；生产网络、代理/证书/权限、资源与lease/fencing设计及清理手册完成。证据E31 | 组件不替代真实NIC通过；专用生产UID、宿主硬配额、watchdog/fencing和灾备仍须实装验收 |
| 2026-10-29 | M0-04 OpenClaw | VERIFIED（固定原生组合）；M0-04仍IN_PROGRESS | 官方固定镜像及42blob核验，30镜像组件与原生配置/认证通过；两模型工具闭环、实际HTTP目标/model匹配；生成取消0.153秒确认，3任务9次HTTP；失败与PID0回收记录保留。E32–34 | 审批/重启/断线能力未验，不继承任意工具或生产隔离；三个正式开发目标与预览范围见[矩阵](../../research/m0-runtime-evidence-matrix.md) |
| 2026-10-29 | M0-05 NIC复测 | VERIFIED（真实固定canary子项）；M0-05仍IN_PROGRESS | 授权只读诊断确认UFW实际拒绝，精确临时两规则下2VM共82项通过；21组件通过；规则/VM/网络/过滤器/写入层全回收、原有效策略和base不变。E30–31 | 生产Egress代理、专用身份、配额、租约/fencing与资源耗尽仍需实现，不关闭阶段 |
| 2026-10-29 | M0-04 清理边界 | VERIFIED（组件） | 日志不完整保留停止容器；Octop补历史一致性门槛、未知启动核对及全异常留证，原始失败不改写。E35及Octop研究记录 | 组件不替代真实native/VM证据 |
| 2026-10-30 | M0-07 契约CI | VERIFIED（契约CI子项） | 三平台hash锁依赖、Schema/OpenAPI/107样例/15生命周期实际通过；首次Windows CRLF失败保留，固定LF后完整重跑通过。E37 | 只覆盖契约；桌面构建、签名和GUI设备验证独立验收 |
| 2026-10-29 | M0-04 Octop完整服务 | VERIFIED（原生API固定用例）；M0-04仍IN_PROGRESS | 201包禁网镜像、原生SQLite/setup/认证通过；独立原生WS任务1HTTP200、40事件、REST历史2条及随机echo核对，turn inactive、PID0回收。E36 | 服务级HITL/取消/重启、ACP委派及生产隔离仍独立验收 |
| 2026-10-30 | M0-04 最终准入 | ✅ ACCEPTED · 已开发完成 | OpenCode真实SDK发送补证、DSH实际SDK工具与32事件历史恢复、Octop原生/SDK/ACP分身份试验完成；ACP原版丢文本与修正版128截断保留失败，独立修正版512输出组合通过。规范/需求交叉复核、能力矩阵与来源/归档分别登记。E38–E44 | 正式开发顺序Hermes→OpenCode→OpenClaw；DSH及Octop组合按明确preview/修改版限制，正式Adapter与生产执行能力由后续阶段实现；不关闭M0-02/05/07 |
| 2026-10-30 | M0-07 无模型组件CI | VERIFIED（组件）；M0-07仍IN_PROGRESS | [实际GitHub运行](https://github.com/StateKnot/Harniqo/actions/runs/41020704213)通过183项Python及两组Node检查；ESRCH观察竞态先红后绿，原失败run保留。E45及[合成报告](../operations/qualification-ci-2026-10-30.json) | 无模型/Docker/VM；不替代桌面构建、签名、生产隔离或仍缺少的外部资源 |
| 2026-10-30 | M0-05 本地Resource Broker | VERIFIED（固定实例组子项）；M0-05仍IN_PROGRESS | 可复用正式Module、34核心/16操作者及服务器233纯组件通过；真实2KVM/22Guest检查、两个SIGKILL、独立期限停止与重建停止、拒绝复活及精确回收通过。E46–48 | 固定≤64实例组，非全局分配器；生产Egress、专用UID/授权、宿主硬配额与耗尽、控制面全局fencing/更广故障仍需完成；旧失败及未知写入层保留 |
| 2026-10-30 | M0-05/07 本轮CI留证 | VERIFIED（组件CI子项） | [GitHub实际运行](https://github.com/StateKnot/Harniqo/actions/runs/41043954665)233项Python及两组Node通过，下载报告hash已核对，源a0eae677a290。E49 | 组件CI与E48真实VM分别计量，M0仍4/8，M0-05保持IN_PROGRESS |
| 2026-10-31 | M0-05 固定宿主限额 | VERIFIED（v2 CPU/内存/swap与CPU压力子项）；M0-05仍IN_PROGRESS | 整域1核、记账RAM2GiB+额外swap2GiB，真实全线程/cgroup读取、A节流+B3新挑战、22Guest及双SIGKILL期限链通过；262组件，0模型。E50 | 显式新profile，v1不原位迁移；三FAILED保留、当前组完整回收，旧诊断共80GiB保留；OOM/磁盘spool/UID/Egress等仍需完成 |
| 2026-10-31 | M0-05/07 限额组件CI | VERIFIED（组件CI子项） | [GitHub实际运行](https://github.com/StateKnot/Harniqo/actions/runs/41165398801)262项Python和两组Node全部成功，下载合成报告核验，source9292cc6f785f。E51 | 55核心+17操作者+7压力集成+183原套件；M0仍4/8，M0-05保持IN_PROGRESS |
| 2026-10-31 | M0-05 内部HTTPS上游传输 | VERIFIED（内部transport子项）；M0-05仍IN_PROGRESS | 固定路由/DNS全量策略+IP固定、Host/SNI/TLS、凭据注入、背压/限额/期限/取消及receipt完成；指定服务器Node24.22.1严格tsc、14回归、30原生门槛通过，错误/清理错误0；0模型/VM/规则更改。E52–53 | 仅可信宿主内部Module；Guest入口、当前执行授权/撤销/预算、kernel出口与专用UID继续实现验收；原始失败与修正前通过分别保留，M0仍4/8 |
| 2026-10-31 | M0-05/07 传输组件CI | VERIFIED（组件CI子项） | 源码`ba836f2039ca`的[实际传输CI](https://github.com/StateKnot/Harniqo/actions/runs/41170364383)严格tsc/14模块/11失败留证全部成功；既有262组件、三平台契约同源通过，下载artifact及源码/lock hash核验。E54 | 各自范围分别记录；0模型/VM，非完整Egress/桌面准入，M0仍4/8 |

| 2026-10-31 | M0-05 Guest耗尽/外部停止恢复 | VERIFIED（固定v2与显式Guest监督子项）；M0-05仍IN_PROGRESS | 已实现并验证：A真实触页736MiB/Guest OOM精确归因、同boot健康与B三阶段/事后响应；外部精确终止后正式停止证据/重建/旧授权双拒绝，B watch故障期限链通过。2KVM/22Guest/21门槛、服务器126组件，错误/清理0。E55 | 3组FAILED各自保留；生产Broker/profile未改，0模型；Host QEMU OOM、磁盘/spool/专用UID及完整Guest出口/控制面授权预算仍待完成，M0仍4/8 |

| 2026-10-31 | M0-05/07 内存故障组件CI | VERIFIED（组件CI子项） | 源码`fbb975b5f788`的[实际CI](https://github.com/StateKnot/Harniqo/actions/runs/41177744267)309项Python和两组Node通过、零失败/错误/跳过；同源三平台契约通过，下载artifact/source校验后独立记录。E56 | 组件/契约与E55真实21门槛分别计量，0模型/VM，不扩大HostOOM/生产或桌面支持，M0仍4/8 |


| 2026-10-31 | M0-05 有界console/超限停止 | VERIFIED（固定v2可信写者子项）；M0-05仍IN_PROGRESS | 正式Module实际预留、逐次fsync、失败锁存与独立归档摘要/身份核对；真实2KVM/22Guest/22门槛，A超限后正式Broker停止与持久防复活、B五个新挑战及watch期限链通过。服务器180组件0失败/错误/跳过；E57 | 原始失败选择组保留，0模型/新端口；不含通用FSquota、SQLite事件spool、宿主OOM/专用UID/完整出口和授权预算，M0仍4/8 |

| 2026-10-31 | M0-05/07 console组件CI | VERIFIED（组件/契约CI子项） | 源码`2d41af6b78f0`的[实际资格CI](https://github.com/StateKnot/Harniqo/actions/runs/41181576301)353项Python及两组Node成功、零失败/错误/跳过；[同源三平台契约](https://github.com/StateKnot/Harniqo/actions/runs/41181576255)通过，下载artifact及源摘要已核。E58 | E57真实VM与组件/契约分别计量；最终增补console Module的push/PR路径覆盖，执行步骤和受测源码不变；不扩大宿主配额/SQLite spool/桌面支持，M0仍4/8 |

后续每次追加：任务 ID、状态、源码提交、配置/版本、验收用例、报告位置、已知限制、阻塞解除条件。执行细节及敏感报告放受控存储，仓库只保留脱敏索引。


| 日期 | 任务/子项 | 状态 | 实际结果 | 限制与后续 |
| --- | --- | --- | --- | --- |
| 2026-11-01 | M0-05 本地SQLite spool | 已开发完成并验证（VERIFIED，限定子项）；M0-05仍IN_PROGRESS | 正式Module精确幂等/缺口/连续ACK回收与有限页/WAL；服务器严格tsc、34SQLite/210Python零失败/错误/跳过；原生9门槛、4SIGKILL/热WAL恢复/提交前回滚/独立进程锁/SQLITE_FULL保留与fixture ACK回收复用通过。E59 | 独立0700数据根保持原准入；首轮0775拒绝与夹具失败保留；CP认证/提交及真实上传不继承，非通用FSquota或断电证明 |
| 2026-11-01 | M0-05 spool容量故障停止 | 已开发完成并验证（VERIFIED，固定v2子项）；M0-05仍IN_PROGRESS | 2KVM/22Guest/27宿主门槛全部通过；A15条107487B保留、实际SQLITE_FULL触发精确停止/持久防复活，B5次新挑战与落盘及watch期限重建链通过；签名/DB/归档另核，错误/清理0。E60 | 当前组精确回收、数据留存，旧80GiB和失败16GiB层保留；0模型/新端口/管理员改动；宿主OOM/通用quota/专用UID/完整出口与权威授权预算仍待完成，M0仍4/8 |
| 2026-11-01 | M0-05/07 事件spool实际CI | 已开发完成并验证（VERIFIED，组件/契约CI子项） | 最终源码`795a05c38b19`的[实际spool CI](https://github.com/StateKnot/Harniqo/actions/runs/41275350891)严格tsc/34SQLite/17摘要回归通过，实际artifact/JUnit/编译选项/source核对；资格383Python/两组Node受测源码不变，三平台契约同spool提交通过。E61 | 两次CI失败及服务器完整8步链分别保留，CI无模型/VM；与E59进程/E60真实VM分开计量，不替代剩余生产准入，M0仍4/8 |
| 2026-11-01 | M0-05 Host QEMU OOM | 已开发完成并验证（VERIFIED，限定故障profile子项）；M0-05仍IN_PROGRESS | A768MiB/0 swap、B原v2真实读回；2KVM/24宿主门槛/22Guest、278组件全部通过。新kernel memcg/victim、6份A阶段样本、B5挑战、pidfd/UUID absence、自然停止持久重建/旧授权拒绝及B watch期限链通过，错误/清理0。E62 | v1/v2摘要与默认不变；原始事件缺失不编造counter，本组精确回收、旧96GiB保留；无模型/新端口/管理员修改，非默认v2或全宿主OOM、通用quota/专用UID/完整Egress与CP授权提交验收，M0仍4/8 |
| 2026-11-01 | M0-05/07 Host OOM实际CI | 已开发完成并验证（VERIFIED，组件/契约CI子项） | 源码`a5d8554e02e3`的[实际资格CI](https://github.com/StateKnot/Harniqo/actions/runs/41284686380)460项Python及两组Node全部通过，下载artifact已核；三平台契约实际源37e1bd740823、受测输入至本次不变。E63 | 原451项2错误与第二轮452项1错误均保留；仅修正磁盘夹具及父进程测试清理竞态，生产运行代码不变；组件/契约与E62真实VM分别计量，M0仍4/8 |
| 2026-11-01 | M0-05 Supervisor/Broker本地IPC | 已开发完成并验证（VERIFIED，限定Linux传输子项）；M0-05仍IN_PROGRESS | 双向连接/逐消息PIDUIDGID、资源/组织/工作区/操作ACL、有限packet/剩余预算、精确socket恢复和未知结果不重发已实现；实际14门槛/33进程、116组件通过，原件与独立回放核验。E64 | inode复用原失败与两项后续红色回归保留；同开发UID实际内核+持久后端夹具，正式Broker/合成libvirt另测；不是专用生产身份或真实VM经IPC/完整授权出口验收，M0仍4/8 |
| 2026-11-01 | M0-05/07 本地IPC实际CI | 已开发完成并验证（VERIFIED，进程/组件/契约CI子项） | 源码`287d61bfc073`的[完整资格CI](https://github.com/StateKnot/Harniqo/actions/runs/41288334278)510项Python/两组Node、[真实IPC进程CI](https://github.com/StateKnot/Harniqo/actions/runs/41288334191)14门槛/33进程、同源三平台契约均成功，5份实际artifact/source/lock/hash已核验。E65 | CI仍为真实kernel+持久后端夹具，非专用生产UID、真实VM经IPC或桌面构建；E64服务器及原始失败独立留存，M0仍4/8、M0-05仍IN_PROGRESS |
| 2026-11-01 | M0-05 Broker独立服务与离线部署包 | 已开发完成并验证（VERIFIED，限定子项）；M0-05仍IN_PROGRESS | 严格配置/SHA/身份、显式初始化、独立serve/watch及正常启动拒绝空状态；189组件全通过；9产物、101规则正反例及2真实unit语法核验。E66 | signal死锁真实RED后修正；旧失败保留。合成部署计划激活BLOCKED，实际专用UID/有效ACL/安装待验，未扩大管理权限 |
| 2026-11-01 | M0-05 真实VM经服务IPC | 已开发完成并验证（VERIFIED，开发UID固定组子项）；M0-05仍IN_PROGRESS | 正式CLI/独立watch/四IPC操作，26必需门槛+1归档/22首轮Guest，2UUID/3启动；真实live revoke、服务SIGKILL/重启、SIGTERM与期限故障链通过，独立原件核验，错误/清理0。E67 | 新签epoch重启同A；第二A仅console不计Guest健康；限额诊断/显式恢复本地单列。3既有domain/base保护，本组层回收，旧96GiB不清理；生产身份/ACL/Egress/CP权限预算仍待验，M0仍4/8 |
| 2026-11-01 | M0-05/07 服务入口实际CI | 已开发完成并验证（VERIFIED，组件/进程/契约CI子项） | 源码`dfc0dea86ae6`的[完整资格CI](https://github.com/StateKnot/Harniqo/actions/runs/41294642335)572Python/两组Node、[实际IPC进程](https://github.com/StateKnot/Harniqo/actions/runs/41294642215)14门槛/33进程、同源三平台契约全部通过；5份artifact/source/锁/hash已核。E68 | 各自范围与E67指定服务器真实VM分开；受测代码/测试/工作流保持不变，4处文档链接已修；专用UID/有效ACL/生产安装与桌面构建仍待验，M0仍4/8 |
| 2026-11-02 | M0-05 专用身份部署与恢复 | 已开发完成并验证（VERIFIED，限定子项）；M0-05仍IN_PROGRESS | 固定计划/NSS碰撞/锁定身份、原始receipt、未知效果阻断与显式root CAS确认；64项Linux组件全过，关键旧RED及原件分别保留。E69 | 确认不写NSS，不由absence推断可重试；组件不代替E70真实管理员验收或全M0准入 |
| 2026-11-02 | M0-05 实际跨UID服务上下文 | 已开发完成并验证（VERIFIED，身份与空核心子项）；M0-05仍IN_PROGRESS | 2稳定账号/3组，10unit/172probe检查、6成功oneshot/9进程快照及独立collector通过；DAC/沙箱分开，真实四IPC操作、watch保活/空journal重开。E70 | 初次apply留下unknown后通过带原件/audit的显式确认恢复；全部unit停止，3既有domain及XML/network/filter不变。未发有效授权/启动VM，非生产Supervisor/有效libvirtACL或UID全局权限证明，M0仍4/8 |
| 2026-11-02 | M0-05/07 专用身份实际CI | 已开发完成并验证（VERIFIED，组件/契约CI子项） | 源码`f7775b6d181d`的[完整资格CI](https://github.com/StateKnot/Harniqo/actions/runs/41375990700)636Python/两组Node、[同源三平台契约](https://github.com/StateKnot/Harniqo/actions/runs/41375990757)全部通过；4份实际artifact/source/锁/hash已核。E71 | 受测运行代码/测试/工作流保持不变；canary目录补Git忽略规则，不删除诊断数据。CI与E70真实宿主身份分别计量，M0仍4/8、M0-05仍IN_PROGRESS |
| 2026-11-02 | M0-05 原生ACL资格工具 | 已开发完成（ACCEPTED，工具及组件子项） | root控制源码/报告、真实UID身份GO门槛、sameRW/精确API拒绝、有界输出/期限、保留leader后清理与失败证据完成；指定Linux34回归0失败/错误/跳过，两轴缺口修复复审通过。E72 | 组件不替代E73原生driver；M0-05仍IN_PROGRESS，M0仍4/8 |
| 2026-11-02 | M0-05 有效bootstrap API ACL | 已开发完成（ACCEPTED，只读bootstrap子项） | 一次准确daemon重启，真实Broker同RW hostname+/capabilities88,55-/hostname+与Supervisor rawRW+/open88,55-，独立13组核验/707原件通过；原3QEMU PID/start/XML/cgroup与2net24filter不变、socket原ACL恢复、managed0。E73 | 首次目录遍历失败与独立审计误判原件均保留；非服务兼容YES保留旧宽权限。尚无固定对象写委派、持久socket授权、专用UID真实VM/生产Supervisor或服务激活；M0-05仍IN_PROGRESS、M0仍4/8 |
| 2026-11-02 | M0-05/07 bootstrap ACL实际CI | 已开发完成（ACCEPTED，组件/契约CI子项） | 源码`6115898459b2`的[完整资格CI](https://github.com/StateKnot/Harniqo/actions/runs/41389364911)670Python/两组Node与[同源三平台契约](https://github.com/StateKnot/Harniqo/actions/runs/41389364897)全部成功，4份实际artifact/环境/source/锁/hash已核。E74 | 与E73指定宿主原生授权分别计量；最终仅文档/证据增补，运行输入不变；无模型/VM，非桌面构建/生产激活，M0仍4/8、M0-05仍IN_PROGRESS |
| 2026-11-03 | M0-05 专用 VM 资格工具 | 已开发完成（ACCEPTED，工具及组件子项） | 无签名权的 Supervisor 四操作调用者、Broker 原始 Guest 帧与有界 console 夹具完成；指定 Linux54项回归0失败/错误/跳过，两轴复核通过。E75 | 工具组件不替代真实专用 UID VM 或持久 socket 授权/生产 Supervisor；M0-05仍IN_PROGRESS，M0仍4/8 |
| 2026-11-03 | M0-05 专用身份真实 VM/IPC | 已开发完成（ACCEPTED，临时固定对象授权子项） | 1新KVM、正式CLI/独立watch/四操作SDK、Guest新boot、实际Broker限额、固定对象API ACL、live revoke/物理消失/旧代次拒绝与持久归档通过；原生10门槛、独立11组+准入通过，错误/清理0，原3VM2net24filter和daemon/socket代次不变、临时权限全恢复。E76 | 3原生FAILED及2显式RECOVERED分别留存；新诊断raw和旧96GiB保留；持久socket准入、生产Supervisor/服务激活、完整Egress/CP授权预算仍待完成，M0-05仍IN_PROGRESS、M0仍4/8 |
| 2026-11-03 | M0-05/07 专用 VM 工具实际CI | 已开发完成（ACCEPTED，组件/契约CI子项） | 源码`771aa56ca6d8`的[资格CI](https://github.com/StateKnot/Harniqo/actions/runs/41586462976)724Python/两组Node与[三平台契约](https://github.com/StateKnot/Harniqo/actions/runs/41586462939)全部成功；4实际artifact/source/锁/hash已核验，最终文档受测输入不变。E77 | CI与E76真实VM分开计量，不替代持久socket授权、生产激活或桌面构建，M0仍4/8、M0-05仍IN_PROGRESS |

## 主线执行记录（M1 起）

| 日期 | 原任务 | 实际交付与验证 | 父任务状态 | 下一项 |
| --- | --- | --- | --- | --- |
| 2026-11-03 | M1-01 工程/CI | 会话/项目主线规则、有限M0收尾清单和工程并行例外已记录；workspace、固定Node/pnpm与可运行客户端入口完成。Mac本机原生启动、指定服务器冻结安装/类型检查/3回归/构建及[四组合原生CI](https://github.com/StateKnot/Harniqo/actions/runs/41595744654)通过，源码/锁/日志/原生收据/CI归档校验报告已核。首轮工作流上下文失败保留；主线复核停止约500MB重复归档下载，采用约182KB实际日志与封存metadata，明确未独立重读完整二进制。[工程证据](../operations/m1-engineering-2026-11-03.json) | IN_PROGRESS；工程工作面已验证，目标OS实际安装未齐；M1为0/8，M0仍4/8 | M0-02有限契约收口，按其结果推进依赖已满足的M1数据/平台任务；实际安装/签名保持原验收要求 |
| 2026-11-06 | M0-02 契约 | 完成[有限对账](../../research/m0-contract-admission.md)，补平台状态事件、同键受理查询、重连快照、mTLS 握手和部署修订。明确取消、未知执行与能力降级约定。 | IMPLEMENTED；本机、指定服务器和三平台契约 CI 已通过，见 [E78](M0-RESULTS.md)；正式冻结依赖 M0-05；M0 仍 4/8 | 对 AC-12 优先核对同一真实 Guest 选择性出网链；沿用已有宿主和 Harness 证据 |
| 2026-11-06 | M0-05 / AC-12 | 核对 E30、E52、E76 的实际入口与授权，定位同一 Guest 路径缺少隔离 NIC 与当前授权入口的集成 | IN_PROGRESS；既有分项证据有效，同一路径未满足执行前置 | 待入口可用后以合成上游进行一次精确验证。转 M0-07 独立资源核对 |
| 2026-11-06 | M0-07 验收资源 | 确认本机 macOS26.6.2 arm64、指定服务器当前容量、四份原生 CI 产物可用性与摘要；更新桌面、签名和备份资源登记 | VERIFIED（资源核对子项，E79）；M0-07 仍 IN_PROGRESS，M0 仍 4/8 | 复用已确认设备进入 M1-01 内部安装准备；其余资源按[解除条件](../operations/ACCEPTANCE-BASELINE.md#6-原生构建签名与外部资源登记)登记 |
| 2026-11-06 | M1-01 macOS arm64 内部安装 | [安装入口](../operations/DESKTOP-INTERNAL-INSTALL.md)复用 `abdcdb1fc0f8` 包；从 macOS 26.6.2 用户 Applications 安装路径启动，严格 ad-hoc 签名、app.asar 一致性、React、沙箱和已有安装防覆盖通过 | VERIFIED（仅 macOS arm64 安装子项）；首轮 dyld 签名验证失败与回收已留证，[实际报告](../operations/m101-macos-arm64-install-2026-11-06.json)；M1-01 整项仍 IN_PROGRESS，M1 为 0/8 | Intel Mac、Windows11 及 Ubuntu 桌面待确认设备；正式发行按 M8 |
| 2026-11-06 | M0-05 / AC-12 Guest TLS 入口 | 按请求授权、拨号前复核、限域 HTTP 和撤销取消；复用现有受限 HTTPS 转发 | VERIFIED（入口及回环子项，E80）；18 项本机与指定服务器测试通过，完整 AC-12 未验；M0 仍 4/8 | 接真实当前授权与固定隔离 NIC，再验证同一真实 Guest 路径 |
| 2026-11-12 | M1-06 身份发现 | 纠正 M0-05 对独立连接开发的排程约束。实现 [控制面 HTTPS 身份发现](../../apps/control-plane/README.md)及 Node 客户端，统一使用 canonical Schema | VERIFIED（身份发现子项）。本机、指定服务器均通过类型检查与 4 项测试，指定服务器实际启动与 HTTPS 请求通过。M1-06 整项 IN_PROGRESS，[证据](../operations/m106-https-discovery-2026-11-12.json) | M1-07 接入安装版桌面，验证环境探测 |
| 2026-11-12 | M1-07 桌面环境探测 | 平台地址输入、受限 IPC、共享客户端主进程打包、证书错误反馈 | VERIFIED（环境探测子项）。macOS arm64 安装版完成真实 HTTPS 成功及证书拒绝，指定服务器同源构建及定向回归通过。M1-07 整项 IN_PROGRESS。[证据](../operations/m107-desktop-probe-2026-11-12.json) | M1-03 接入真实 OIDC 系统浏览器登录 |
| 2026-11-12 | M1-07 HTTP 发现 | 桌面接受 HTTP 地址，控制面可显式启用公开 HTTP 发现 | VERIFIED（HTTP 发现子项）。macOS arm64 安装版通过真实 HTTP、HTTPS 和证书拒绝验证，指定服务器同源回归通过。[证据](../operations/m107-http-probe-2026-11-12.json) | M1-03 接入真实 OIDC 系统浏览器登录 |
| 2026-11-12 | M1-07 局域网连通 | 指定服务器常驻 HTTP 发现，入站范围限定局域网。桌面区分网络超时和身份待配置 | VERIFIED（局域网连通子项）。Mac 实测 TCP，安装版对真实局域网地址通过探测。[证据](../operations/m107-lan-discovery-2026-11-12.json) | M1-03 配置身份服务并验收登录 |
| 2026-11-12 | M1-03 身份配置 | 自托管 Keycloak 和外部 OIDC 共用控制面配置，指定服务器已准备配置模板和服务入口 | IN_PROGRESS。已验证服务加载配置入口，现有探测仍报告身份待配置。[配置说明](../operations/IDENTITY.md) | 接入实际 HTTPS issuer，注册公开客户端并验收系统浏览器登录 |
| 2026-11-12 | M1-03 浏览器登录 | HTTP 和 HTTPS 控制面、S256 PKCE、回环回调、签名校验和本机退出 | VERIFIED（浏览器登录联调子项）。macOS arm64 安装版经隔离 Chrome 和真实 Keycloak 通过两条链路。[证据](../operations/m103-browser-login-2026-11-12.json) | 配置常驻身份提供方，完成系统凭据存储、刷新、撤销和三端验收 |
| 2026-11-17 | M1-03 指定服务器登录 | 常驻 Keycloak、独立 PostgreSQL 和局域网专用 HTTPS 入口，接入现有 HTTP 控制面 | VERIFIED（局域网实机登录子项）。macOS arm64 安装版通过系统证书校验，完成账号登录、回调和本机退出。[证据](../operations/m103-lan-login-2026-11-17.json) | 按主线优先交付首条 Hermes 对话 |
| 2026-11-17 | 开发顺序复核 | 登录之后的桌面对话及控制面调度仍缺，Hermes 有独立技术准入证据 | 将 M2-03、04、06 的首条实际对话排为下一次交付。先由开发者在指定环境从安装版下指令并收到回复，再交给用户体验。[主线](MAINLINE.md#当前工作) | 完成首条 Hermes 对话所需的授权、命令受理、运行与结果显示 |
| 2026-11-17 | 开发主线规则 | 按当前用户操作排程，仅推进能交付该操作或消除已证实前置的工作。交给用户前，开发者完成安装版端到端验收。 | [项目规则](../../AGENTS.md) | 当前按首条真实 Hermes 对话推进 |
| 2026-11-17 | M2-03 / 首条 Hermes 指令 | Adapter 创建或接回原生会话、按原生幂等键提交，核对完成状态和持久化回复。 | VERIFIED（适配子项）。指定 Ubuntu 上固定 Hermes `a382af23f4c0` 和 Node 24.22.1 实测通过，合成 HTTPS 模型端点只收到一次请求。校验令牌拒绝及同键异内容冲突，临时容器和凭据已回收。报告 SHA-256 `df94d6f00af67f05f366e41d9fb77ce2bacf7e3aa6623617fc60f51dd42f260b`。 | 接入获准执行环境；真实模型、事件和取消按原退出条件验收 |
| 2026-11-17 | M1-02 / M2-04 / M2-06 / 工作台 | 受限桌面 IPC 下发文本、先查丢失回执、读取服务端状态和提交的事件。PostgreSQL 持久化命令、Run 与首事件。 | 桌面开发构建的 macOS arm64 原生烟测和 8 项回归通过。PostgreSQL 17.11 临时库验证 RLS、并发幂等、撤权、绑定和回滚。指定 Ubuntu 离线校验 132 个契约样例。 | 接项目令牌授权、业务 API、同事务预算/pg-boss 与受控执行器，并实测安装版回复及无权拒绝 |
| 2026-11-17 | M1-04 / M1-06 / M2-08 | 接入签名 Access Token、项目授权、版本握手、部署列表与指令 API。命令、Run、事件、预算预留、pg-boss 任务同事务提交。 | VERIFIED（工作台受理子项）。指定 Ubuntu PostgreSQL 17.10、pg-boss 12.38.2 实测通过：无权及旧 epoch 拒绝、同键回执、预算并发和真实队列回滚。队列回归 SHA-256 `3b84c578668066e9c1c3741813ddc8f1f431a52d58b01e095807c1a99dd1df22`。 | 连接真实执行端，添加模型计量，继续完整权限和契约验收 |
| 2026-11-17 | M2-05 / M2-06 | 持久化执行指派与工作区独占权，核对撤权与回执丢失。收到受控执行端终态证据后提交回复事件，并由 HTTPS 接口读回。 | VERIFIED（受控执行子项）。指定 Ubuntu 使用签名 OIDC 令牌、真实 HTTPS、PostgreSQL 和 pg-boss。集成报告 SHA-256 `16836e1e88f271641a588cad78ce94e00dc3d160e9a706e7ea5662d394361b5d`；执行回归 `45fd95ed0964592192b0f7be6eb1006b81ff1332452c7aab5a5583bd2fd01f30`。 | 接入真实隔离执行端及已授权模型，实际验收安装版对话；取消、恢复、历史等原退出项仍待验收 |
| 2026-11-25 | M2-03 / M2-05 / M2-06 | 常驻 Worker 消费及恢复，mTLS 连接器、有限授权和持久原生调用日志。固定 Hermes 调用获准 qwen3.8-flash，将真实回复经数据库和 HTTPS 接口读回。 | VERIFIED（可信专用容器整链子项）。后台 Worker 与实际 Docker 终止证明通过，回复 HARNIQO_WORKBENCH_LIVE_OK。独立期限守护在连接器主进程退出后仍实际停止容器并拒绝延长原期限。原生模型元数据保持 unknown，安装版和生产共享租户隔离未验收。[实测证据](../operations/m205-hermes-live-2026-11-25.json) | 完成常驻部署及授权续期，用安装版完成真实对话；恢复/取消按原退出项继续 |
| 2026-11-25 | M2-03/04/05/06 / 安装版真实对话子项 | 常驻工作台与固定 Hermes；macOS arm64 安装版实际登录、选择部署并连续下发两条指令，真实回复均成功。唯一应用入口、健康租约、有限执行授权及权限拒绝已验证。 | **已开发完成（纵向子项 VERIFIED）**。源码 0135fb01；冷启动失效回归红→绿，原失败和无 start 授权的审计收口保留。无权账号界面无部署/指令入口，实际 OIDC token 对真实 Run 的越权请求拒绝。父任务均保持 IN_PROGRESS。[安装版证据](../operations/m206-installed-hermes-2026-11-25.json) | 按 M2-06 实现退出重开后的会话/历史和状态恢复；取消、文件、费用及共享租户 VM 隔离按原退出项推进 |
| 2026-12-08 | M2-06 / 可恢复会话 | 实现会话历史分页、重开后恢复最近或在途 Run、原指令与回复，以及断线后从已验证事件位置续读。只读账号和运行端离线时可读取获准历史。 | IMPLEMENTED（恢复子项），父任务 IN_PROGRESS。真实 PostgreSQL、HTTPS、JWT 权限和分页回归、9 项桌面回归、136 个契约样例与 macOS arm64 打包启动通过。公网 SSH 拒绝、局域网入口超时，指定环境安装版验收待做。[证据](../operations/m206-history-2026-12-08.json) | 连通后部署 006 迁移，实测任务受理后退出、重开恢复实答、历史翻页及真实越权拒绝 |

| 2026-12-10 | M2-05 / M2-06；原 M0—M8 排程 | 按用户要求创建持续目标，统一项目规则、主线、里程碑和验收手册：先完成全部开发，再集中验证；区分实现依赖与验收依赖，保留必要开发检查。原 67 项任务、退出条件及既有证据不变。 | 父任务仍 IN_PROGRESS；历史恢复子项 IMPLEMENTED，纳入集中验收。修正 M2 阶段汇总为 IN_PROGRESS（0/8 已验收），没有新增验收通过声明。 | M2-05 取消链路接通桌面、授权命令与实际执行端，并衔接 M2-06 状态恢复；随后继续原里程碑开发 |

| 2026-12-10 | M2-05 / 取消链路；M2-06 状态恢复 | 接通桌面取消、权限独立于健康的 can_stop、幂等 StopRequest/StopReceipt、007 迁移和持久停止意图。协调器关闭未启动派发、等待精确停止证明、保留自然完成；Worker 和连接器恢复停止请求，已过期执行授权不能被续期或重启。 | **已实现，待集中验收（IMPLEMENTED，子项）**；父任务 IN_PROGRESS。3 个 PostgreSQL 集成场景、9 项桌面边界、3 项 mTLS、138 契约样例及类型检查通过。源码 cad5e08b；真实模型调用 0，未打包安装或更换常驻服务。[开发记录](../operations/m205-cancellation-2026-12-10.json) | M2-05 从持久连接器日志恢复丢失的启动回执，再推进 M2-06 事件保留窗口失效恢复；实际安装版/容器取消留待集中验收 |

| 2026-12-10 | M2-05 / 启动回执恢复 | 连接器只读查询持久原生 ID，核对 Assignment 和原请求摘要；Worker 重启纳入未知原生身份的任务，控制层恢复后继续查询或取消，不重复启动。 | **已实现，待集中验收（IMPLEMENTED，子项）**；父任务 IN_PROGRESS。2 个 PostgreSQL 集成场景、4 项 mTLS 与严格解析、类型检查通过。源码 5f223877；模型调用 0、未更新安装包或常驻服务。[开发记录](../operations/m205-receipt-recovery-2026-12-10.json) | M2-06 事件保留窗口失效后的正文与状态重同步；指定环境真实故障恢复留待集中验收 |

| 2026-12-10 | M2-06 / 事件窗口恢复 | 持久终态正文与裁剪水位，授权快照和 HTTP 410 恢复；客户端有界重同步替换文本；schema owner 专用维护入口按 scope/期限/批次清理，完整旧历史可回填，跳过记录可续扫。 | **已实现，待集中验收（IMPLEMENTED，子项）**；父任务 IN_PROGRESS。PostgreSQL 执行/存储、HTTPS/JWT、22 个桌面用例、144 契约样例和类型检查通过。源码 452432b7；模型调用 0，未更新安装或部署、未裁剪生产事件。[开发记录](../operations/m206-event-retention-2026-12-10.json) | M2-07 文件上传、不可变输入快照和产物交付；完整事件跟随与其余 M2 能力继续按原任务开发，实装验收集中执行 |

| 2026-12-10 | M2-07 / 输入与产物纵向链路 | 原生选文件与私有冻结、S3 真实协议上传/读回校验、不可变快照、mTLS 分块续传与同 Assignment 封存；受限工具读输入/写产物、私有 spool、Run/Attempt 归属和完整/Range 下载；过期与丢回执恢复。 | **已实现，待集中验收（IMPLEMENTED，子项）**；父任务 IN_PROGRESS。PostgreSQL、HTTPS/JWT、mTLS/S3 HTTP 夹具链路、43 桌面用例、151 契约样例及类型检查通过。源码 73ec1b5a；模型调用 0，未打包/安装/部署。[开发记录](../operations/m207-file-flow-2026-12-10.json) | 继续 M2-07 有界对象生命周期对账/回收；VM 文件交付仍属 M2-02/07，实现缺口不记作仅待验收。实装/真实存储/模型/隔离/大文件集中验收 |

| 2026-12-10 | M2-07 / 文件生命周期 | 010 精确对象登记、读回重用、引用与过期互斥、有界 owner 回收；真实发布 ACK 与同 writer 停止证明后回收私有缓存，v2 文件能力检查。 | **已实现，待集中验收（IMPLEMENTED，子项）**；父任务 IN_PROGRESS。必要 PostgreSQL、HTTPS/JWT、mTLS/文件系统与类型回归通过。源码 82a58470；模型调用0，未执行生产清理/部署/安装。[开发记录](../operations/m207-file-lifecycle-2026-12-10.json) | M2-05 强杀 Worker／授权过期后的同 Attempt 终态及产物恢复；现有存储重试不等于此自动恢复。之后推进 M2-06 完整事件跟随；VM 和原生文件能力仍属未完成开发。 |

| 2026-12-12 | M2-05 / Worker 硬退出后的终态及产物恢复 | 011 迁移隔离并发发布者；重开原 Assignment 读取已记录的回复及停止证明并发布原文件，能力探测失败时保留文件发布要求。 | **已实现，待集中验收（IMPLEMENTED，子项）**；父任务 IN_PROGRESS。临时 PostgreSQL 和 mTLS 回归通过，受控 Hermes/S3 集成实际强杀 Worker，验证同一 Run/Attempt、一次 start 和一次 PUT。源码 ba3d32a5。[开发记录](../operations/m205-terminal-recovery-2026-12-12.json) | M2-06 持久事件跟随与源事件处理；指定环境恢复与原生产退出条件集中验收 |

| 2026-12-12 | M2-06 / 运行中事件跟随；M2-03 Hermes 原生读取 | 下发指令后在工作台看到运行变化、原生临时文本和工具结果；游标断线恢复，最终回复独立核实。012 迁移在同事务内持久化原生位置、平台事件及发布序号。 | **已实现，待集中验收（IMPLEMENTED，子项）**；父任务 IN_PROGRESS。源码 b85e5f52。PostgreSQL/mTLS/HTTPS/SSE 开发集成、桌面回归和契约通过。[开发记录](../operations/m206-event-follow-2026-12-12.json) | M2-05 持续接单、M2-08 用量；通用隔离 Runner 的持久提交/ACK 和三端指定环境集中验收仍待完成 |

| 2026-12-12 | M2-05 / 已结束历史后的持续接单 | 连接器与专用资源授权日志移除固定终身 128 条上限，保留可查询回执和旧世代防护，文件按持久游标回收。 | **已实现，待集中验收（IMPLEMENTED，子项）**；父任务 IN_PROGRESS。SQLite v2 升级后第 129、130 次准入，旧回执、mTLS/文件回归通过。源码 bf02187e。[开发记录](../operations/m205-continuous-admission-2026-12-12.json) | M2-08 用量与预算；指定服务器及容量/故障验收留至集中阶段 |

| 2026-12-12 | M2-08 / 单次运行模型用量 | 原生按 admission 归因、mTLS 与持久回执、013 账本、授权分页 API 与运行详情「本次用量」连通。 | **已实现，待集中验收（IMPLEMENTED，子项）**；父任务 IN_PROGRESS。源码 41b68c8e，临时数据库/HTTPS/mTLS、桌面和契约回归通过。[开发记录](../operations/m208-attempt-usage-2026-12-12.json) | M2-04 客户端排空/恢复已有部署；环境用量、费用结算和强制限额留在 M2-08 实现清单 |

| 2026-12-12 | M2-04 / 管理部署接单策略 | 项目成员的明确管理授权，014 数据库迁移、HTTPS 接口与桌面操作。排空拦截新提交，已受理的运行可继续执行/终止；恢复后独立检查目标健康。 | **已实现，待集中验收（IMPLEMENTED，子项）**；父任务 IN_PROGRESS。源码 114ab514，真实临时数据库/HTTPS/队列及桌面定向回归通过。[开发记录](../operations/m204-deployment-admission-2026-12-12.json) | M2-04 无个人会话时的项目部署管理目录，随后配置修订、目标资源选择与托管生命周期 |

| 2026-12-12 | M2-04 / 无个人会话的项目部署管理 | 从独立项目目录查看共享部署和当前修订，管理员可排空或恢复接单；015 迁移从真实部署生成共享名称。 | **已实现，待集中验收（IMPLEMENTED，子项）**；父任务 IN_PROGRESS。源码 6e8ad8b2，临时 PostgreSQL、HTTPS/JWT、桌面和契约定向回归通过。[开发记录](../operations/m204-project-directory-2026-12-12.json) | M2-04 运行配置草稿和不可变修订、获准模型/资源选择及其真实执行绑定 |

| 2026-12-12 | M2-04 / 运行配置草稿与不可变部署修订 | 管理员选择获准组合并发布。新接单绑定运行配置摘要，换版后仍能从部署历史打开旧指令与回复。 | **已实现，待集中验收（子项）；父任务 IN_PROGRESS。** [源码及开发检查](../operations/m204-config-revisions-2026-12-12.json) | 托管实例准备、失败诊断、重试与清理；集中阶段在指定服务器用安装版下发真实任务。 |

| 2026-12-12 | M2-04 / 专用 Hermes 实例准备、重试与清理 | 管理员在已有项目部署中选定成员和发布修订。专用宿主创建实例，共享 Worker 自动接单。清理关闭新下发并保留历史。 | **已实现，待集中验收（子项）。父任务 IN_PROGRESS。** 临时 PostgreSQL、HTTPS/JWT、mTLS 与 Worker 完成指令和回复回归，桌面操作及专用宿主分别通过定向回归。[源码及开发检查](../operations/m204-managed-preparations-2026-12-12.json) | M2-01 登记、撤销、容量心跳和安全拉取。M2-02 生产 VM 与 M2-04 空项目首个部署仍待实现。 |

| 2026-12-12 | M2-01 / 出站 Runner 接收工作台指令 | 运维登记节点并分配资源池，节点出站建立 mTLS 连接、报告容量和实际运行实例。工作台下发后，Runner 按租约取指令、确认原生启动、回传停止证明与回复。撤销立即阻止接单。 | **已实现，待集中验收（IMPLEMENTED）。** 开发回归覆盖证书轮换、权限与并发、工作台指令、原生启动回执、终态及历史。M2 仍在开发。[源码及开发检查](../operations/m201-runner-2026-12-12.json) | M2-02 将授权指派接到工作区 VM 与本机 Resource Broker。指定环境的安装、模型、隔离和故障演练集中验收。 |

| 2026-12-15 | M2-02 / 工作区 VM 文本指令 | 预分配的工作区通过 Runner 租约启动，Guest 持久保存 HOME 和工作区，按 Attempt 取模型权限。控制面核对停机证明后才发布结果。 | **子项已实现，父任务 IN_PROGRESS。** 本地 PostgreSQL、契约及分层回归通过。受控响应和模拟虚拟化的范围见[源码及开发检查](../operations/m202-workspace-vm-2026-12-15.json)。 | M2-04 空项目创建首个部署和成员授权。剩余 VM 构建、分配与回收、恢复及文件实现保留，指定环境实装、模型、隔离与容量集中验收。 |

| 2026-12-15 | M2-04 / 空项目首个部署与授权 | 支持仅初始化项目、成员和预算。管理员可从客户端创建 Hermes 部署，选择项目获准配置、发布、为新成员授权并准备实例。未获得实际身份及健康证明时禁止下发。 | **子项已实现，父任务 IN_PROGRESS。** PostgreSQL 17.11、HTTPS、契约、桌面类型及 Electron 受控界面回归通过。[源码及开发检查](../operations/m204-first-deployment-2026-12-15.json) | VM 托管分配与回收仍有实现工作。下一项 M2-07 接通 Runner 文件交付。安装版和真实服务端验证集中执行。 |

| 2026-12-15 | M2-07 / Runner 输入附件 | 客户端可向具备文件能力的 Runner 下发冻结附件。控制面逐文件核对租约和快照，连接器在启动前校验完整性。 | **子项已实现，父任务 IN_PROGRESS。** 本机 PostgreSQL 17.11、HTTPS/mTLS 与受控 S3、原生执行替身验证 300123 字节分块输入一致。[开发记录](../operations/m207-runner-inputs-2026-12-15.json) | M2-07 Runner 产物回传。确认持久化并关联 Run 和 Attempt 后才允许执行端回收，用户可从历史下载。 |

| 2026-12-15 | M2-07 / Runner 产物发布与下载 | Runner 在写入进程退出后提交文件，平台校验对象并登记到原 Run 和 Attempt。用户可在运行产物列表下载已发布文件。 | **子项已实现，父任务 IN_PROGRESS。** 本机 PostgreSQL 17.11、HTTPS/mTLS 与受控 S3、执行替身验证下载字节、来源和丢失写入回执后的恢复。[开发记录](../operations/m207-runner-artifacts-2026-12-15.json) | M2-07 客户端上传中断恢复。区分附件未传完和指令受理待确认，保留用户草稿和已冻结的文件。 |

| 2026-12-15 | M2-07 / 桌面上传中断恢复 | 工作台显示已校验附件数和处理阶段。提交前可继续或回到冻结草稿，尝试提交后只按原编号确认。产物显示来源、类型、时间和哈希。 | **子项已实现，父任务 IN_PROGRESS。** 主进程、预加载、渲染和测试类型检查及 18 个文件回归通过。[开发记录](../operations/m207-upload-progress-2026-12-15.json) | M2-06 将 Runner 原生文本和工具过程提交到工作台并确认游标，重连时从已提交的位置继续。 |

| 2026-12-15 | M2-06 / Runner 运行进展与提交回执 | 工作台在执行中可读文本预览和工具结果。单次指派只保留一批待确认事件，重启后先重传，再从已确认的原生游标继续。最终回复独立核实。 | **子项已实现，父任务 IN_PROGRESS。** PostgreSQL 17.11、HTTPS/mTLS 和受控原生端验证了任务仍在运行时查询工具结果、提交回执丢失后无重复、私有帧过滤和终态正文。[开发记录](../operations/m206-runner-events-2026-12-15.json) | M2-08 让 Runner 将有据可查的模型与 token 用量随终态提交，复用工作台的用量明细。 |

| 2026-12-15 | M2-08 / Runner 单次模型用量 | Runner 按原生运行归属回传实际模型和 token 计数，取消后保留已确认的部分用量。工作台用量明细区分缺失和有值。 | **子项已实现，父任务 IN_PROGRESS。** PostgreSQL 17.11、HTTPS/mTLS 和受控原生端核对成功、取消部分计数、模型已知而计数未知、冲突回滚与同一终态重放。[开发记录](../operations/m208-runner-metering-2026-12-15.json) | M2-08 记录按 Attempt 归属的执行环境占用时长、来源与精度，在工作台显示已知值和未知项。 |

| 2026-12-15 | M2-08 / 执行环境占用明细 | 工作台「本次用量」按执行尝试显示工作区分配、释放、占用毫秒数和配置额度，取消等待停止证明时保留占用。缺失起点或时钟回拨保留未知时长。 | **子项已实现，父任务 IN_PROGRESS。** 本机 PostgreSQL 17.11、HTTPS/JWT、mTLS 受控原生端回归通过，覆盖正常与取消、迟到计数及授权。[开发记录](../operations/m208-environment-2026-12-15.json) | M2-08 在任务受理时固定价格版本，按已知模型与环境用量提供可追溯估算，缺价或缺计数时保留未知。 |

| 2026-12-15 | M2-08 / 按受理时价格估算费用 | 运营方可以按部署修订发布或撤销单价。任务受理时冻结版本，工作台按已知计数和已释放的占用时长分别展示估算金额、币种、价格版本与计算口径。 | **子项已实现，父任务 IN_PROGRESS。** PostgreSQL 17.11、HTTPS/JWT、mTLS 受控回归确认不同版本的估算隔离、并发发布幂等、改价与撤价不重算旧任务、取消缺计数保留未知。[开发记录](../operations/m208-versioned-prices-2026-12-15.json) | M2-08 在工作台下发前提供当前项目的次数和并发余量、在途占用及组织约束，明确与实际费用的关系。 |

| 2026-12-15 | M2-08 / 项目额度与组织限制 | 指令框上方展示本项目运行次数、并发余量、在途预留和组织是否达到限制，说明取消与延迟账单的处理。额度读取不产生预留，服务端提交事务保留最终检查。 | **子项已实现，父任务 IN_PROGRESS。** 本机 PostgreSQL 17.11、HTTPS/JWT、mTLS 受控回归通过，覆盖只读用户、跨项目、撤权、受理与终态。[开发记录](../operations/m208-project-budget-2026-12-15.json) | M2-08 在受管工作区模型请求发出前执行按任务冻结的调用次数和输出 token 限制，将达限与在途请求情况反馈到客户端。 |

| 2026-12-15 | M2-08 / 受管 VM 的模型调用和输出限额 | 受管 VM 任务受理时固定请求和输出上限，实际发送前按 Run 并发预留。客户端显示已授权次数、输出预留、未确认响应与最近拒绝原因，模型实耗另列。 | **子项已实现，父任务 IN_PROGRESS。** PostgreSQL 17.11 受控 VM 指派回归覆盖并发争抢、次数与输出超限、重复确认、旧网关停用及终态查询。本机回环 TLS 检查上游收到的请求和拒绝后无发送。[开发记录](../operations/m208-gateway-enforcement-2026-12-15.json) | M2-06 在客户端标明工具过程记录的缺口、达限和未提供状态，历史重开后保留提示并独立显示确认的最终回复。 |

| 2026-12-15 | M2-06 / 工具记录恢复与采集缺口提示 | 工作台重开任务时按事件顺序显示最近 12 条留存工具结果，区分采集缺口、达限、未确认完整及记录过期，独立保留最终回复。 | **子项已实现，父任务 IMPLEMENTED。** 本地 PostgreSQL 17.11、HTTPS/JWT、mTLS Runner 及受控 Hermes 验证了原生事件、终态快照和保留期，未调用模型。[开发记录](../operations/m206-terminal-activity-2026-12-15.json) | M2-05 补齐托管工作区 VM 中断后的同一执行状态核对，保留原生回执并避免重复下发。 |

| 2026-12-15 | M2-05 / VM 中断后的原生回执与停止核对 | 虚拟机停止前按原 Attempt 与请求摘要只读查询丢失的启动回执。平台在同一事务核对原生身份和宿主停机证明，缺少回执时保留未知状态。确认停机后按取消意图或意外中断分别结案，保留工具记录缺口及未知用量，不自动重发。 | **子项已实现，父任务 IMPLEMENTED。** 在 macOS arm64、Node 24.22.1、PostgreSQL 17.11 和受控 Hermes、签名停机样例下，验证已知、迟到、缺失、冲突、并发重报和非取消意外停机，均只保留原 Attempt。[开发记录](../operations/m205-vm-interruption-2026-12-15.json) | M2-02 实现可重复的工作区 VM 基础盘构建与校验，生成 images/ 下供 M2-04 自动分配复用的版本清单。 |

| 2026-12-15 | M2-02 / 工作区基础盘构建与版本校验 | 离线构建器核对签名、运行时和来宾安装回执，按摘要发布只读基础盘及清单。创建工作区时绑定盘、清单、镜像与适配器，模型网关公有证书按工作区单独注入。 | **子项已实现，父任务 IN_PROGRESS。** macOS arm64 的 9 项基础盘与 4 项来宾配置回归通过。指定 Linux 服务器上已导出并复核离线工具链，未启动 VM。[开发记录](../operations/m202-workspace-base-2026-12-15.json) | M2-04 接通客户端准备实例与 M2-02 的工作区托管分配、状态查询和回收。 |

| 2026-12-15 | M2-04 / 托管工作区的容量分配与就绪检查 | 沿用客户端准备、重试和清理操作。控制面按成员预留 VM 名额，核对版本和租约后绑定会话、Runner 和模型额度。匹配的 Runner 报告就绪后可下发，清理确认前持续占用名额。 | **子项已实现，父任务 IN_PROGRESS。** PostgreSQL 17.11 与 HTTPS/JWT 定向回归通过，覆盖两个成员争用名额、失效租约、拒绝错误工作区与版本、就绪、清理和重试。宿主与运行回执受控。[开发记录](../operations/m204-vm-placement-2026-12-15.json) | M2-04 将已分配的名额接到 Linux 宿主，完成工作区建盘、Runner 注册与清理，接通客户端准备实例。 |

| 2026-12-15 | M2-04 / Linux 托管工作区建盘、注册与回收 | 客户端的准备、重试、清理操作已接到 Linux 宿主。宿主按成员创建独立磁盘和身份。网关按工作区确认模型路由，Runner 只为当前匹配的工作区接单。清理先撤回接单资格，确认停机和磁盘归属后再释放名额。 | **已实现，待集中验收（IMPLEMENTED）。** macOS arm64 上类型检查、宿主生命周期、网关与 Runner 定向检查和客体模块独立加载通过。[开发记录](../operations/m204-managed-host-2026-12-15.json) | M2-08 接入项目金额上限、单次执行的预留和结算，保留费用未知、重试及取消时的真实占用。 |

| 2026-12-15 | M2-08 / 项目金额预留、对账和更正 | 项目可配置准入上限与每次固定预留。预留、Run 和任务入队同事务提交。未进入执行的终态任务释放金额，已执行的任务保留至对账。账单按模型与环境分项，更正仅按差额入账。客户端展示项目余量和本次运行的预留、释放、待结算或已对账金额。 | **子项已实现，父任务 IN_PROGRESS。** PostgreSQL 17.11、桌面 9 项用量回归、隐藏 Electron 组件、类型与 273 个契约样例通过。[开发记录](../operations/m208-project-spend-2026-12-15.json) | M2-08 补齐 Hermes 执行步数和 token 限制，并让客户端说明触发限制的原因。 |

| 2026-12-20 | M2-08 / 执行限额和客户端反馈已实现，待集中验收 | 受管 VM 为每次 Hermes 工具调用单独授权。输入按规范化 JSON 的 UTF-8 字节数估算预留，输出按请求允许的最大值预留。首个超限原因保留，已授权操作可能继续。运行失败后桌面自动展开用量，实耗和账单独立显示。 | **IMPLEMENTED。** macOS arm64 开发检查通过。PostgreSQL 17 和受控 Hermes 验证并发争用、重复授权、限额与停止。[开发记录](../operations/m208-execution-limits-2026-12-20.json) | M3-01 在对话工作台连续浏览长历史，保留运行选择、状态和正在执行的指令。 |

| 2026-12-20 | M3-01 / 长历史虚拟列表已实现 | 桌面按可见区域渲染运行历史，在首尾双向加载，支持方向键、加载重试和回到最新。查看历史时保留后台任务和选中详情，权限撤销后清空内容。 | **IN_PROGRESS。** macOS arm64 开发检查通过。主进程 33 项回归和渲染类型检查通过。隐藏 Electron 窗口用 161 条受控记录覆盖双向滚动、跨页键盘操作、失败重试及撤权。[开发记录](../operations/m301-history-2026-12-20.json) | M3-01 在运行详情展示原生会话与运行身份，区分新会话、续聊与未确认状态。 |

| 2026-12-20 | M3-01 / 运行身份与原生回执已实现 | 运行详情展示平台会话、执行尝试、输入快照、工作区、Harness 版本和运行实例。仅在收到原生运行编号后显示新建、续聊或恢复方式。未确认时可单独刷新身份，终态保留原始关联。 | **IN_PROGRESS。** macOS arm64 开发检查通过。PostgreSQL 17 工作台 API 与存储回归、控制面与桌面类型检查、281 个契约样例、15 个状态转换、34 项桌面回归通过。[开发记录](../operations/m301-identity-2026-12-20.json) | M3-01 从运行详情按页查看已持久化的事件和工具时间线，标出过期、缺失及未知状态。 |

| 2026-12-20 | M3-01 / 留存事件时间线与日志字段已实现 | 打开运行详情中的「执行时间线与事件日志」可定位最新或最早留存页，查看状态、工具结果、耗时和事件字段。每页至多四条，正文只显示字符数，授权信息和工具参数不传入日志视图。历史过期和撤权分别提示。 | **IN_PROGRESS。** macOS arm64 开发检查通过。PostgreSQL 17 工作台 API 验证保留边界，主进程 35 项回归覆盖缺号、重复、越权和过滤。[开发记录](../operations/m301-events-2026-12-20.json) | M3-01 把 Hermes 的工具开始与结束事件接入桌面，区分正在生成、执行工具、等待和状态未知。 |

| 2026-12-20 | M3-01 / 工具执行与子任务进度已实现 | 工作台按调用 ID 展示并行工具和子任务，区分生成、等待、审批、执行和状态未知。断线隐藏过期的执行提示，活动运行遇到序号缺口时从完整留存前缀重建一次。工具预览、参数和子任务摘要不进入进度流。 | **IN_PROGRESS。** 本机受控 Hermes 经 PostgreSQL 17、HTTPS 和 mTLS 两条执行路径验证事件记录与重传，桌面 37 项回归、隐藏 Electron 交互、连接器与 Supervisor 11 项、类型检查及 292 项契约样例通过。[开发记录](../operations/m301-live-progress-2026-12-20.json) | M3-01 补齐原始日志入口，按授权和留存范围分页查看脱敏原生记录，区分缺失、截断和过期。 |

| 2026-12-20 | M3-01 / 对话工作台已实现，待集中验收 | 运行详情可按页展开「执行时间线与原始日志」。与平台事件分开保留 Hermes 消息、工具和子任务的脱敏原始字段，含原生运行、序号、事件名及实际返回的耗时或状态。默认事件页与实时流不携带日志。长历史、运行身份、生成与工具状态、步骤和子任务均已接入。 | **IMPLEMENTED。** 开发检查通过，含 PostgreSQL 17 两条受控执行路径、授权与跨账号拒绝、连接器和 Supervisor 11 项、桌面 38 项、隐藏 Electron 窗口及 302 项契约样例。[开发记录](../operations/m301-native-log-2026-12-20.json) | M3-02 接入显式会话分支，保留来源和新会话身份，区分原生续聊与切换 Harness 时传递的摘要和输入。 |

| 2026-12-20 | M3-02 / 当前会话和历史会话已区分 | 输入区显示当前项目与会话，历史会话只读并可返回当前会话。部署刷新改变会话时锁定草稿与附件，显式转移后才能下发。发送前由主进程校验会话，确认未决提交仍使用原会话和原幂等键。 | **IN_PROGRESS。** macOS arm64，Node 24.22.1，桌面 38 项回归、主进程与预加载及渲染类型检查、隐藏 Electron 会话切换与草稿转移检查通过。[开发记录](../operations/m302-current-session-2026-12-20.json) | M3-02 为显式分支创建可追溯的新会话与独立工作区，支持选择传递任务、摘要、文件及切换 Harness。 |

| 2026-12-20 | M3-02 / 会话分支服务与工作区隔离 | 同项目受管个人部署支持从已结束的运行创建独立会话、工作区和运行实例。保留来源和原会话，按选择传递指令、摘要或输入文件，创建时不自动下发。 | **IN_PROGRESS。** 本机 PostgreSQL 17 存储 6 项、HTTPS/JWT 与受控 Hermes 双实例执行、类型及 306 项契约样例通过。[开发记录](../operations/m302-branch-service-2026-12-20.json) | M3-02 在工作台选择来源、目标及传递内容，创建或切换独立分支并确认下发。 |

| 2026-12-20 | M3-02 / 工作台创建、查看和切换会话分支 | 在工作台从选中的终态运行选择同项目目标、原指令、交接摘要和文件。分支独立列出来源、工作区及准备状态。确认后按选中会话下发，后续无附件时使用新会话的空快照。 | **IN_PROGRESS。** macOS 桌面主进程和渲染类型、39 项主进程回归及隐藏 Electron 窗口交互通过。[开发记录](../operations/m302-branch-desktop-2026-12-20.json) | M3-02 明确拒绝无法恢复原生状态的续聊，保留来源，避免自动重建会话；随后推进 M3-03 审批。 |

| 2026-12-20 | M3-02 / 专用 Hermes 拒绝丢失原生状态的续聊 | 专用执行路径核对原生会话及绑定。无法续聊时禁止自动新建替代会话。若已分配执行资源，先持久阻止启动并核对回收证明。未授权启动的指令以失败结束，工作台和历史详情说明拒绝原因。启动回执不明时保留原有协调保护。 | **IN_PROGRESS。** PostgreSQL 17、HTTPS/JWT 和受控 Hermes 回收重试通过，连接器 9 项、桌面 40 项、类型及契约 308 项通过。[开发记录](../operations/m302-refusal-2026-12-20.json) | M3-02 在隔离 Runner 中接入原生状态缺失的拒绝反馈与恢复；随后推进 M3-03 工具审批。 |

| 2026-12-20 | M3-02 / 隔离 Runner 上报拒绝续聊并恢复回执 | 隔离 Runner 在发送指令前确认原生会话。原生状态缺失时持久保留拒绝结果，重启后按原任务上报。控制面核对执行身份、历史会话、资源回收证明和 VM 停机记录后写入终态，重复回执不会触发新的运行。 | **IN_PROGRESS。** 本机 PostgreSQL 17 受控集成、Supervisor 8 项、类型及 310 项契约样例通过。[开发记录](../operations/m302-runner-refusal-2026-12-20.json) | M3-03 工具动作审批。把请求绑定到确切运行、尝试和参数，接入工作台允许或拒绝，并确保未获授权时动作不执行。M3-02 跨类型传递随 M4 继续。 |

| 2026-12-20 | M3-03 / 工作台审批 Hermes 文件写入 | 工作台列出有权处理的文件发布请求、目标、参数与内容摘要、剩余时间和处理结果。审批员可拒绝或仅允许本次写入。控制面持久保存决定和审计，专用 Worker 与 Runner 按当次执行和租约下发，原生工具获准后才打开输出目录。 | **IMPLEMENTED。** 开发回归通过。Worker 重启可恢复待处理项，并发响应只接受一次，改参、过期、停止和撤权后重新授权均阻止旧决定。[开发记录](../operations/m303-output-approvals-2026-12-20.json) | M3-04 用户输入与澄清。把问题和结构化回答绑定到当前执行，处理过期、去重和草稿恢复。M3-02 跨类型传递随 M4 继续。 |

| 2026-12-20 | M3-04 / 用户输入与澄清 | 工作台展示运行提问，支持文本、单选、多选、倒计时和维护者代答留痕。平台按原问题、执行尝试和租约去重，区分接收与送达。复用指令附件与输入快照，保留发送失败和原部署消失时的草稿。 | **IMPLEMENTED。** 本机契约、类型、PostgreSQL 临时库、受控 Worker/Runner 与 Electron 行为检查通过。[开发记录](../operations/m304-clarification-2026-12-20.json) | M3-05 文件体验。为工作台产物提供受限预览、差异及受控另存，落实来源与完整性展示。M3-02 跨类型传递随 M4 继续。 |

| 2026-12-20 | M3-05 / 运行产物预览和差异比较 | 工作台按运行和执行尝试展示来源与摘要，按需校验并隔离预览文字、图片、PDF 和 Office 内容，支持跨运行文件增删、逐行和像素对比。原始文件可校验另存。 | **IMPLEMENTED。** macOS arm64 本地类型检查、23 项文件及权限测试、隔离 Electron 解码和工作台交互回归通过。[开发记录](../operations/m305-artifact-preview-2026-12-20.json) | M3-06 任务中心。接通跨会话运行检索、等待与失败任务入口、通知未读、断网状态和资源清理入口。M3-02 跨类型传递随 M4 继续。 |

| 2026-12-20 | M3-06 / 任务中心 | 工作台跨会话检索本人任务、按状态筛选、阅读结果和产物、定位授权待办、按版本标记已读。支持应用内更新、后台系统通知、断网保留最后状态和按实例确认清理。 | **IMPLEMENTED。** 本机 PostgreSQL 17.11、HTTPS/JWT、受控 Hermes 与 Electron 开发检查通过，覆盖权限、父子实例归属、通知降级与重连。[开发记录](../operations/m306-task-center-2026-12-20.json) | M3-07 失败与恢复。区分模型、授权、限流、执行与连接错误，接通诊断、恢复、取消和显式新 Attempt。M3-02 跨类型传递随 M4 继续。 |

| 2026-12-20 | M3-07 / 失败与恢复 | 会话和任务中心区分执行失败、项目授权、模型响应错误、限流、预算、续接拒绝、流中断和执行状态未知。显式确认后可为符合条件的失败交互任务创建关联新 Run 和独立 Attempt，复用冻结输入并重新准入，保留原终态和用量。 | **IMPLEMENTED。** 本机 PostgreSQL 17.11、HTTPS/JWT、受控 Hermes、回环 TLS 网关及 Electron 检查通过，覆盖相同命令并发、独立执行身份、撤权、续接拒绝、模型 429、丢失回执和取消。[开发记录](../operations/m307-run-recovery-2026-12-20.json) | M4-01 目录与能力。交付发行包、Adapter、镜像版本与来源、能力证据和配置 Schema 的目录 API 与客户端界面。缺失或未知能力阻止启动。M3-02 跨类型传递随 M4 继续。 |

| 2026-12-20 | M4-01 / 运行时目录与能力准入 | 客户端可以查阅 Harness、Adapter、镜像来源、配置 Schema、版本状态与逐项测试证据，为指令增加必需能力。控制面按实际会话、执行方式和绑定版本核对证据，合并部署策略及文件快照要求，在发布和新任务入队前拒绝缺项。提供私有报告导入、退役与旧会话绑定命令。 | **IMPLEMENTED。** 本机 macOS arm64、PostgreSQL 17.11、HTTPS/JWT、受控 Hermes 和隐藏 Electron 回归通过。覆盖版本及报告错配、未知能力、跨账号访问、策略漏传、附件、强停止、草稿保留和幂等重试。[开发记录](../operations/m401-runtime-catalog-2026-12-20.json) | M4-02 OpenClaw。按 M0 结论接入原生 Gateway，隔离身份与权限，映射会话、事件、审批、恢复、取消、文件和用量。M3-02 跨类型传递随 M4 继续。 |

| 2026-12-20 | M4-02 / OpenClaw 专用 Gateway 指令与续聊 | 工作台和任务中心按个人部署区分 OpenClaw 与 Hermes。预绑定 OpenClaw 通过独立 mTLS 路径、设备密钥和原生会话收发指令，记录文字增量、取消、文件和单轮用量。提供受限容器启动入口，未支持的强制审批、澄清与强停止在提交前拒绝。 | **IN_PROGRESS。** 本机 macOS arm64、PostgreSQL 17.11、HTTPS/JWT、pg-boss、mTLS 及受控 Gateway 完成两轮指令，核对同一原生会话、任务、独立用量和跨账号拒绝。[开发记录](../operations/m402-openclaw-gateway-2026-12-20.json) | M4-02 OpenClaw 原生工具事件、审批与断线后终态协调，补齐专用部署和授权。M3-02 跨类型传递随 M4 继续。 |

| 2026-12-20 | M4-02 / OpenClaw 工具进度与文件审批 | OpenClaw 的读写工具进度与文字增量按顺序持久化，过滤原始参数和结果。专用审批部署通过原生插件接入工具审批收件箱，支持单次允许、拒绝、回执和文件摘要复核。普通部署继续拒绝要求审批的任务。 | **IN_PROGRESS。** 本机 macOS arm64、PostgreSQL 17.11、HTTPS/JWT、pg-boss、mTLS 和受控 Gateway，两种部署各两轮，确认工具事件、跨项目拒绝、摘要错配、决定幂等和两次 received 回执。[开发记录](../operations/m402-openclaw-approval-2026-12-20.json) | M4-02 OpenClaw 断线及重启后的缺失终态协调、专用部署与授权。M3-02 跨类型传递随 M4 继续。 |

| 2026-12-20 | M4-02 / OpenClaw 启动与最终回执丢失后的任务恢复 | 连接器用原设备、物理会话、任务 ID 和输入回执核对不确定的下发，用 agent.wait 和原生历史核对最终回复或失败。相同指令按轮次区分，已保存的事件可回读，缺口保留截断标记。无可靠证据时保持协调中，不重发指令、不解除写入互斥。 | **IN_PROGRESS。** 本机 macOS arm64 类型检查、22 项连接器回归和 PostgreSQL 17.11 工作台集成通过。Gateway 使用受控协议替身，未调用模型。[开发记录](../operations/m402-openclaw-recovery-2026-12-20.json) | M4-02 OpenClaw 专用部署与设备授权。M3-02 跨类型传递随 M4 继续。 |

| 2026-12-20 | M4-02 / OpenClaw 专用部署、设备授权与 Worker 注册 | 新增专用部署准备与发布命令。禁外网的临时容器执行原生设备握手，宿主连接器留存独立私钥，按普通或审批配置核对最小权限。执行容器固定镜像、设备、工作区、挂载、网络与模型配置，Worker 通过双向 TLS 比对绑定后才注册。修复 Hermes 精简工作区因共享事件校验依赖缺失而无法启动的问题。 | **IMPLEMENTED。** 本机 macOS arm64、Node 24.22.1 类型检查、35 项定向回归与 Hermes 工作区源码包入口检查通过。Docker 与原生 Gateway 由受控替身提供，未调用模型。[开发记录](../operations/m402-openclaw-provision-2026-12-20.json) | M4-03 OpenCode Server 原生会话、认证、指令下发与工作台回复。M3-02 跨类型传递随 M4 继续。 |

| 2026-12-20 | M4-03 / OpenCode 原生指令与同会话追问 | 专用部署取得原生会话并绑定工作台目标。客户端可选择 OpenCode，向同一会话连续发送指令，查看回复、任务和用量。适配器持久化消息标识，按原生输入核对丢失回执，拒绝实际模型不符的回复。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1、PostgreSQL 17.11 受控开发回归通过。HTTPS 工作台经队列和 mTLS 向模拟 OpenCode 连发同文两轮，核对会话、回复、用量和权限。[开发记录](../operations/m403-opencode-conversation-2026-12-20.json) | M4-03 OpenCode 原生权限审批、事件和工作区文件，补齐鉴权与模型不符的客户端反馈。M3-02 跨类型传递随 M4 继续。 |

| 2026-12-20 | M4-03 / OpenCode 文件审批、产物与工具事件 | 选用审批配置的部署可接收快照附件。工作台按本轮写入请求允许一次或拒绝，停机后按批准的文件名和内容摘要发布产物。原生消息历史生成可续读的文本增量和工具开始、结束事件。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1、PostgreSQL 17.11 受控开发回归通过。工作台上传并核对两轮附件，拒绝后零文件，允许后下载原文，跨项目审批和下载返回 403，摘要不符返回 410。[开发记录](../operations/m403-opencode-output-2026-12-20.json) | M4-03 鉴权失败、模型不符和文件越界的客户端诊断，覆盖实时反馈和历史恢复。M3-02 跨类型传递随 M4 继续。 |

| 2026-12-20 | M4-03 / OpenCode 执行失败提示与历史恢复 | 客户端区分 Server 拒绝、模型凭据失败、实际模型不符及文件越界。工作台保留分类，拒绝的结果不发布。仅在执行端确认撤销后释放未启动任务，回执不明时继续核对。 | **IMPLEMENTED。** 本机 macOS arm64、Node 24、PostgreSQL 17 开发回归通过，使用受控 OpenCode 服务，未调用真实模型。[开发记录](../operations/m403-opencode-diagnostics-2026-12-20.json) | M4-04 Octop 完整服务适配器，先接通用户、专家与模型映射及原生会话指令，区分底层 Harness 和 ACP 委派。M3-02 跨类型传递随 M4 继续。 |

| 2026-12-20 | M4-04 / Octop 完整服务身份绑定和同线程文本指令 | 服务客户端核对专用用户、专家归属和模型，向绑定线程发送指令并从历史读取对应回复，区分完整服务、SDK 与 ACP 委派的实验身份和能力限制。尚未接入桌面调度。 | **IN_PROGRESS。** macOS arm64、Node 24 类型检查和 8 项受控回归通过，未运行真实模型。[开发记录](../operations/m404-octop-service-2026-12-20.json) | M4-04 Octop 持久化下发、停止和恢复，接入 Runner 与工作台。M3-02 跨类型传递随 M4 继续。 |

| 2026-12-20 | M4-04 / Octop 工作台、持久化指令和专用 Runner | 桌面和控制面识别 Octop 目标，Worker 通过 mTLS 向绑定专家的同一线程下发指令，记录回复、任务历史和停止状态。执行端持久化每次尝试与模型确认，断线不重发。新增专用容器准备、配置核对、发布入口及数据库迁移 059。 | **IN_PROGRESS。** macOS arm64、Node 24、PostgreSQL 17 受控工作台回归通过，覆盖同线程两轮、取消、模型不符、未授权读取与未开放能力拒绝。[开发记录](../operations/m404-octop-workbench-2026-12-20.json) | M4-04 Octop 原生文件、审批和重启边界，分开记录完整服务与委派的模型用量和费用。M3-02 跨类型传递随 M4 继续。 |

| 2026-12-20 | M4-04 / Octop 工作台文件与原生审批 | 专用 Octop 目标可在新建时开启文件审批。通过工作台上传输入快照、审核单个新文件、拒绝或批准后续聊，按历史与实际字节核准下载。连接器重开核对原生待办，回执丢失不重发。默认文本部署不启用写入。 | **IN_PROGRESS。** TypeScript、21 项 Octop 定向检查、9 项共用部署回归及本机 PostgreSQL 17 工作台集成通过。[开发记录](../operations/m404-octop-output-2026-12-20.json) | M4-04 Octop 完整服务与委派的模型用量和费用分层归因。M3-02 跨类型文件传递随 M4 继续。 |

| 2026-12-20 | M4-04 / Octop 完整服务用量和实验费用分层 | 已实现，待集中验收。工作台「本次用量」区分 Octop 完整服务来源，按本轮助手消息核对模型调用并去重，跨审批和重开保留计量。底层 SDK 与 ACP 实验身份独立，离线按外层和内层分别核对请求、会话、工具、用量及可选账单行。完整服务委派仍不开放。 | **IMPLEMENTED。** TypeScript、357 个契约样例、24 项适配器检查、13 项桌面用量测试、4 项委派归因测试和本机 PostgreSQL 17 工作台回归通过。[开发记录](../operations/m404-octop-usage-2026-12-20.json) | M3-02 跨 Harness 交接。复用会话分支，传递选定的指令、摘要和输入，明确来源、目标与独立原生身份。后续进入 M4-05 版本配置及扩展。 |

| 2026-12-20 | M3-02 / 工作台跨 Harness 交接与首次下发 | 从已结束的运行选择其他 Harness，带入可编辑摘要、原指令和选定文件。受管部署分配独立分支，专用部署明确预留未使用的独立会话。重新登录可恢复交接，首次发送核对来源，续聊不自动附带文件。 | **IMPLEMENTED。** 控制面和桌面类型检查、360 个契约样例、29 项桌面工作台测试、Electron 界面回归及本机 PostgreSQL 17 受控接口集成通过。[开发记录](../operations/m302-cross-harness-2026-12-20.json) | M4-05 配置中心。复用已有版本化部署配置，补齐模型、技能、MCP、工具、审批、记忆、授权、验证与发布弃用流程。 |

| 2026-12-21 | M4-05 / 配置发布历史与按部署弃用组合 | 部署管理员在配置中心查看发布人、时间、不可变快照和相对当前配置的差异，确认后永久弃用本部署被替换的组合。当前发布与草稿受保护。模板重新同步保留弃用记录，旧运行、执行绑定与其他部署不变。 | **IN_PROGRESS。** macOS arm64 本机控制面和桌面类型检查、364 个契约样例、8 项项目部署测试、Electron 界面回归及 PostgreSQL 17 受控 HTTPS 集成通过。[开发记录](../operations/m405-configuration-history-2026-12-21.json) | M4-05 模型连通性与发布前验证。随后补齐技能、MCP、工具、审批、记忆配置以及授权和执行挂载。 |

| 2026-12-21 | M4-05 / 草稿模型连通性与发布前验证 | 管理员在桌面端主动测试保存的模型草稿。专用准备服务或 VM 模型网关按获准引用发起一次固定短请求，工作台显示等待、成功、错误分类和有效期。发布时核对最新检查、配置版本、主机授权、平台代次和运行时能力。 | **IN_PROGRESS。** macOS arm64 本机控制面和桌面类型检查、366 个契约样例、9 项部署管理测试、Electron 界面和 PostgreSQL 17 受控 HTTPS 集成通过。[开发记录](../operations/m405-draft-model-check-2026-12-21.json) | M4-05 工具与审批的版本化配置和执行限制。后续接入技能、记忆、MCP 安装验证、OAuth 授权范围和受控挂载。 |

| 2026-12-21 | M4-05 / Hermes 工具权限与产物审批按版本生效 | 管理员在项目部署管理中选择已批准的读取输入、发起澄清和产物写入组合，可对比历史变更。发布检查必需能力与版本证据，客户端标明禁用项。专用实例和 VM 按快照校验只读策略及 v2 摘要，Hermes 分别限制工具发现和实际调用，产物写入仅允许禁用或逐次审批。旧组合保留 v1 摘要。 | **IN_PROGRESS。** 本机 PostgreSQL 17.11、HTTPS/JWT、mTLS、受控原生服务回归通过，覆盖策略冲突拒发、禁用能力提示、摘要和文件能力重报。[开发记录](../operations/m405-tool-policy-2026-12-21.json) | M4-05 技能的版本选择、安装验证和受控加载。后续接入记忆、MCP 依赖、OAuth 授权范围和受控挂载。 |

| 2026-12-21 | M4-05 / 项目技能安装、版本选择与 Hermes 指令预加载 | 运维人员安装已审核的单文件 SKILL.md，按项目、名称、版本及摘要固定正文。部署管理员选择已批准的组合，查看技能版本、顺序与摘要。发布检查授权和版本，专用实例与 VM 领取后校验内容，Hermes 通过每轮系统提示加载技能，工具权限独立生效。 | **IN_PROGRESS。** 本机 PostgreSQL 17.11、HTTPS/JWT、mTLS 受控回归通过，覆盖跨项目拒绝、摘要不符、重复安装、同版本替换拒绝、模板及部署单独授权、准备领取和升级后历史保留。[开发记录](../operations/m405-pinned-skills-2026-12-21.json) | M4-05 记忆策略的版本选择、执行隔离与恢复。后续推进 MCP 依赖、安装验证、OAuth 授权范围和受控挂载。 |

| 2026-12-21 | M4-05 / 工作区记忆策略、隔离与重启恢复 | 部署管理员可关闭记忆或仅在当前工作区保留笔记，配置历史展示变更。发布和下发时核对工作区记忆能力证据，桌面提示当前记忆范围。受管 Hermes 可按需读取、更新或清空 4 KiB 笔记，绑定组织、项目、成员、工作区和部署修订。保留安全模式、工具步数授权和原生会话历史，旧组合不自动授权。 | **IN_PROGRESS。** 本机 PostgreSQL 17.11、HTTPS/JWT、mTLS 受控回归通过，覆盖能力缺证拒发、禁用策略与部署要求冲突、版本切换和会话必需能力。[开发记录](../operations/m405-workspace-memory-2026-12-21.json) | M4-05 MCP 服务版本、依赖与 Secret 引用的安装验证和受控挂载，随后接入 OAuth 授权范围与撤销。 |

| 2026-12-21 | M4-05 / 项目 MCP 安装、验证、撤销与桌面目录 | 服务端操作员预览远程 MCP 服务，核对服务版本、工具定义、技能依赖和凭据引用后安装或撤销。部署管理员从桌面项目部署管理查看安装目录、工具摘要、依赖、Secret 版本和撤销时间。安装记录独立于执行授权，不自动挂载工具。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1，本机 PostgreSQL 17.11 与 HTTPS/JWT 受控回归通过，覆盖项目权限、跨项目依赖拒绝、版本轮换、分页、撤销和禁止重新激活。[开发记录](../operations/m405-mcp-installations-2026-12-21.json) | M4-05 将已验证的 MCP 工具和依赖绑定到部署修订，在受管 Hermes 中按当前 Run 授权挂载、调用并检查撤销，随后接入 OAuth 授权范围。 |

| 2026-12-21 | M4-05 / 受管 Hermes VM 的 MCP 修订绑定与调用 | 管理员可选择固定一至四份 MCP 安装清单的配置组合，桌面在发布和下发前展示服务、工具和授权范围。受管 Hermes VM 通过宿主网关查询和调用已授权工具，网关按 Run 和 Attempt 校验凭据、租约、撤销、工具定义和预算，授权记录保留安装 ID、动作与工具名。旧修订不自动授权。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1，本机 PostgreSQL 17.11、HTTPS/JWT、mTLS 受控回归通过。验证发布新修订、旧 Run 仍引用原配置、执行端重算摘要、授权记录、重复计步拒绝、越权及撤销拒绝。[开发记录](../operations/m405-mcp-bindings-2026-12-21.json) | M4-05 MCP 个人 OAuth 授权范围、凭据续期和撤销，按当前成员与部署修订限制工具调用。 |

| 2026-12-21 | M4-05 / MCP 成员授权范围、提交检查及网关续期 | 安装目录区分项目凭据与个人 OAuth。下发前可见当前成员的授权范围与缺口，缺授权时服务端拒绝创建任务。每个 Run 固定授权引用，网关检查项目、成员、部署修订和安装，按版本续期，拒绝回退到服务凭据。撤销已在数据库生效，成员操作入口仍在开发。 | **IN_PROGRESS。** 本地 PostgreSQL 17.11 + HTTPS 验证未授权提交返回 422 且未写入 Run、跨成员及跨项目拒绝、撤销后旧任务不能使用新授权。[开发记录](../operations/m405-mcp-member-grants-2026-12-21.json) | M4-05 从下发指令区域发起 MCP 个人 OAuth 授权，接通浏览器 PKCE、回调绑定、撤销与凭据清理，刷新后保留原指令和附件。 |

| 2026-12-21 | M4-05 / 从会话授权和撤销 MCP 工具 | 客户端从指令区打开个人 OAuth 授权，主进程校验系统浏览器回调。控制面一次性交换票据并绑定成员、会话与部署修订。刷新保留指令和附件，授权后须主动下发。个人撤销、收回提交权限和撤销安装会阻止新调用并安排凭据清理。 | **IMPLEMENTED。** macOS arm64、Node 24 开发检查通过。396 个契约样例、控制面与桌面和网关类型检查、10 项桌面管理测试、3 项回环与能力测试、22 项网关测试和隔离 Electron 交互通过。[开发记录](../operations/m405-mcp-consent-2026-12-21.json) | M4-06 部署生命周期。对照既有部署管理、暂停接单与排空能力，补齐外部连接和托管部署区分、状态核对及操作权限，再接入升级、兼容迁移和回退。 |

| 2026-12-21 | M4-06 / 外部连接、托管权限与排空状态 | 运维可将已授权的单成员专用连接固定到外部发行版本。桌面「项目部署管理」区分外部连接与托管部署，展示就绪目标、活动任务和未释放执行，暂停接单后两项均归零才显示已排空。外部连接只管理平台接单，配置与实例准备在服务端拒绝。 | **IN_PROGRESS。** macOS arm64 上契约 401 例、三包类型、桌面 11 例、隔离 Electron 及 PostgreSQL 17.11 + HTTPS 回归通过。[开发记录](../operations/m406-deployment-lifecycle-2026-12-21.json) | M4-06 托管部署升级与回退。复用已发布配置和实例准备流程，将版本固定、排空、旧会话归属及数据兼容检查落实到持久作业和桌面操作。 |

| 2026-12-21 | M4-06 / 托管版本切换与历史配置回退 | 桌面可从已保存草稿启动切换、查看作业、发布前取消、从历史组合生成回退草稿。控制面持久保存作业并暂停接单，锁定配置、等待排空、复核模型与权限，再生成新修订并按成员排队准备实例。所有适用成员就绪才允许完成，之后由管理员明确恢复接单。发行包、适配器或镜像改变时缺少匹配的数据核对记录会阻止发布。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1 下 405 项契约、三包类型、12 项桌面管理测试、隔离 Electron 与 PostgreSQL 17.11 HTTPS 集成回归通过。[开发记录](../operations/m406-managed-rollouts-2026-12-21.json) | M4-06 跨版本数据兼容与失败恢复。接入与来源版本、目标摘要和平台代次匹配的备份、迁移和回退恢复流程，补齐发布后实例准备失败时的恢复操作。 |

| 2026-12-21 | M4-06 / 发布后实例未就绪时回退 | 管理员在桌面核对失败作业与两端版本后可以创建回退作业。服务端保持暂停接单并锁定原配置，拒绝迟到绑定。回退草稿通过模型复核后按新修订准备成员实例。发布前取消回退会用新作业编号恢复准备，旧命令不能推进它。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1 下 410 项契约、三包类型、13 项桌面管理测试、隔离 Electron 与 PostgreSQL 17.11 HTTPS 集成回归通过。[开发记录](../operations/m406-preparation-recovery-2026-12-21.json) | M4-06 跨版本数据兼容。接入与两端版本、目标摘要和平台代次绑定的运维检查，以及不兼容数据的备份、迁移和回退流程。 |

| 2026-12-21 | M4-06 / 同格式跨版本核验与发布 | 运维可读取托管作业的核验范围，导入双向兼容报告。控制面绑定两端有效发行登记、平台代次和配置摘要，禁止项目管理员自行放行，换登记后旧报告失效。 | **IN_PROGRESS。** 本机控制面类型检查和 PostgreSQL 17.11、HTTPS、JWT、mTLS 接口回归通过。[开发记录](../operations/m406-rollout-compatibility-2026-12-21.json) | M4-06 不同格式的备份、迁移与恢复。按受管运行数据的实际归属绑定源版本、备份和目标，失败时保持暂停接单。 |

| 2026-12-21 | M4-06 / 受管工作区备份清单与离线副本恢复 | 运维可按待核验作业读取当前源修订的会话、工作区和实例清单，备份已有的应用一致性导出并恢复到独立目录。复制前后核对作业清单，逐文件读回验摘要，保留旧工作区。 | **IN_PROGRESS。** 本机控制面类型检查、PostgreSQL 17.11 接口回归、运维入口语法和三组文件测试通过。[开发记录](../operations/m406-rollout-backup-2026-12-21.json) | M4-06 受管原生数据导出、格式迁移与实例恢复。接通受管实例的停写核对与原生导出，绑定备份和目标版本，失败时保持暂停接单。 |

| 2026-12-21 | M4-06 / 专用 Hermes 停写导出和隔离恢复 | 专用主机可按待核验作业清单核对原始实例与卷，锁定两份执行记录，检查停止回执和容器状态，导出 HOME 和工作区。运维可核验备份后在新目录恢复原生文件，原实例保持不变。 | **IN_PROGRESS。** 本机 Node 24 类型检查、16 项连接器与工作区测试、补充的 5 项解包和停写回归及 2 项 Python 归档测试通过。两组 Node 测试部分重叠。[开发记录](../operations/m406-native-export-2026-12-21.json) | M4-06 原生数据迁移与实例恢复。绑定不同格式的转换、匹配备份与准备作业，补齐 VM 数据导出，保留旧会话和失败时的暂停接单。 |

| 2026-12-21 | M4-06 / 专用 Hermes 升级迁移和匹配备份回退 | 控制面按作业、两端发行与修订核对备份和运维报告，准备服务按成员在新工作区执行已核验的 HOME 布局迁移或恢复对应旧版本的原始备份。缺少匹配回执不能绑定，旧工作区保留，完成后仍暂停接单。 | **IN_PROGRESS。** 本机控制面类型检查、5 项专用主机与文件回归、PostgreSQL 17.11 / HTTPS / JWT / mTLS 接口回归通过。[开发记录](../operations/m406-dedicated-transfer-2026-12-21.json) | M4-06 受管 VM 的原生导出、迁移和实例恢复。沿用作业与成员归属、匹配备份和停写限制，确保旧磁盘不被覆盖。 |

| 2026-12-21 | M4-06 / 受管 VM 的跨版本迁移与备份恢复 | 受管 Hermes VM 可在排空后核对成员、槽位和停机回执，离线导出 HOME 和工作区。升级和回退仅写新基础盘克隆，逐文件回读并按作业核对恢复回执，保留旧盘。 | **IMPLEMENTED。** 本机控制面类型、PostgreSQL 17.11 绑定、Node 主机与 SQLite 恢复、Python 文件复制和离线导出回归通过。[开发记录](../operations/m406-vm-transfer-2026-12-21.json) | M4-07 多集成准入。统一正式目标、Octop 与预览项的契约和故障回归、能力报告与发布兼容矩阵，分开记录开发检查与真实准入。 |

| 2026-12-21 | M4-07 / 四种适配器统一结果检查与发布兼容矩阵 | Hermes、OpenClaw、OpenCode、Octop 共用成员视角的任务、原生会话、事件和历史检查。提供只读复查入口、审批与故障回归 CI 和按在册版本核对原生证据的发布矩阵。预览、委派和受控测试不计正式数量。 | **IMPLEMENTED。** macOS arm64 Node 24.22.1 类型检查、四种适配器与共享故障回归、受控 HTTPS/PG 17.11 工作台集成、矩阵与复查工具测试通过。[开发记录](../operations/m407-runtime-matrix-2026-12-21.json) | M5-01 单任务对比配置。从已发布配置选择候选，冻结输入、环境、记忆、预算、模型和权限，明确标记原生与委派组合并阻止不兼容对比。 |

| 2026-12-21 | M5-01 / 单任务对比配置 | 工作台复用指令和附件，预检同项目 2–16 个已发布候选，区分原生与委派组合。固定条件不一致时阻止保存，可明确选择完整配置组合。冻结模型、权限、预算、环境、初始空记忆与文件快照，按项目回看。保存不启动运行。 | **IMPLEMENTED。** macOS arm64、Node 24.22.1 类型检查、契约、44 项工作台与附件回归、隔离 Electron 控件和本机 PostgreSQL 17.11 与 HTTPS 集成通过。[开发记录](../operations/m501-comparison-2026-12-21.json) | M5-02 对比执行隔离。复用 Run/Attempt 为每个候选安排独立工作区，限制总并发和预算，支持单候选取消、失败隔离与状态恢复。 |

| 2026-12-21 | M5-02 / 候选独立工作区分配 | 受管部署申请新会话、工作区与运行实例。预绑定部署可登记独立的一次性实例，按已保存候选的发布版本、模型配置和成员资格独占分配。普通指令不能直接占用对比会话。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1 类型检查和本机 PostgreSQL 17.11 与 HTTPS 回归通过。[开发记录](../operations/m502-workspaces-2026-12-21.json) | M5-02 对比执行隔离。把候选工作区接入 Run/Attempt，限制总并发和预算，支持单候选取消、失败隔离与状态恢复。 |

| 2026-12-21 | M5-02 / 对比执行、取消与状态恢复 | 客户端可启动保存的对比、逐项取消并从项目历史恢复进度。控制面持久排队，按并发数分配独立工作区，复用 Run 事务、组织和项目预算、计费版本及停止机制。单项失败不撤销其余运行。 | **IMPLEMENTED。** macOS arm64、Node 24.22.1 类型检查、419 项契约样例、44 项工作台与附件测试、隔离 Electron 控件、本机 PostgreSQL 17.11 和 HTTPS 回归通过。[开发记录](../operations/m502-dispatch-2026-12-21.json) | M5-03 对比工作台。并排查看回复、工具过程、状态、产物和错误，核对运行身份与输入，从断线恢复并进入各原始运行。 |

| 2026-12-21 | M5-03 / 对比工作台 | 工作台新增独立的对比记录入口。项目成员可并排查看候选的状态、回复、工具、产物与错误，核对实际指令、附件和版本，进入各原始运行翻看事件。断线重读同一对比，单条运行缺失时保留其余结果。 | **IMPLEMENTED。** macOS arm64、Node 24.22.1 控制面和桌面类型检查、423 项契约样例、44 项桌面工作台和附件测试、隔离 Electron 控件及本机 PostgreSQL 17.11 和 HTTPS 回归通过。[开发记录](../operations/m503-results-2026-12-21.json) | M5-04 指标与人工选择。展示分段耗时、工具与人工干预、模型和环境费用精度，保存有任务范围的选择与理由。 |

| 2026-12-21 | M5-04 / 指标与人工选择 | 对比工作台按候选展示等待、启动、执行、工具事件、人工决定与回答、模型和环境用量。已对账金额优先，估算保留单价版本，未知金额不填零。项目提交者能按适用任务追加标注和选择理由，项目读者能回看历史，项目默认配置保持不变。 | **IMPLEMENTED。** macOS arm64、Node 24.22.1 两端类型检查、430 项契约样例、44 项桌面工作台与附件测试、隔离 Electron 控件和本机 PostgreSQL 17.11 HTTPS 回归通过。[开发记录](../operations/m504-measurements-2026-12-21.json) | M5-05 复用与重跑。发布项目预设，复制对比或明确创建新执行，关联来源和新 ID，按权限导出可追溯结果并排除凭据。 |

| 2026-12-21 | M5-05 / 预设、复制、重跑与导出 | 项目维护者可从候选发布版本化预设，操作员用个人部署与输入引用指定版本，预览并保存副本或确认按原快照重跑。新对比保留来源，重复提交使用同一回执。项目读者可导出带运行身份、内容哈希和计量信息的 JSON 摘要，服务端记录签发。 | **IMPLEMENTED。** macOS arm64、Node 24.22.1 两端类型检查、437 项契约样例、44 项工作台与附件测试、隔离 Electron 控件、本机 PostgreSQL 17.11 HTTPS 回归通过。[开发记录](../operations/m505-reuse-2026-12-21.json) | M5-06 对比纵向验收准备。对接 M6 公共清单与执行接口，准备通用文件、代码与人工审批三类可执行用例，实装验证留至集中验收。 |

| 2026-12-21 | M5-06 / 对比纵向验收准备 | 单任务对比已使用供 M6 复用的执行清单和 Run 准入入口，入队前复核附件、指令摘要、平台代次和必需能力。提供文件、代码、人工审批三类原创任务、草稿生成和导出身份核对工具。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1 控制面类型检查与本机 PostgreSQL 17.11 HTTPS 受控回归通过。三份草稿和合成摘要核对通过，重复 Run 身份被拒绝。[开发记录](../operations/m506-execution-2026-12-21.json) | M6-01 任务集。实现版本化任务集导入、输入和评分契约校验、许可及保密标记、样本预览、项目发布权限和初始 20 项获准任务。 |

| 2026-12-21 | M6-01 / 任务集导入与版本管理 | 客户端「批量评测 · 任务集」已接入项目目录、JSON 导入、样本切换、许可与保密确认、版本发布和历史回读。内置 20 个项目原创 MIT 任务，含 5 个带附件任务。相同内容复用旧版，同名变更新增版本，保密样本仅维护者可见。 | **IMPLEMENTED。** macOS arm64、Node 24.22.1 两端类型检查、446 个契约样例、45 项桌面工作台及附件测试、隔离 Electron 控件、本机 PostgreSQL 17.11 HTTPS 回归通过。[开发记录](../operations/m601-datasets-2026-12-21.json) | M6-02 清单与矩阵。固定任务集版本、候选、策略、评分与重复次数，预估资源和费用，预检不兼容项，确认后持久化不可变实验与全部计划 Trial。 |

| 2026-12-21 | M6-02 / 实验清单与试验矩阵 | 客户端可选择已发布任务集、候选、重复次数、实验用途、审批要求、并发及预算，逐项预检并确认保存。控制面按冻结版本、能力、输入和评分摘要复核，同一事务写入清单及全部试验坐标。不兼容项保留原因，项目读者可回读。 | **IMPLEMENTED。** macOS arm64、Node 24.22.1 两端类型检查、456 个契约样例、46 项工作台和附件测试、隔离 Electron 控件、本机 PostgreSQL 17.11 HTTPS 回归通过。[开发记录](../operations/m602-experiments-2026-12-21.json) | M6-03 调度与预算。接入实验启动、Trial 准入及 Run/Attempt、并发和预算账本、暂停取消、重试与重启核对，保持原始分母和执行身份。 |

| 2026-12-21 | M6-03 / 实验执行与控制 | 客户端可启动、暂停派发、恢复、取消及回读每项试验。控制面保留不兼容项，复核清单与输入摘要，复用文件快照、独立工作区、Run 队列和预算预留。重复命令回读现状，已受理 Run 停止前仍占并发。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1 两端类型检查、461 个契约样例、46 项工作台与附件测试、隔离 Electron 控件和 PostgreSQL 17.11 HTTPS 回归通过。[开发记录](../operations/m603-dispatch-2026-12-21.json) | M6-03 调度与预算。补齐 Provider 并发、组织与项目间公平派发、受限原因反馈，再接同一 Run 的 Attempt 重试和重启核对、累计预算和评分费用。 |

| 2026-12-21 | M6-03 / 跨项目公平派发与模型服务商并发 | 实验在组织、项目和实验之间按最近派发时间轮转。管理员可将多个端点绑定到同一服务商额度，为交互运行保留容量。运行准入在共享预算事务中复核，直到预留终结才释放。客户端按等待原因汇总并筛选受限试验。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1 两端类型和部署脚本语法检查、隔离 Electron 控件与 PostgreSQL 17.11 HTTPS 路由回归通过。[开发记录](../operations/m603-capacity-2026-12-21.json) | M6-03 调度与预算。接入同一 Run 的多 Attempt 安全重试与重启核对，保留首次结果、累计预算和用量，未确认停止前禁止二次执行。继续核对环境、重试及评分费用。 |

| 2026-12-21 | M6-03 / 试验未下发时的安全重试 | 批测清单可选择远程 Runner 在确认未下发时重试一次，默认关闭。受理后的同一 Run 保留预算与网关计数，旧分配关闭后原子创建新 Attempt。桌面可筛选已重试项，查看首次原因、占用时间及两次标识。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1，契约 465 个样例、控制面与桌面类型检查、46 项工作台测试和 Electron 模拟界面回归通过。[开发记录](../operations/m603-retry-2026-12-21.json) | M6-03 实验用量与预算对账。按原 Trial 汇总全部 Attempt 的环境与模型用量、预留、待结、账单及更正，桌面分清未知与零费用。评分费用与 M6-05 独立评分记录联动。 |

| 2026-12-21 | M6-03 / 实验执行用量和账单对账 | 桌面实验作者可按原计划分页查看每项试验、首次及重试的模型和环境用量。整份实验只累计当前有效账单，单列更正前金额、预算占用、待结预留、分币种估算和缺失用量，超过上限时提示。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1，控制面和桌面类型检查、471 个契约样例、46 项工作台测试、Electron 模拟界面的零值与未知、更正及翻页检查通过。[开发记录](../operations/m603-usage-2026-12-21.json) | M6-04 执行器接入。用同一小任务集核对 Harbor 和 AgentCompass 的原生 Adapter、轨迹和结果交换，按实现依赖选一套接入。平台继续持有 Trial、Attempt 和预算，标明转换，禁止执行器隐式重试。三种正式 Harness 实装联调留至集中验收。 |

| 2026-12-21 | M6-04 / 主执行器选型与单次原生调用 | 同题对照后选用 Harbor 0.30.0。控制面与独立进程校验冻结输入、执行身份、原文、终态和 ATIF 事件引用。AgentCompass 只保留开发对照。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1、CPython 3.12.13 下两套库各答对 3/3 道离线文件题，模拟回执丢失均仅一次下发。控制面类型检查和 8 项进程边界检查通过。[开发记录](../operations/m604-harbor-2026-12-21.json) | M6-04 批测派发与结果持久化。接通受管 VM 和专用部署，启动权、预算与重试继续归平台，重启只核对已有执行。 |

| 2026-12-21 | M6-04 / 批测派发与结果持久化 | 已实现，待集中验收。迁移 090 将 Harbor 单次授权接到受管 Runner 和专用 Worker。平台持有预算与重试权，原生 Attempt 保留原文和事件，终态回执按身份和输出摘要核对，丢失后仅恢复观察。 | **IMPLEMENTED。** macOS arm64、Node 24.22.1、CPython 3.12.13、Harbor 0.30.0、临时 PostgreSQL 17.11 下控制面类型检查、8 项进程检查、受控路由集成通过。受管 Runner 输出摘要与原文一致，专用部署模拟观察租约失效后确认取消回执，1 个 Attempt、0 次重发。[开发记录](../operations/m604-dispatch-2026-12-21.json) | M6-05 独立评分。以 M6-04 确认的 Attempt 和只读产物为输入，建立独立评分身份、冻结评分材料和评分结果，打通隔离评分与费用归属，保留客观失败、评分异常及人审证据。 |

| 2026-12-21 | M6-05 / 内置评分与专用 Runner 接口 | 新实验固定文本与文件摘要评分版本。已确认成功的 Harbor 回执生成独立评分身份。专用 Runner 通过 mTLS 领取一次性资源、读取冻结材料与指定产物，提交绑定停机证明的报告。任务失败与评分器异常分开保存，重放保留原结果。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1、CPython 3.12.13、临时 PostgreSQL 17.11。控制面类型检查、480 个契约样例、15 个生命周期用例与受控工作台回归通过。[开发记录](../operations/m605-verification-2026-12-21.json) | M6-05 评分 VM 执行链路。接通专用资源配置、Runner 领取、无网络评分 VM、只读产物交付、停机回收和失败恢复。 |

| 2026-12-21 | M6-05 / 无网评分 VM 执行与停机恢复 | 独立评分 Supervisor 使用既有 Broker 和一次性无网 VM 模板，按冻结清单领取任务，经认证串口流式交付只读材料和文件。启动意图落盘后中断只撤销与结算，过期票据保留原截止时间用于核对。补齐镜像准备、专用资源登记和停机回执恢复。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1、CPython 3.12.13 和临时 PostgreSQL 17.11。控制面类型检查、16 项 Supervisor 用例、4 项模板及套接字用例和工作台 mTLS 回归通过。[开发记录](../operations/m605-grading-vm-2026-12-21.json) | M6-05 专项评分。接通版本化评分规则导入与实验固定，先交付文件与办公结构评分和证据，再推进代码测试、浏览器目标状态、Judge 与人审、费用归属。 |

| 2026-12-21 | M6-05 / 文件与办公文档结构评分 | 任务集可导入 CSV、Excel、Word、PowerPoint 四类规则并固定程序版本和规则摘要。专用评分程序读取最终执行发布的指定文件。实验页可筛选未通过和异常，按顺序查看检查结果及摘要。修复已结束运行清空活动 Attempt 后丢失评分关联的问题。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1、CPython 3.12.13、临时 PostgreSQL 17.11 下，契约、类型、Electron、工作台与评分程序回归通过。[开发记录](../operations/m605-document-scoring-2026-12-21.json) | M6-05 代码测试评分。以独立的受限执行环境运行候选代码，保护隐藏输入与评分程序，回传可复核的逐项结果。随后推进浏览器目标状态、Judge、人审、证据与费用归属。 |

| 2026-12-21 | M6-05 / Python 单文件代码测试评分 | 维护者可导入最多 8 组私有输入与预期输出，新实验固定代码评分程序和规则。专用评分 VM 内每个用例单独启动受限 Python 3.12 进程。实验页按序显示通过、输出不符、运行出错、执行超时和输出超限。隔离启动异常单列。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1、Linux ARM64 CPython 3.12.10 与临时 PostgreSQL 17.11 下，契约、类型、Electron、工作台及合成程序测试通过。[开发记录](../operations/m605-code-scoring-2026-12-21.json) | M6-05 浏览器目标状态评分。固定可信浏览器观测来源和目标规则，独立核对目标状态并在客户端展示逐项结果。随后推进 Judge、人审、证据与费用归属。 |

| 2026-12-21 | M6-05 / 离线浏览器目标状态评分 | 任务集可附上自包含页面和隐藏目标。独立评分程序校验原始附件、动作、规则及程序摘要，在固定版本的真实 Chromium 重放点击、填写和选择，跨脚本环境读取最终页面。实验页展示逐项结果，区分动作无效、控件不可用、目标不符及评分异常。 | **IN_PROGRESS。** macOS arm64、CPython 3.12.13、Headless Shell 156.0.8078.4、Node 24.22.1 及临时 PostgreSQL 17.11 的契约、类型、桌面、评分与数据库开发回归通过。[开发记录](../operations/m605-browser-scoring-2026-12-21.json) | M6-05 模型评审。固定 rubric 和评审模型，独立记录判定、证据与异常，客观失败不得被覆盖。接续抽样人审、证据与费用归属。 |

| 2026-12-21 | M6-05 / 独立模型评审与冲突保留 | 任务集可单独使用模型评审，或在客观评分旁增加模型意见。实验计划固定评审配置、模型、标准摘要和程序版本。发布者可在任务集详情查看标准。专用评分服务向批准的模型请求逐项判定，离线程序校验结果。客户端分开展示两份记录、异常与冲突。已记录供应商返回的用量，未定价时阻止有金额限制的评审实验。 | **IN_PROGRESS。** macOS arm64 上完成控制面与桌面类型检查、513 个契约样例、23 项 Supervisor 测试、7 项槽位检查、临时 PostgreSQL 17.11 和隔离 Electron 回归。[开发记录](../operations/m605-judge-scoring-2026-12-21.json) | M6-05 抽样人审。让授权评审者按试验核对候选输出和评分证据，提交有理由的独立人审记录，保留原始结果。接续证据归档和费用归属。 |

| 2026-12-21 | M6-05 / 抽样人审与独立留痕 | 项目维护者可在实验页指定试验或随机抽取未复核项，查看指令、成功条件、候选回复、评分与模型标准，追加有理由的通过、未通过或无法判断意见。记录按证据摘要、复核人和版本保存，逐页回读。其他读取成员可见次数。客观评分和模型意见保持独立。 | **IN_PROGRESS。** macOS arm64 上完成控制面和桌面类型检查、519 个契约样例、临时 PostgreSQL 17.11 工作台集成、桌面主进程及隔离 Electron 回归。[开发记录](../operations/m605-trial-reviews-2026-12-21.json) | M6-05 评分证据归档。将评分程序与规则版本、输入和产物摘要、判定及核验记录按评分身份归档，授权成员可从对应试验回查，避免暴露隐藏用例。接续 M6-03 评分费用归属。 |

| 2026-12-21 | M6-05 / 评分证据归档与桌面导出 | 停机核验与评分结算同步生成只读归档。桌面实验页支持分别查看和保存客观评分、模型评审的 JSON 证据，关联试验、执行、输入输出摘要、程序与规则版本、判定和停机证明摘要。保存时复核项目权限、试验归属和文件摘要。 | **IN_PROGRESS。** macOS arm64 上控制面和桌面类型检查、524 个契约样例、临时 PostgreSQL 集成、主进程文件读写及隔离 Electron 界面回归通过。[开发记录](../operations/m605-verification-archive-2026-12-21.json) | M6-03 / M6-05 评分费用归属。按独立评分身份联动组织、项目和实验的预留、释放、实际或估算费用与账单对账，费用未知不得记为零。接续 M6-06 结果分析。 |

| 2026-12-21 | M6-03 / M6-05 独立评分费用归属与预算 | 新实验分别预留执行、客观评分与模型评审额度，组织和项目运行配额仍以逻辑 Run 为单位。试验准入同时检查项目与实验金额，按停机及终态证据释放未使用额度，按评分身份导入和更正实际账单。客户端按试验展示模型、环境和待结算金额，并核对执行与评分合计。未定价或用量未知的记录不按零计算。 | **IMPLEMENTED。** macOS arm64 上控制面和桌面类型检查、527 个契约样例、临时 PostgreSQL 集成、pg-boss 队列事务、桌面主进程及隔离 Electron 界面回归通过。[开发记录](../operations/m603-m605-grading-spend-2026-12-21.json) | M6-06 结果分析。按固定试验分母汇总首次与最终结果、有效评分成功率、全部计划交付率、覆盖率、重复波动、人工干预、错误分类、分段耗时与费用，支持从桌面报告逐项追查执行、轨迹、评分和产物。接续 M6-07 重跑与交换。 |

| 2026-12-21 | M6-06 / 实验报告与逐项追溯 | 桌面实验报告按冻结计划展示首次与最终结果、各候选有效评分成功率、全计划交付率、覆盖率、重复波动和费用。可筛选结果并逐项查看首次与重试 Attempt、分段耗时、人工干预、运行轨迹、评分证据、产物与账单。缺失、跳过、取消、状态未知和交付未确认均保留。 | **IMPLEMENTED。** macOS arm64 上控制面和桌面类型检查、532 个契约样例、临时 PostgreSQL 集成、文件核验及统计单测、桌面主进程和隔离 Electron 界面回归通过。[开发记录](../operations/m606-experiment-report-2026-12-21.json) | M6-07 重跑与交换。先实现按权限脱敏导出冻结清单和报告，接续版本复核、关联重跑、历史对比和轨迹交换。 |

| 2026-12-21 | M6-07 / 固定版本重跑、历史对比与脱敏交换 | 实验作者可预检并保存关联原清单的新实验。控制面重新检查冻结条件和当前预算，条件变化时阻止提交。桌面按部署对齐历史结果，单独比较可靠性实验，可导出脱敏清单、报告和终态轨迹。提供 JSON Schema 与离线读取工具。 | **IMPLEMENTED。** macOS arm64 上 539 个契约样例、控制面和桌面类型检查、临时 PostgreSQL 集成、主进程文件回读、隔离 Electron 与离线互操作回归通过。[开发记录](../operations/m607-rerun-exchange-2026-12-21.json) | M6-08 规模验收准备。开发可靠性实验的注入位置与样本标记、独立报告和可执行验收入口。真实 180 项基线、额外故障样本、费用及重跑对账留待集中验收。接续 M7-01 私有安装。 |

| 2026-12-21 | M6-08 / 规模验收准备 | 可靠性实验冻结五类注入位置与试验序号，单独报告观察结果。桌面端可导出终态对账报告。新增[规模验收入口](../../scripts/qualification/evaluation/README.md)，按基线、重跑和故障实验分别复核执行、评分、费用与轨迹。 | **IN_PROGRESS。** macOS arm64 上 550 个契约样例、控制面和桌面类型检查、临时 PostgreSQL、隔离 Electron、主进程导出和离线合成对账回归通过。[开发记录](../operations/m608-scale-qualification-2026-12-21.json) | M7-01 私有安装。交付受支持拓扑的 Compose 安装包、依赖与镜像清单、身份和存储配置校验、离线安装路径及安装、卸载和诊断说明。 |

| 2026-12-21 | M7-01 / 私有节点离线安装与启动配置 | 新增[私有安装入口](../../deploy/private/README.md)，分开组装控制节点和 Runner 安装包，校验来源与归档。控制节点支持客户 S3、独立身份或外部 OIDC、HTTP 发现、HTTPS 工作台和 Runner API 的配置、初始化及停用。执行与评分角色可在注册前检查配置。 | **IN_PROGRESS。** Ubuntu 24.04 amd64 已离线组装并安装 Runner 包。两种身份的配置、Compose 和 systemd 单元检查通过。macOS arm64 安装回归及 18 项 Runner、评分回归通过。[开发记录](../operations/m701-private-linux-install-2026-12-21.json) | M7-01 私有安装。完成控制包的 Harbor 离线依赖与安装检查，交付默认 SeaweedFS、OpenBao 和受控执行节点的配置及离线资源，接续 M7-02 SaaS。 |

| 2026-12-21 | M7-01 / 私有对象存储和 MCP 授权密钥 | [私有控制包](../../deploy/private/README.md)固定 SeaweedFS 与 OpenBao 来源，安装器支持本地建桶、离线保管解封材料、按项目分发独立 API 和网关令牌、检查配置、启停保留卷。保留客户自备 S3 路径。 | **IN_PROGRESS。** Ubuntu 24.04 amd64 隔离容器首次启动及重建后均通过 S3 写读删，重建后 OpenBao 重新解封并读回原值。macOS arm64 和 Linux 各 5 项安装回归通过。[开发记录](../operations/m701-private-data-services-2026-12-21.json) | M7-01 私有安装。交付受控执行节点的配置、离线资源与模型凭据，完成控制包 Harbor 依赖和安装检查，接续 M7-02 SaaS。 |

| 2026-12-21 | M7-01 / 宿主网关按模型路由读取短期授权 | [私有安装器](../../deploy/private/README.md#授权模型网关)可将模型凭据写入初始项目的 OpenBao KV，签发单条路径的只读授权。宿主网关和连通性检查共用凭据读取逻辑，保留原独立令牌文件。 | **IN_PROGRESS。** 控制面类型、凭据配置、4 项受管网关与 5 项安装回归通过。Linux 隔离 OpenBao 与 Node 24.22.1 实测临时授权读取和越权拒绝。[开发记录](../operations/m701-private-model-grants-2026-12-21.json) | M7-01 私有安装。交付受控执行节点的配置与离线资源、跨机凭据投放和自动换发，完成控制包 Harbor 依赖和安装检查，接续 M7-02 SaaS。 |

| 2026-12-21 | M7-01 / 跨机网关绑定与自动换发 | [模型网关](../../deploy/private/README.md#跨机连接和按需签发)在宿主生成独立身份，控制节点按项目和模型路由登记或撤销证书。网关每次访问凭据前自动换取限用一次、最长 60 秒的授权，提供仅转发至回环端口的 SSH 单元生成工具。 | **IN_PROGRESS。** Mac arm64 通过临时 SSH 转发访问 11 服务器 Linux amd64 隔离 OpenBao，两次独立授权读取的摘要均匹配。错误端点、错证书、已用令牌和已撤销绑定被拒绝。[开发记录](../operations/m701-remote-gateway-2026-12-21.json) | M7-01 私有安装。交付受控执行节点的配置与离线资源，完成控制包 Harbor 依赖和安装检查，接续 M7-02 SaaS。 |

| 2026-12-21 | M7-01 / 离线执行镜像交付和安装依赖修复 | [基础镜像工具](../../deploy/private/README.md#离线传递执行和评分基础镜像)按选定摘要传递工作区、普通评分和浏览器评分镜像，校验后写入新的 images 目录。修复离线包遗漏 Ubuntu 签名验证模块导致的槽位脚本启动失败。 | **IN_PROGRESS。** 11 服务器 Ubuntu 24.04 amd64 无网构建选项生成并安装 Runner 包，安装目录 7 项回归、工作区与评分脚本入口、五类评分种子生成通过。已核验普通评分 Noble 镜像签名并完成离线导出、导入和回读。[开发记录](../operations/m701-runner-offline-bases-2026-12-21.json) | M7-01 私有安装。完成受控执行节点的槽位配置、控制包 Harbor 离线依赖和安装检查，接续 M7-02 SaaS。 |

| 2026-12-21 | M7-01 / 托管执行节点槽位配置与首次安装预检 | 从[单份执行计划](../../deploy/private/execution.md)生成预备服务、Runner、各槽位网关配置，隔离角色文件，输出网络定义、systemd 单元和登记文件。安装前按实际服务账号检查配置、绑定和基础盘。 | **IN_PROGRESS。** macOS arm64 上双槽位生成与消费者读取、错误配置拒绝等 3 项通过，既有安装器 7 项回归通过。[开发记录](../operations/m701-managed-execution-2026-12-21.json) | M7-02 SaaS。先实现组织生命周期与独立限流。M7-01 控制包在构建机恢复连接后继续。 |

| 2026-12-21 | M7-02 / 组织访问生命周期及跨副本请求限流 | 新增[管理命令](../../deploy/saas/README.md)和迁移 103，支持登记、激活、调整额度、停用、恢复、退役及历史审计。工作台按服务端组织共享请求额度，文件和事件流复核权限不重复计费。 | **IN_PROGRESS。** macOS arm64 在 PostgreSQL 17.11 上通过 5 项认证检查。两个认证实例对同一组织的 12 个并发请求放行 3 个，拒绝 9 个，另一组织仍可访问。[开发记录](../operations/m702-organization-access-2026-12-21.json) | M7-02 SaaS。补齐多租户入口、服务拓扑、执行网络边界与容量配置，接续 M7-03 备份恢复。 |

| 2026-12-21 | M7-02 / 多组织入口和认证前限流 | [入口生成器](../../deploy/saas/README.md#多组织入口)按独立域名分配 API 后端，验证上游 TLS，按组织与来源限制速率和连接，保留 HTTP 发现、HTTPS 工作台、文件和事件流。 | **IN_PROGRESS。** macOS arm64 使用锁定的 Nginx 镜像在禁网临时容器内通过双组织配置检查。配置边界、错误输入和 nginx -t 共 3 项通过。[开发记录](../operations/m702-saas-edge-2026-12-21.json) | M7-02 SaaS。完成控制、Worker、执行宿主的部署配置与网络边界，检查 N−1 容量和扩缩容，接续 M7-03 备份恢复。 |

| 2026-12-21 | M7-02 / SaaS 独立比较和批测 Worker | [调度服务](../../deploy/saas/README.md#独立调度进程)独立消费比较与实验任务，API 按在线 Worker 状态准入。首次绑定拒绝混合组织，API、Runner API 和 Worker 校验数据库站点。保留私有内嵌模式。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1、PostgreSQL 17.11、Harbor 0.30.0 应用 105 项迁移并启动两个独立 Worker。逐个退出后在线数由 2 降至 1 再降至 0，API 识别有效和过期进程。[开发记录](../operations/m702-saas-dispatch-2026-12-21.json) | M7-02 SaaS。生成隔离服务配置并检查部署的故障域、N−1 容量和扩缩容。接续 M7-03 备份恢复。 |

| 2026-12-21 | M7-02 / 独立部署拓扑、执行网络和故障域容量 | [拓扑工具](../../deploy/saas/fleet.md)分阶段生成入口、API、Runner API、独立调度和分角色执行网络配置。按组织和物理宿主核对资源及 N−1 容量。补齐模型网关的独立 MCP 目录及成员授权投放。 | **IMPLEMENTED。** macOS arm64 的 3 项拓扑和 3 项执行配置回归通过。单组织示例移除任一故障域后清单剩余 100 个 SSE、8 个 VM 槽位，属于静态估算。[开发记录](../operations/m702-saas-fleet-2026-12-21.json) | M7-03 备份/恢复。实现数据库、对象、配置、原生状态和密钥依赖的备份、异地保留与独立恢复流程。M7-01 控制包在 11 服务器重连后继续。 |

| 2026-12-21 | M7-03 / 数据库与加密恢复点 | [离线恢复工具](../../deploy/private/recovery.md)为业务库和可选自有身份库生成物理备份，按恢复点核对站点、配置、对象、镜像、工作区与密钥依赖，支持加密仓库、按站点保留和隔离新卷重建。 | **IN_PROGRESS。** macOS arm64、Python 3.9、Docker PostgreSQL 17.11、restic 0.18.1 本机开发回归通过。删除两个临时源库及明文暂存后，从本地加密仓库还原两个新卷，查回合成数据和原有读写权限。[开发记录](../operations/m703-offline-recovery-2026-12-21.json) | M7-03 备份/恢复。接通对象、密钥和工作区一致性采集与恢复，隔离旧写者并切换执行授权，安排周期备份与恢复演练。M7-01 控制包在 11 服务器重连后继续。 |

| 2026-12-21 | M7-03 / 对象、密钥和受管工作区恢复 | [维护窗口采集与隔离还原](../../deploy/private/recovery.md#采集受管数据)新增 SeaweedFS 冷卷、OpenBao Raft 快照与原份额解封，按数据库清单和执行端停止证据采集工作区，离线提取原生文件。加密回执绑定配置、数据清单和镜像。 | **IN_PROGRESS。** macOS arm64 的 Docker 环境分别运行固定 Linux amd64 OpenBao 和 SeaweedFS。移除临时源卷后，新卷经原三份解封材料核对集群和受保护 KV 值，另一个新卷通过原 S3 桶、键与对象字节比对。拒绝复制使用中对象卷。[开发记录](../operations/m703-private-state-2026-12-21.json) | M7-03 备份/恢复。隔离旧站写者，切换恢复代次与执行授权，保留未知消耗和副作用核对入口。随后接通周期备份与完整演练。M7-01 控制包待 11 服务器重连。 |

| 2026-12-21 | M7-03 / 恢复站点的执行授权切换和新卷绑定 | [离线隔离与启用](../../deploy/private/recovery.md#隔离旧执行端并绑定恢复卷)轮换执行授权和数据库凭据，逐个核对旧写者的停止记录，保留未知费用和副作用清单。私有部署绑定恢复卷，跳过初始授权，启动前核对数据库角色及已启用的恢复代次。 | **IN_PROGRESS。** macOS arm64 Docker 上以合成待执行和已启动任务分别执行 PostgreSQL 物理恢复。缺停止记录、替换凭据、错卷和旧 epoch 均被拒绝。隔离跨重启保留，原任务失败收口、旧队列取消、费用保留。Compose 实际挂载恢复卷，8 个数据库角色逐一通过 TCP 登录。[开发记录](../operations/m703-recovery-authority-2026-12-21.json) | M7-03 备份/恢复。实现周期采集、异地保存与定时完整恢复演练，记录恢复窗口和业务检查结果。M7-01 控制包待 11 服务器重连。 |

| 2026-12-21 | M7-03 / 定时发布与归档还原 | [定时备份作业](../../deploy/private/recovery.md#定时异地发布与归档还原)从只读封存目录读取指定站点与 epoch 的恢复点。上传后核对 SFTP 加密仓库中的元数据与两份清单，再写独立回执。提供每五分钟发布、每分钟检查回执时效和每月完整还原归档的定时器。 | **IN_PROGRESS。** macOS arm64 上使用真实 restic 0.18.1 和 OpenSSH 本机 SFTP 子系统直接通信。删除合成源目录后按核准回执解密还原，文件逐项一致。中断后重试未重复上传。[开发记录](../operations/m703-backup-jobs-2026-12-21.json) | M7-03 备份/恢复。接通跨节点一致性采集与封存交接，推进全站独立恢复和业务演练报告。M7-01 控制包待 11 服务器重连。 |

| 2026-12-21 | M7-03 / 维护窗口跨节点协调采集 | [控制机与执行机协调采集](../../deploy/private/recovery.md#跨节点协调采集)以同一恢复点核对执行节点、工作区和版本。在数据库表锁、分配锁和工作区写锁内传输稀疏磁盘，复核配置与存储状态。支持 Btrfs 只读快照交接及其他存储的暂存模式。 | **IN_PROGRESS。** macOS arm64、Docker 临时 PostgreSQL 17，真实迁移、并发写锁冲突、物理备份和锁释放通过。合成发行包、模拟数据服务和维护状态下生成可核对的暂存目录，未封存未发布。[开发记录](../operations/m703-coordinated-capture-2026-12-21.json) | M7-03 备份/恢复。接入独立恢复演练的登录、查询、文件、下发、评分与计时报告，并完善在线快照交接。M7-01 控制包待 11 服务器重连。 |

| 2026-12-21 | M7-03 / 月度恢复交接与业务演练 | [业务演练](../../deploy/private/recovery.md#全站业务恢复演练)复用桌面 PKCE，核对恢复代次、历史回复和实际文件，向指定部署下发单任务实验，等待关联的归档评分。记录受影响对象及 RPO/RTO。可选[月度交接](../../deploy/private/recovery.md#月度业务演练交接)保留核验后的恢复点并沿用原计时。 | **IN_PROGRESS。** macOS arm64 通过客户端编译、2 项 OIDC 回环测试与 16 项合成业务回归。真实 restic 0.18.1 和本机 OpenSSH SFTP 子系统还原合成站点，确认原始声明、文件一致性、中断保护和拒绝覆盖。[开发记录](../operations/m703-business-drill-2026-12-21.json) | M7-03 备份/恢复。完善在线快照交接和恢复后的执行端重建，完成后推进 M7-04 升级兼容。M7-01 控制包待 11 服务器重连。 |

| 2026-12-21 | M7-03 / 恢复成员实例与工作区 | [恢复执行端和成员工作区](../../deploy/private/recovery.md#恢复执行端和成员工作区)支持管理员通过桌面端向原成员重新授权新实例。原会话停用，恢复数据绑定原成员、工作区、发布版本和归档摘要。新 VM 领取前再次发生故障仍保留原归档引用。 | **IN_PROGRESS。** macOS arm64 上通过桌面类型检查、Docker PostgreSQL 17 物理还原和重新授权回归。缺归档、归属错误、代次不匹配与权限撤销均拒绝。新预备主机领取带归档的任务，重复请求不增发。[开发记录](../operations/m703-rebuild-members-2026-12-21.json) | M7-03 备份/恢复。接通持续运行站点的在线一致性快照交接，完成后推进 M7-04 升级兼容。M7-01 控制包待 11 服务器重连并核对原离线包进程。 |

| 2026-12-21 | M7-03 / 在线快照与定时交接 | [在线采集](../../deploy/private/recovery.md#在线定时快照)在数据库短时写锁内固定 Btrfs 数据卷和执行机工作盘克隆。释放写锁后完成传输、数据库重放和物理备份，交给独立发布器。定时器和基于回执的本地交接副本回收均需明确启用。 | **IMPLEMENTED。** macOS arm64 的 Docker PostgreSQL 17 通过异常退出重放、物理还原、来源变化拒绝及 10 秒事务超时释放写锁。SeaweedFS 异常退出后从新卷取回原始 3072 字节并再次冷备。[开发记录](../operations/m703-online-2026-12-21.json) | M7-04 升级兼容。先核对平台、桌面与 Runner 的版本协商和数据库迁移门禁，再接通排空、灰度、回退前检和升级失败处理。M7-01 待 11 服务器重连后核对原下载进程。 |

| 2026-12-21 | M7-04 / 客户端与执行端版本协商、数据库升级前检 | [版本兼容与迁移前检](../../deploy/workbench/upgrade.md)覆盖平台、桌面与 Runner。写入前复核版本和平台代次，数据库连接与迁移相互保护，重复启动可复用匹配版本。 | **IN_PROGRESS。** 桌面受影响用例、控制面与渲染层类型检查、Fastify 握手注入、临时 PostgreSQL 17 迁移与双向 TLS Runner 检查通过。[开发记录](../operations/m704-compatibility-2026-12-21.json) | M7-04 升级兼容。实现平台停接新任务、保留在途作业与排空检查，接通灰度、迁移及失败回退前检。M7-01 待 11 服务器重连后核对原下载进程。 |

| 2026-12-22 | M7-01 / 私有控制与执行包离线组装 | [私有安装器](../../deploy/private/README.md)已修正共享镜像目录下的链接误判。在 Linux x86_64 上离线组装同源独立控制包和 Runner 包，完成临时目录的运行时安装检查。 | **IMPLEMENTED。** 两包清单、锁定来源、运行时导入、离线 Harbor 安装与安装器 7 项检查通过。[开发记录](../operations/m701-linux-bundles-2026-12-22.json) | M7-04 升级兼容。实现平台停接新任务、保留在途作业与排空检查，接通灰度、迁移及失败回退前检。 |

| 2026-12-22 | M7-04 / 全站接单控制与在途任务排空 | [平台升级接单控制](../../deploy/workbench/upgrade.md#暂停全站接单和核对在途任务)提供暂停、工作量查询、封存及恢复。迁移 106 保护普通指令、比较和批测等准入，已受理矩阵可继续转换为 Run。客户端收到全站拒绝时单独提示。 | **IN_PROGRESS。** 临时 PostgreSQL 17 的并发请求、任务身份、排空阻断和旧库迁移检查通过。[开发记录](../operations/m704-drain-2026-12-22.json) | M7-04 升级兼容。将已封存的源站、候选发行包与匹配的恢复点关联，实现升级及回退前检，接通灰度切换和升级失败处理。 |

| 2026-12-22 | M7-04 / 封存恢复点、升级与回退前检及迁移失败核对 | [私有站点升级工具](../../deploy/workbench/upgrade.md#私有站点升级与回退前检)将已封存接单修订、数据库和恢复点绑定，校验独立回执、源站及候选控制与执行包。按批准摘要应用迁移，保留失败记录，支持只读核对提交结果及离线复核恢复材料。 | **IN_PROGRESS。** PostgreSQL 17 临时库维护窗口物理备份、前检、迁移回滚及提交后回执丢失检查通过。Linux 控制包提取与控制面类型检查通过。[开发记录](../operations/m704-upgrade-plan-2026-12-22.json) | M7-04 升级兼容。以已批准的计划及实际迁移状态为依据，接通候选版本分阶段启用、灰度检查和切换中止，衔接匹配恢复点的失败恢复。 |

| 2026-12-22 | M7-04 / 私有控制节点灰度、晋级和中止 | [灰度切换工具](../../deploy/workbench/upgrade.md#私有控制节点灰度切换)按已批准计划复查封存与迁移，在独立目录安装候选控制包。限定一名组织成员握手和读取部署，正式服务检查通过才按封存修订恢复接单。中止先确认仍在原封存状态，再停服、复核回退材料并交接指定恢复点。 | **IN_PROGRESS。** 控制面类型检查、回环 HTTPS 灰度权限与探测、两种身份模式安装配置、切换状态回归通过。[开发记录](../operations/m704-private-cutover-2026-12-22.json) | M7-04 升级兼容。将已批准的 Runner 版本与执行节点切换、原有工作区和注册身份核对衔接，避免恢复接单时使用错误版本或重复启动。随后完成 SaaS 分批升级衔接。 |

| 2026-12-22 | M7-04 / 托管工作区执行机切换与恢复接单 | [控制机按恢复点生成逐节点切换票据](../../deploy/workbench/upgrade.md#切换托管工作区执行机)，[执行机原位升级](../../deploy/private/execution.md#执行机原位升级)复用登记、SQLite 身份与工作区，核查原进程、VM 停止证明及磁盘归属。晋级事务核对节点清单、作用域、版本、策略、证书、心跳与就绪工作区容量后按原封存修订恢复接单。 | **IN_PROGRESS。** 临时 PostgreSQL 17 晋级事务、控制节点切换回归、本地 Runner 身份与服务配置回归、Linux 运行单元静态检查和 Supervisor 恢复测试通过。[开发记录](../operations/m704-runner-cutover-2026-12-22.json) | M7-04 升级兼容。按现有 SaaS 独立组织与故障域清单接通分批放量、失败中止和恢复交接，保持各组织的控制面、Worker、Runner 及数据版本匹配。随后推进 M7-05 运营配额。 |

| 2026-12-22 | M7-04 / 按组织分批升级与失败交接 | [SaaS 升级](../../deploy/saas/rollout.md)按清单逐组织排空、封存、绑定恢复点、迁移、生成工作区 Runner 票据、验证入口并恢复接单。接单事务复核 API、Runner API、调度进程、工作区及评分 Runner，下一批前复查先前组织。中断可核对修订或停止并移交。 | **IMPLEMENTED。** 控制面类型检查、清单渲染、双组织流程、临时 PostgreSQL 17 迁移及进程登记、回环 HTTP 和 HTTPS 探测通过。[开发记录](../operations/m704-saas-rollout-2026-12-22.json) | M7-05 运营配额。复用现有运行预留和模型、执行环境、评分费用账本，实现组织与项目并发、预算、存储、用量汇总、预留对账、告警和管理员调整审计，接入运营 API 与界面。 |

| 2026-12-22 | M7-05 / 项目资金预留和账单对账 | [项目对账命令](../../deploy/workbench/README.md#project-spending-and-reconciliation)按组织、项目和币种，以同一数据库快照核对原预留条款、在途与待结算金额、当前账单及更正。单列模型、环境和评分，重试为其中子集。报告账实差额、超限、缺价及未结账单，保留 BYOK 结算边界。 | **IN_PROGRESS。** 控制面类型检查、命令语法和临时 PostgreSQL 17 的只读对账检查通过。[开发记录](../operations/m705-project-reconciliation-2026-12-22.json) | M7-05 运营配额。接通组织和项目额度管理、并发及存储限制、管理员调整与审计，复用项目对账明细提供运营 API、异常告警与客户端用量页。 |

| 2026-12-22 | M7-05 / 运营配额与用量面板 | [工作台用量与配额](../../deploy/workbench/README.md#usage-and-administrative-limits)支持按组织及项目查看、调整次数、并发、资金和文件限额，记录原因和版本。准入事务核对预留，上传前计入占用，确认删除才释放。组织按币种汇总，项目分列模型、环境、存储、评分和已含重试，展示差额、待结算及超限提示。 | **IMPLEMENTED。** 控制面和客户端类型检查、27 项桌面用量及文件回归、隐藏 Electron 窗口、554 个契约样例、临时 PostgreSQL 17 迁移及配额事务检查通过。[开发记录](../operations/m705-usage-limits-2026-12-22.json) | M7-06 执行运维。复用现有 Runner、VM 停止证明及对象回收机制，接通真实进程、虚拟机、对象与平台记录的定期对账，完善孤儿回收、故障重试、容量排队和运维告警。 |

| 2026-12-22 | M7-06 / 执行运维与对象巡检 | [独立运维作业与面板](../../deploy/operations/README.md)汇总 Runner 分配、写入者、VM 停止证明、批测容量、重试、资金和模型回执。复用 Worker 原生回执恢复、Broker 宿主核对和未启动重试边界。迁移 109 记录已发布对象的流式完整性检查。定时任务默认只巡检，显式启用后回收无引用的过期对象。提供六条告警规则。 | **IMPLEMENTED。** 控制面类型检查、告警 YAML 与指标名检查、临时 PostgreSQL 17 实际角色和命令行回归通过。[开发记录](../operations/m706-execution-operations-2026-12-22.json) | M7-07 数据与诊断。按原任务实现输入、历史、原始轨迹、产物与审计的保留、删除、导出及用户预览脱敏诊断包，落实默认遥测策略。 |

| 2026-12-22 | M7-07 / 桌面诊断包与默认遥测 | [会话详情与任务中心](../../apps/desktop/README.md#脱敏诊断包与遥测)支持用户主动预览脱敏 JSON 和摘要，二次确认后保存到所选位置。主进程仅导出固定字段，绑定任务和版本，保存对话框前后复查授权。默认关闭使用统计和崩溃报告上传。 | **IN_PROGRESS。** 桌面类型检查、45 项诊断及工作台等回归、隐藏 Electron 交互和实际开发构建启动自检通过。[开发记录](../operations/m707-local-diagnostics-2026-12-22.json) | M7-07 数据管理。先接通组织约束、项目保留设置和归档删除影响预览，继续完成输入、历史、原始轨迹、产物、报告与审计的导出、删除及保留作业，处理撤权、对象和备份边界。 |

| 2026-12-22 | M7-07 / 组织与项目保留设置和变更预览 | 工作台与项目管理页可查看六类数据的组织最低期限、项目期限和实际生效规则。[单独授权](../../deploy/workbench/README.md#retention-administration)后可设置期限、暂停清理及预览范围、活动和状态待确认任务、未结算任务、受保护及预计到期数量。确认保存会复查权限、策略版本和预览统计，保留变更记录，回执丢失可重试同一请求。 | **IN_PROGRESS。** 契约、控制面和桌面类型检查、临时 PostgreSQL 17 与 Fastify、20 项桌面回归及隐藏 Electron 交互检查通过。[开发记录](../operations/m707-retention-policy-2026-12-22.json) | M7-07 数据管理。让用户对具体会话和任务预览归档、删除范围与阻止原因，继续实现六类数据的导出、删除及保留作业，处理共享引用、撤权、活动工作区、对象与备份恢复边界。 |

| 2026-12-22 | M7-07 / 单条任务与会话归档、恢复及删除影响预览 | [工作台与任务中心](../../apps/desktop/README.md#任务归档与删除影响)可查看本次任务或整个会话涉及的六类数据、已知关联引用、工作区活动与保留期限。个人任务可确认归档，在已归档筛选中搜索和恢复。操作绑定当前账号、范围、策略和预览时的任务集合，回执丢失可重试。会话历史与文件保留。 | **IN_PROGRESS。** 契约、控制面和桌面类型、临时 PostgreSQL 17 与 Fastify、5 项桌面定向回归和隐藏 Electron 交互检查通过。[开发记录](../operations/m707-task-archive-2026-12-22.json) | M7-07 数据管理。接通桌面任务与会话数据导出，覆盖输入、历史、原始轨迹、产物、报告和审计的授权与完整性，继续实现删除及自动保留作业，处理共享引用、撤权、活动工作区、对象回收与备份恢复。 |

| 2026-12-22 | M7-07 / 任务和会话数据导出 | [工作台与任务中心](../../apps/desktop/README.md#导出任务与会话数据)可按预览范围保存个人任务或会话 TAR 包。包含指令与回复、留存事件和原生日志、输入与产物、关联比较或实验报告、审批与澄清审计元数据。流式检查授权与对象摘要，桌面端验证归档结构和回执，写盘前复查范围及权限，显示文件 SHA-256 和轨迹裁剪提示。 | **IN_PROGRESS。** 契约、控制面和桌面类型、临时 PostgreSQL 17 与 Fastify、桌面端文件校验、16 项桌面回归和隐藏 Electron 交互检查通过。[开发记录](../operations/m707-task-export-2026-12-22.json) | M7-07 删除与保留作业。把任务和会话的删除影响预览接到实际处置，复查授权、期限与暂停、共享引用、执行和结算状态，覆盖输入、历史、轨迹、产物、报告与审计，接入自动到期、对象回收和备份恢复后的处理。 |

| 2026-12-22 | M7-07 / 到期执行轨迹清理 | [工作台和任务中心](../../apps/desktop/README.md#清理到期执行轨迹)支持有保留管理权限的任务本人复核并删除单任务或整个会话的到期回放事件与其中的原生日志。按预览范围、序号、权限、工作区状态和保留要求复核，保留指令及最终回复。旧运维命令接入相同策略，[定时作业](../../deploy/operations/README.md#到期轨迹清理)需单独启用，默认预览。 | **IN_PROGRESS。** 契约、控制面和桌面类型检查、临时 PostgreSQL 17 与 Fastify、站点维护、任务导出、5 项桌面回归和隐藏 Electron 交互检查通过。[开发记录](../operations/m707-trace-retention-2026-12-22.json) | M7-07 输入和产物清理。接通任务与会话预览、删除确认和自动到期，保护共享快照、评分引用、活动写入和未结算任务，衔接对象回收与回执。后续继续历史、报告、审计及备份恢复后的处理。 |

| 2026-12-22 | M7-07 / 输入文件与产物清理 | [任务和会话数据管理](../../apps/desktop/README.md#清理到期输入和产物)支持按类别确认移除到期文件、查看待回收和存储已确认数量。输入快照失效后禁止当成空输入重跑。检查共享、评分、执行和结算引用，按对象键重试，存储确认后释放容量。[自动清理](../../deploy/operations/README.md#到期文件清理)独立启用。 | **IN_PROGRESS。** 契约、控制面和桌面类型、临时 PostgreSQL 17 与 Fastify、文件回收、站点作业、导出、5 项桌面回归和隐藏 Electron 交互检查通过。[开发记录](../operations/m707-file-retention-2026-12-22.json) | M7-07 运行历史清理。把任务与会话的到期指令、回复和关联历史处置接到预览确认和自动作业，防止搜索、重跑、分支、导出和事件回放重新暴露已清理内容，保留必要的结算与审计记录。随后处理报告、审批审计和备份恢复后的数据。 |

| 2026-12-22 | M7-07 / 运行历史和审批审计清理 | [任务与会话清理](../../apps/desktop/README.md#清理运行历史和审批审计)支持分别确认移除到期历史与审批、澄清审计。历史清理涵盖指令、回复、到期回放事件和控制面 Runner 回复副本，保留任务状态与结算。重跑与分支入口检查来源。[站点作业](../../deploy/operations/README.md#运行历史与审批审计清理)逐类启用，自动历史清理等待轨迹清理完成。 | **IN_PROGRESS。** 契约、控制面和桌面类型、临时 PostgreSQL 17 与 Fastify、自动清理选项、文件与导出回归、10 项桌面测试和隐藏 Electron 交互检查通过。[开发记录](../operations/m707-history-retention-2026-12-22.json) | M7-07 比较与实验报告清理。按期限与引用约束接入可预览、可确认的报告处置和自动作业，处理报告入口、导出及关联运行保护。随后处理备份恢复后的数据。 |

| 2026-12-22 | M7-07 / 比较与实验报告清理 | [任务与会话清理](../../apps/desktop/README.md#清理到期报告)列出整份报告的编号、关联任务和人工标注数。确认后删除人工标注，阻止重新生成和导出，保留执行清单、自动评分依据、用量和账单。[自动清理](../../deploy/operations/README.md#到期报告清理)按整份报告检查期限和执行状态，默认仅预览。 | **IN_PROGRESS。** 契约、控制面和桌面类型、临时 PostgreSQL 17 与 Fastify、站点作业、历史和轨迹回归、12 项桌面测试和隐藏 Electron 交互检查通过。[开发记录](../operations/m707-report-retention-2026-12-22.json) | M7-07 备份恢复后处理。衔接现有私有部署恢复流程，明确独立备份保留与回收范围，防止恢复旧备份后重新开放已清理内容，记录集中验收条件。 |

| 2026-12-22 | M7-07 / 旧备份清理重放 | [私有站点恢复](../../deploy/private/recovery.md#恢复前核对已清理数据)在启用服务角色前检查独立清理清单及覆盖证明摘要，支持事务预演，重放历史、轨迹、审批、报告和文件的已提交清理，恢复卷的文件对象重新等待存储回执。 | **IMPLEMENTED。** macOS arm64 临时 PostgreSQL 17 物理备份、新卷离线恢复和 Compose 挂载回归通过。[开发记录](../operations/m707-restore-retention-2026-12-22.json) | M7-08 双部署演练。衔接私有与 SaaS 安装、业务恢复和升级工具，明确同一客户端工作流、故障处理和证据判据，实站执行保留到集中验收。 |

| 2026-12-22 | M7-08 / 双部署故障手册与演练准备 | [双部署演练手册](../../deploy/operations/dual-site-drill.md)列出两套环境、同一安装版的操作步骤、断网与故障处置、容量阈值、升级和恢复条件及分站报告。 | **TODO。** 核对原验收基线、两端运维入口及 13 个文档链接和锚点。未执行实站演练。[开发记录](../operations/m708-dual-site-drill-2026-12-22.json) | M8-01 桌面发行。复用原生打包入口，为四个首发组合实现签名安装包、可信更新与失败恢复。 |

| 2026-12-22 | M8-01 / Ubuntu 桌面安装包和签名软件源 | [Ubuntu 24.04 amd64 桌面发行](../operations/DESKTOP-UBUNTU.md)从干净提交构建 deb，提供应用入口、受限路径的用户命名空间配置、版本和来源信息、签名 APT 快照及升级回退步骤。 | **IN_PROGRESS。** Ubuntu 24.04.5 amd64 独立源码目录，类型检查、原生打包与临时签名 APT 读取通过。[开发记录](../operations/m801-ubuntu-apt-2026-12-22.json) | M8-01 macOS 桌面发行。为 arm64 与 x64 原生构建接入 Developer ID 签名、公证及安装包校验，保留内部构建入口。 |

| 2026-12-22 | M8-01 / macOS 原生应用和安装包发行流程 | [macOS 安装包](../operations/DESKTOP-MACOS.md)按原生架构编译，区分工程包和系统安装包。接入应用与安装器独立身份校验、时间戳、两次公证与附票、Gatekeeper 和解包内容检查。 | **IN_PROGRESS。** macOS 26.6.2 arm64，Node 24.22.1。干净提交编译、临时签名、pkg 生成与解包、原生架构和目标卷检查通过。[开发记录](../operations/m801-macos-installer-2026-12-22.json) | M8-01 Windows 桌面发行。衔接 x64 原生打包，生成签名安装程序，核对应用与安装器的发布者、版本、内容和卸载路径。 |

| 2026-12-22 | M8-01 / Windows x64 原生安装包与发布者核验 | [Windows 桌面发行](../operations/DESKTOP-WINDOWS.md)固定 MSIX 包名和启动入口，核对 x64 可执行文件、内嵌构建版本、应用与安装包签名身份，解包对照清单和文件。正式路径要求受信证书和时间戳。开发路径独立使用临时身份。 | **IN_PROGRESS。** [Windows Server 2025 x64 原生开发检查](https://github.com/StateKnot/Harniqo/actions/runs/50977573863/job/157377658721)通过，使用临时身份签名应用与 MSIX，解包复核发布者、架构和 77 个输入文件，未安装或发布。[开发记录](../operations/m801-windows-msix-2026-12-22.json) | M8-01 桌面签名更新。实现 Windows 与 macOS 更新清单签名、受信渠道绑定、客户端校验下载、安装交接及失败恢复，Ubuntu 沿用已实现的签名 APT 源。 |

| 2026-12-22 | M8-01 / 桌面更新渠道与安装恢复 | [桌面更新与恢复](../operations/DESKTOP-UPDATES.md)将稳定版和预览版公钥、来源绑定到原生发行包。签名工具核对构建回执和安装包，桌面主进程验证序号、期限与文件摘要，单独确认下载及安装，中断后可重新检查并复用完整包。 | **IMPLEMENTED。** 三个 TypeScript 配置、18 项回归、macOS 隐藏窗口 IPC 检查与隔离渠道构建通过。[开发记录](../operations/m801-desktop-updates-2026-12-22.json) | M8-02 准备四种原生组合的安装版端到端用例、人工检查与判据，实际执行留在集中验收。 |

| 2026-12-22 | M8-02 / 安装版对话与重开恢复用例准备 | [四组合验收入口及人工判据](../operations/DESKTOP-E2E.md)从受信发行回执核对安装包、已安装应用和运行身份。两次独立启动串联指定部署的两轮对话、历史恢复及断线重连，第二次只读。 | **TODO。** 6 项开发回归通过，使用合成回执和测试响应检查四组合、错误包拒绝、两轮下发与只读恢复约束。[开发记录](../operations/m802-installed-dialogue-2026-12-22.json) | M8-03 对照冻结的负载、SLO 和故障基线，复用现有执行入口，补齐容量和故障验收用例。真实负载和故障演练留在集中验收。 |

| 2026-12-22 | M8-03 / 容量采样与故障演练准备 | [容量与故障用例](../../scripts/qualification/capacity/README.md)复用工作台订阅协议，按实际数据库提交时间核对事件送达和 1000 条补取，分四类记录服务端耗时及错误率，汇总多宿主 VM 占用与资源余量。服务端采样默认关闭。 | **TODO。** macOS arm64、Node 24.22.1 控制面类型检查、6 项 Node 回归和 Python 3.9.6 两项计数器回归通过。[开发记录](../operations/m803-capacity-2026-12-22.json) | M8-04 盘点已有权限隔离用例和实际分发依赖，补齐 SBOM、NOTICE 与分发来源检查，正式安全及发布验收仍在集中阶段。 |

| 2026-12-22 | M8-04 / 桌面实际打包清单和声明 | [桌面发行材料](../compliance/DEPENDENCIES.md#m8-04-桌面发行材料)由主进程、界面与隔离预览实际打包结果生成。核对 pnpm 锁、Electron 归档来源和原始声明。发行回执绑定 SBOM 与 NOTICE，安装版检查核对两个文件的摘要。 | **IN_PROGRESS。** macOS arm64 下 Node 24.22.1、Electron 45.2.1 的 24 项相关开发回归通过。实际生成 11 个 JS 组件与 Electron 发行单元，CycloneDX 1.6 官方 schema 校验通过。[开发记录](../operations/m804-desktop-materials-2026-12-22.json) | M8-04 按实际离线交付包提取 npm、wheel、原生运行时和镜像材料，列出未核实来源与声明。 |

| 2026-12-22 | M8-04 / 离线控制包与执行包实际成分核对 | [离线清单工具](../../deploy/private/README.md#离线交付材料)从已验证的实际交付包收集 Node、npm、wheel 和镜像归档的来源、锁定摘要、许可和待复核项。 | **IN_PROGRESS。** 指定 Linux x86_64 服务器上读取 564d33e8 的既有独立控制包和 Runner 包，核对此前留存的发布清单摘要。分别生成 220 和 100 个组件记录，两份清单通过 CycloneDX 1.6 官方 schema 校验。[开发记录](../operations/m804-runtime-materials-2026-12-22.json) | M8-04 复核缺失许可材料的实际版本来源，补齐可复用的上游声明及镜像层清点，再落实跨组织权限、产物、出网和 VM 验收用例。 |

| 2026-12-22 | M8-04 / 同版声明、镜像组件与工作台权限回归 | [离线清单](../compliance/DEPENDENCIES.md#同版材料补录与镜像分层)按固定版本与摘要补录 14 个依赖，支持按镜像和分层定位组件。[工作台隔离回归及分站步骤](../../deploy/operations/isolation-drill.md)覆盖会话、Run、事件、审批与产物等 12 类请求。 | **IN_PROGRESS。** Linux amd64 上使用独立临时 PostgreSQL 17 和测试身份运行完整工作台 HTTPS 集成回归通过，含 12 类请求各 4 种越权组合、拒绝响应和后续合法操作。控制面类型检查通过。[开发记录](../operations/m804-layer-notices-isolation-2026-12-22.json) | M8-04、M8-05 共用的公开源码分发检查和可追溯源码包，接续干净环境构建与部署说明。 |

| 2026-12-22 | M8-05 / 单提交源码包与开源交付入口 | [源码导出与还原](../../scripts/release/README.md)核对提交、树、权限与归档摘要，生成时检查受限文件、私网样例和必需的[第三方声明](../../THIRD_PARTY_NOTICES.md)。[根目录指南](../../README.md)串联示例、部署、登录、贡献、运维与私密报告。 | **IMPLEMENTED。** 从 1127 个 Git 文件生成单提交候选包。在独立 Linux amd64 目录还原，提交、Git 树、fsck 和干净状态通过。使用 Node 24.22.1、pnpm 11.5.2 离线缓存安装 99 个生产依赖，文件、代码、审批三类输入检查通过。[开发记录](../operations/m805-source-delivery-2026-12-22.json) | M8-06 固定各 Harness、Adapter、镜像和模型支持矩阵，接入兼容 CI 与版本说明，区分 Octop 各运行方式。 |

| 2026-12-22 | M8-06 / 模型与配置独立核对的版本支持矩阵 | [版本说明](../../RELEASE_NOTES.md)按固定 Harness、Adapter、镜像与模型列出候选、实验、限制和测试入口。[发行检查](../../scripts/release/README.md#版本支持)只合并同一源码提交、发行身份、模型与配置的原生证据，兼容 CI 核对版本与文档。 | **IMPLEMENTED。** macOS arm64 和独立 Linux amd64 源码还原目录均通过版本清单检查与 8 项矩阵回归。[开发记录](../operations/m806-model-support-2026-12-22.json) | M8-07 准备安装包与镜像灰度、撤回、服务回退、备份恢复、事故处置和责任交接的演练入口与最终验收记录。 |

| 2026-12-22 | M8-07 / 发布回读、撤回与交接演练准备 | [发布清单和最终验收模板](../operations/RELEASE-DRILL.md)覆盖灰度、撤回、回退、恢复、事故处置和交接。[回读工具](../../scripts/release/drill.mjs)核对已批准计划摘要、源码、四个桌面目标和三类离线包。 | **TODO。** macOS 与 Linux 独立源码还原目录各通过 5 项合成回读测试，含替换身份镜像拒绝路径。[开发记录](../operations/m807-release-drill-2026-12-22.json) | M1-03 补齐客户端登录会话的系统凭据存储、刷新、过期和退出撤销，再推进 M1-04 成员权限。 |

| 2026-12-22 | M1-03 / 桌面登录续期与退出撤销 | [桌面主进程](../../apps/desktop/src/main/login-session.ts)统一续期、轮换和撤销，工作台收到 401 后终止对应登录，不重发指令。支持按环境确认恢复和安全存储缺失时的内存登录。[部署与使用](../operations/IDENTITY.md) | **IMPLEMENTED。** 桌面主进程、渲染进程和测试类型检查通过，57 项受影响回归通过。[开发记录](../operations/m103-login-lifecycle-2026-12-22.json) | M1-04 实现组织和项目成员管理、按身份邀请与角色授权，覆盖跨组织拒绝和撤权。 |

| 2026-12-22 | M1-04 / 组织和项目授权管理 | [组织、项目与邀请](../operations/IDENTITY.md#启用组织与项目管理)接入桌面工作台、控制面和[迁移 117](../../apps/control-plane/workbench-access/117-team.sql)。管理员显式指定首位所有者。支持转让、项目创建、绑定 OIDC 身份的邀请、组合项目角色与撤权。移出组织及邀请过期后，身份复查拒绝旧授权。 | **IN_PROGRESS。** 11 隔离 PostgreSQL 17.10 授权与控制面接口通过，Mac 桌面 36 项工作台回归及 Electron 界面操作通过。[开发记录](../operations/m104-team-management-2026-12-22.json) | M1-04 补齐同项目成员读取任务、事件和文件，以及 Maintainer 代停其他成员执行的授权与审计，保持个人操作和跨组织隔离。 |

| 2026-12-22 | M1-04 / 项目共享任务与代停 | [任务中心](../operations/IDENTITY.md#查看项目任务与代停)支持同项目成员按会话查看指令、事件、用量与产物，分开记录已读。维护者可以填写原因代停单次运行，实际操作者和理由留在受限审计表，界面等待执行端确认。 | **IN_PROGRESS。** 11 隔离 PostgreSQL 17.10 与 Fastify 授权回归通过。Mac 端 37 项工作台测试、隐藏 Electron 控件回归、两端类型检查和 601 个契约样例通过。[开发记录](../operations/m104-project-runs-2026-12-22.json) | M1-04 将维护者代停扩展到项目内的对比任务和批量实验，覆盖排队和执行中的任务，保留操作者与原因，继续限制启动、重试和恢复权限。 |

| 2026-12-22 | M1-04 / 对比候选与实验代停 | [代停候选和批量实验](../operations/IDENTITY.md#代停候选和批量实验)已接入桌面和控制面。维护者可填写原因代停其他成员的单个候选，或确认取消正在运行或暂停的实验。待派发任务撤销领取，已受理运行等待停止确认，审计保留实际操作者、提交人及原因。 | **IN_PROGRESS。** 11 隔离 PostgreSQL 17 与 Fastify 项目授权回归、Mac 工作台 37 项、隐藏 Electron 控件、两端类型检查和 609 个契约样例通过。[开发记录](../operations/m104-execution-stops-2026-12-22.json) | M1-04 接通项目内已提交任务的输入附件查看和下载，复用现有文件传输校验，限制到运行绑定的输入快照，拒绝越权、撤权和未提交文件访问。随后推进 M1-05 密钥管理。 |

| 2026-12-22 | M1-04 / 项目输入附件与角色授权 | [查看任务输入附件](../operations/IDENTITY.md#查看任务输入附件)已接入任务中心。项目读取成员可检查本次运行绑定的附件摘要、只读预览和保存。控制面复查权限和对象完整性，限制未提交上传、越权、保密试验与已清理的输入。保留独立的会话分支授权。 | **IMPLEMENTED。** 11 隔离 PostgreSQL 17 与 Fastify 授权回归、Mac 工作台与文件 51 项测试、隐藏 Electron 界面回归、两端类型检查和 611 个契约样例通过。[开发记录](../operations/m104-run-inputs-2026-12-22.json) | M1-05 在现有部署配置、模型和 MCP 授权路径接入密钥引用管理、凭据设置、轮换与失效。长期密钥由秘密提供方保管，执行按任务临时取用，返回值、日志与导出保持脱敏。 |

| 2026-12-22 | M1-05 / 项目模型凭据更换与撤销 | [模型凭据管理](../../deploy/private/README.md#轮换和撤销项目模型凭据)已接入部署配置和历史。管理员可通过新引用和已批准组合更换凭据，预览受影响的部署、配置、模板，确认后永久停用该项目旧引用。旧检查再次授权失败，模板同步不能恢复旧引用。 | **IN_PROGRESS。** 11 隔离 PostgreSQL 17 和 Fastify 验证旧检查失效、新引用获准、跨项目隔离、审批权限、重试及模板防恢复。Mac 两端类型、66 项工作台测试、隐藏 Electron 界面、预加载权限和 615 个契约样例通过。[开发记录](../operations/m105-model-secrets-2026-12-22.json) | M1-05 在项目 MCP 安装列表接入凭据版本撤销和轮换，旧版本关联的安装、成员授权与新工具请求同步失效，保留独立版本。 |

| 2026-12-22 | M1-05 / MCP 凭据版本轮换与撤销 | [MCP 凭据版本](../../deploy/workbench/README.md#rotate-one-project-mcp-credential-version)支持按安装查看全项目影响范围、撤销确认和原编号重试。旧版本安装、组合、模板和成员授权同时失效，未确认的授权被取消，成员令牌清理进入队列。检查旧版本、安装新工具与实际调用均受撤销限制。 | **IN_PROGRESS。** 11 隔离 PostgreSQL 17 与 Fastify 覆盖项目和版本隔离、过期确认、重复提交、授权清理和旧版本重新安装被拒。Mac 桌面 67 项、MCP 回环 TLS 两项、隐藏 Electron 界面、预加载权限、类型检查及 620 个契约样例通过。[开发记录](../operations/m105-mcp-versions-2026-12-22.json) | M1-05 将服务型 MCP 长期令牌从网关明文配置迁入 OpenBao，按安装版本和任务授权按需取用，补齐私有部署导入、绑定和撤销命令，继续处理错误、日志与导出脱敏。 |

| 2026-12-22 | M1-05 / 服务型 MCP 按需取用与响应脱敏 | [服务型 MCP 凭据](../../deploy/private/README.md#服务型-mcp-凭据)可按版本导入、绑定与解绑。安装检查与任务执行通过各自证书获取单次 OpenBao 授权，旧明文配置必须迁移。宿主拦截响应中的凭据原文，模型连接检查在读取凭据前复核权限。 | **IN_PROGRESS。** 11 隔离 OpenBao 通过服务凭据导入、证书与版本隔离、路由变更拒绝、旧版解绑和成员权限隔离。Mac 传输 24 项、模型凭据 2 项通过。[开发记录](../operations/m105-mcp-openbao-2026-12-22.json) | M1-05 核对专用 Harness 模式的原生响应和任务导出，阻止运行时凭据进入用户可见事件及文件，检查日志和诊断导出。 |

| 2026-12-22 | M1-05 / Harness 输出、恢复与导出凭据保护 | [连接器输出检查](../../apps/runner/hermes-connector/README.md#credential-handling)覆盖 Hermes、OpenClaw、OpenCode、Octop 的原生消息、跨页预览、审批、终态回复、文件分块和恢复读取。桌面启动日志和冒烟失败回执不再带出异常原文。与前序模型及 MCP 凭据管理、OpenBao 和网关工作合并标记已实现，待集中验收。 | **IMPLEMENTED。** Mac Node 24.22.1 控制面及桌面类型检查通过，连接器与适配器 77 项、桌面 14 项通过。按工作区镜像清单打入 26 个文件，解包后独立导入和入口语法检查通过。[开发记录](../operations/m105-output-credentials-2026-12-22.json) | M1-06 核对桌面发指令的 /v1 版本协商、幂等受理、任务入队、持久事件及断线补取，补齐缺失的客户端反馈和契约实现。 |

| 2026-12-22 | M1-06 / 工作台重启后找回原指令 | [桌面回执恢复](../../apps/desktop/README.md#recover-a-submission)按环境、平台代次、账号、项目和部署保存待核对编号。用户可从部署选择器查询上次提交，按原会话恢复任务和回复。与已有 /v1 握手、幂等受理、事务入队和鉴权事件补取合并登记。 | **IMPLEMENTED。** macOS arm64、Node 24.22.1。桌面主进程、渲染器及测试类型检查通过，相关回归 83/83。[开发记录](../operations/m106-submission-recovery-2026-12-22.json) | M1-07 组织和项目导航、多环境凭据隔离、受限 IPC 与键盘操作，确保能在正确项目中选择 Harness 并下发指令。 |

| 2026-12-22 | M1-07 / 选择工作台指令目标项目 | [工作台项目选择](../../apps/desktop/README.md#select-the-command-target)显示平台、组织与项目，多个项目须先明确选择。会话、分支交接和单任务比较只列目标项目部署，切换清空旧运行视图，草稿和附件阻止误切。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1。类型检查和桌面相关回归 85/85，隐藏 Electron 渲染器模拟接口用例通过。[开发记录](../operations/m107-desktop-project-switch-2026-12-22.json) | M1-07 完善多环境与组织切换，处理跨面板项目范围和键盘操作，保留同名部署下发保护。 |

| 2026-12-22 | M1-07 / 保存与切换平台环境 | [多环境切换](../../apps/desktop/README.md#switch-platform-environments)仅从已登录的连接保存公开配置，切换前明确确认、关闭旧工作台，重新核对身份服务与业务接口。切换、退出、移除分别处理已记住的账号。支持 Esc 取消、焦点恢复与键盘直达工作台。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1。类型检查和相关回归 99/99，隐藏 Electron 渲染器跨环境场景及独立工程构建的原生 IPC 冒烟通过。[开发记录](../operations/m107-desktop-environments-2026-12-22.json) | M1-07 统一工作台、任务中心、审批、比较、评测与部署的组织项目范围，保留组织级管理入口并核对键盘切换。 |

| 2026-12-22 | M1-07 / 统一工作台项目与组织导航 | [工作台项目](../../apps/desktop/README.md#select-the-command-target)覆盖聊天、任务搜索与未读提醒、审批、澄清、比较、评测、部署管理。可分页选择尚无部署的项目。切换时关闭旧订阅并恢复选择器焦点。组织沿用[独立入口](../../deploy/saas/README.md#多组织入口)，通过切换环境重新登录。 | **IMPLEMENTED。** macOS arm64、Node 24.22.1 桌面相关回归 100/100，隐藏渲染器与未打包 Electron IPC 冒烟通过。控制面类型、契约及指定服务器临时 PostgreSQL 的 HTTPS 路由回归通过。[开发记录](../operations/m107-project-directories-2026-12-22.json) | M1-08 将下发指令的请求编号、任务和后台执行关联起来，提供脱敏诊断、健康就绪与基础指标。 |

| 2026-12-22 | M1-08 / 关联指令、执行实例与接单状态 | [指令诊断](../../apps/control-plane/README.md#从请求编号定位后台执行)以服务端请求编号关联已授权的 Run 回执和后台执行绑定，错误日志仅记录固定字段。私有 API 通过本机套接字提供存活、就绪及 Prometheus 指标。排空、封存和升级预览不报告可接单。[日志保留模板](../../deploy/private/README.md#监控与运维日志)单独配置 Harniqo 日志空间。 | **IN_PROGRESS。** 控制面类型检查通过。指定服务器 PostgreSQL 17、HTTPS、独立 Worker 回归验证请求编号、错误字段、回执与实际执行绑定，验证排空、封存、恢复与升级预览。模拟连接器，无真实模型调用。[开发记录](../operations/m108-command-diagnostics-2026-12-22.json) | M1-08 核对并补齐身份、配置和授权变更审计，让授权人员能追到操作人、变更对象与生效时间。 |

| 2026-12-22 | M1-08 / 身份、部署配置和授权变更审计 | [桌面组织与项目审计](../../apps/desktop/README.md#review-access-and-configuration-changes)按权限分页展示操作人、时间、对象和变更前后值。迁移 126 与原操作同事务，17 类事件仅保留指定字段。结合[请求与后台执行诊断](../operations/m108-command-diagnostics-2026-12-22.json)、监控和日志保留模板完成开发。 | **IMPLEMENTED。** 指定服务器隔离 PostgreSQL 17 的团队与审计接口回归 3/3，契约、类型和桌面相关回归 101/101 通过。隐藏渲染器与未打包 Electron 受限 IPC 验证通过。[开发记录](../operations/m108-access-changes-2026-12-22.json) | M2-07 核对并补齐 Hermes 原生附件读取与产物交付，确保客户端能从原任务追溯文件与执行尝试。 |

| 2026-12-22 | M2-07 / Hermes 原生附件与桌面产物交付 | [Hermes 读取工具](../../deploy/qualification/hermes/entrypoint.py)按完整字符分页并控制 JSON 大小。连接器、存储和[桌面产物列表](../../apps/desktop/README.md#运行产物)按 Unicode 码点核对名称。保留原名、Run 和 Attempt，本地不兼容的文件名在保存时建议使用 `download.bin`。结合前期快照上传、审批、Runner 发布和回收完成开发。 | **IMPLEMENTED。** macOS arm64、Node 24.22.1、Python 3.9.6 同账号本地文件检查通过。339973 字节分 11 页读取、两块取回，逐字节一致，跨 Attempt 拒绝。[开发记录](../operations/m207-native-file-2026-12-22.json) | M2-03 核对 Hermes 声明的能力与真实执行入口，补齐原生会话、工具事件和不支持操作的错误反馈。 |

| 2026-12-22 | M2-03 / Hermes 原生操作错误与执行状态 | [Hermes Adapter](../../packages/adapters/hermes/README.md#不支持的原生操作)和连接器对不支持的原生方法返回专用错误。已授权启动的专用 Worker 在关键操作受阻时保留执行身份并记录原因。桌面跟随状态提示避免重复下发，状态变化后清除。结合前期原生会话、事件、停止、审批与文件能力完成开发。 | **IMPLEMENTED。** macOS arm64、Node 24.22.1 通过适配器 13 项、回环 mTLS 连接器 5 项、桌面跟随 19 项回归与 PostgreSQL 17.11 执行集成用例。[开发记录](../operations/m203-unsupported-operation-2026-12-22.json) | M2-02 核对并补齐单任务比较和批量评测的独立工作区分配、执行隔离与回收，防止候选和 Trial 互相继承文件或记忆。 |

| 2026-12-22 | M2-02 / 托管比较候选和 Trial 工作区分配与回收 | [迁移 127](../../apps/control-plane/workbench-store/127-managed-execution-workspace.sql) 修复托管候选、Trial 的配置摘要与启用标志错位。名额不足时在准备期限内排队。独立调度循环为取消和终态任务排入清理，宿主确认前保留名额。复用[工作区 VM](../../deploy/runner/workspace-vm.md#comparison-and-trial-workspaces)的独立盘、执行身份和停机核对。 | **IMPLEMENTED。** macOS arm64、Node 24.22.1 控制面类型检查和 PostgreSQL 17.11 完整迁移执行集成回归通过。[开发记录](../operations/m202-isolated-workspaces-2026-12-22.json) | M1-02 核对发布迁移、对象授权、备份与恢复路径，补齐已有数据升级和对象一致性所需的开发交付物。 |

| 2026-12-22 | M1-02 / 已有数据升级与恢复文件一致性 | [恢复核对命令](../../deploy/private/recovery.md#核对恢复的输入文件和产物)按业务引用检查对象登记、归属和发布状态，用只读事务分页核对输入和产物的真实字节。结合既有迁移、上传授权、对象生命周期、私有备份和离线恢复完成开发。 | **IMPLEMENTED。** macOS arm64、Node 24.22.1、PostgreSQL 17.11 文件生命周期 11 项、控制面类型和私有检查入口语法通过。[开发记录](../operations/m102-restored-files-2026-12-22.json) | M1-01 核对三端原生构建、依赖固定、安装冒烟入口及版本溯源，补齐开发缺口，正式安装验证留在集中验收。 |

| 2026-12-22 | M1-01 / 桌面构建输入、CI 触发与安装版检查入口 | [桌面构建与安装检查](../../apps/desktop/README.md#installed-release-smoke)覆盖四个原生组合。构建和 CI 使用同一份共享输入清单，修复兼容性规则或许可证单独变更时原生流水线未触发的问题。 | **IMPLEMENTED。** macOS arm64、Node 24.22.1 工作流输入覆盖、构建入口语法与分发清单及安装回执回归 10 项通过。[开发记录](../operations/m101-native-inputs-2026-12-22.json) | M5-06 核对文件、代码、审批三类单任务比较与 M6 批测公共执行清单的衔接，补齐同一输入与结果回读的开发缺口。 |

| 2026-12-22 | M5-06 / 单任务比较和批测共享文件及审批能力检查 | [公共执行清单](../../apps/control-plane/workbench-store/execution-manifest.ts)统一比较预检、实验规划和实际 Run 的能力判断。按文件摘要、文档或代码评分时，检查候选的产物写权限、文件协议和所需人工审批。旧实验在暂存附件与占用工作区前复核。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1 公共执行清单与报告 7 项、三类离线输入契约和控制面类型检查通过。[开发记录](../operations/m506-matrix-requirements-2026-12-22.json) | M8-04 对照开源交付要求核对公开源码、发行材料与原生组件的检查入口，补齐尚未实现的检查，真实发布留在集中验收。 |

| 2026-12-22 | M8-04 / 公开源码检查和离线原生文件归属 | [源码检查](../../scripts/release/README.md)按精确提交检查 Windows 用户目录、签名令牌与 PostgreSQL 地址，可不生成归档。[离线清单](../../deploy/private/README.md#离线交付材料)为 Node、npm 和 wheel 组件登记原生文件的路径及摘要，列出需要人工复核的依赖。 | **IN_PROGRESS。** macOS arm64、Python 3.12.13 源码 3 项、离线清单 8 项回归通过。对 81b5cbe0 的 1192 个 Git 文件和提交元数据执行只读检查通过。[开发记录](../operations/m804-public-native-2026-12-22.json) | M7-08 核对私有部署与 SaaS 两种模式的安装、核心任务、断线恢复、升级与故障对账验收入口，补齐原里程碑要求的开发缺口。 |

| 2026-12-22 | M7-08 / 双部署恢复前按站点核对文件 | [双部署演练](../../deploy/operations/dual-site-drill.md#切换前核对文件)补齐 [SaaS 管理命令](../../deploy/workbench/bootstrap.mjs)和[站点校验](../../apps/control-plane/workbench-assets/recovery.ts)。用清单中的组织、平台、代次绑定同一只读快照，逐文件核对内容和摘要。 | **TODO。** macOS arm64、Node 24.22.1、隔离 PostgreSQL 17.11，管理命令拒绝错误组织、平台和代次及非 HTTPS 的 SaaS 存储，空站回执正确。原文件生命周期 11 项通过。[开发记录](../operations/m708-restored-site-2026-12-22.json) | M0-05 对照 AC-12、AC-30 核对当前执行路径的网络、文件、限额和故障回收，补齐原任务内尚未实现的能力。真实 VM 验收保留在集中阶段。 |

| 2026-12-22 | M0-05 / Runner 状态库满时停止调度并保留未确认记录 | [状态库](../../apps/runner/supervisor/state.mjs)识别 SQLite 自动回滚和存储不足，[Supervisor](../../apps/runner/supervisor/service.mjs)停止调度和新续租，报告退出码 73。服务模板与[同目录恢复步骤](../../deploy/runner/supervisor.md#full-state-volume)已更新。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1，Supervisor 和工作区 VM 10 项、评分 15 项通过。Python 3.12.13 两项单元模板检查通过。[开发记录](../operations/m005-supervisor-storage-2026-12-22.json) | M0-05 对照 AC-12 核对工作区 VM 模型出网与授权撤销、文件挂载和限额的实际调用路径，只修复原要求内的实现缺口。 |

| 2026-12-22 | M0-05 / 工作区记忆和本地令牌挂载归属 | [Hermes 连接器](../../apps/runner/hermes-connector/configuration.ts)与[配置预检](../../deploy/workbench/managed-materialization.mjs)核对工作区、记忆目录和原生令牌的来源，拒绝重复挂载。[实机检查步骤](../../deploy/runner/workspace-vm.md#check-workspace-isolation-before-admission)串联网络、模型授权、文件、限额及回收。 | **IN_PROGRESS。** macOS arm64、Node 24.22.1 和 Python 3.12.13。控制面与连接器类型检查、5 项工作区回归、Guest 发行文件脱离源码树加载均通过。[开发记录](../operations/m005-workspace-bindings-2026-12-22.json) | M0-08 按原 67 项核对源码与开发依赖，准备逐项投入估算和关键路径。正式冻结仍以 M0-01～07 证据及资源齐备为前提。 |

| 2026-12-22 | M0-08 / 逐项投入与交付入口草案 | [交付索引](DELIVERY.md)列出版本、模型、执行器试选、原 67 项的主责工作面、依赖、剩余人时估算及最长依赖链。 | **IN_PROGRESS。** macOS arm64 上按 Git 跟踪文件和原 BACKLOG 核对 67 个任务编号与名称、150 个链接、31 个 AC 编号。9 个阶段和逐项依赖无环。[开发记录](../operations/m008-delivery-index-2026-12-22.json) | M5-02 核对客户端选择不同 Harness 后，预检与实际独立工作区分配、单项取消和队列恢复是否一致。优先修复可阻断三候选并行比较的实现问题。 |

| 2026-12-22 | M5-02 / 比较及 Trial 的文件能力匹配 | [迁移 128](../../apps/control-plane/workbench-store/128-workspace-file-requirements.sql) 在专用工作区分配前按冻结任务的附件、产物评分及候选必需能力筛选。纯文本任务仍可使用符合要求的文本实例。 | **IMPLEMENTED。** macOS arm64、Node 24.22.1 类型检查与 PostgreSQL 17.11 HTTPS/JWT 调度回归通过。[开发记录](../operations/m502-file-slots-2026-12-22.json) | M5-03 让有项目读取权限的团队成员从候选原始运行预览和保存产物，沿用项目级授权与撤权校验。 |

| 2026-12-22 | M5-03 / 项目只读成员查看候选产物 | 从[候选原始运行](../../apps/desktop/src/renderer/comparison-results.tsx)进入已有文件预览、比较及保存流程。客户端校验候选、运行、快照与版本后记住只读位置，服务端按当前项目权限重新授权。 | **IMPLEMENTED。** macOS arm64、Node 24.22.1 桌面及控制面类型、工作台和文件 53 项、Electron 渲染器与 PostgreSQL 17.11 HTTPS/JWT 定向回归通过。[开发记录](../operations/m503-project-artifacts-2026-12-22.json) | M0-08 按原 67 项交付索引核对转入集中验收的条件，先确认剩余 6 项进行中和 4 项待执行任务是否还有实现缺口。只修复原退出条件要求的缺口，外部验收资源单列。 |

| 2026-12-22 | M7-02 / 交互和批测工作区容量预留 | [迁移 129](../../apps/control-plane/workbench-store/129-workspace-reservations.sql) 按宿主登记将交互与 Trial 名额分开，各自用完后可用弹性名额。单任务对比沿用交互分类，评分使用独立节点。[安装](../../deploy/private/execution.md#工作区容量预留)与 [SaaS 切换](../../deploy/saas/rollout.md#旧宿主升级)核对计划、切换票据和实际登记。 | **IMPLEMENTED。** macOS arm64、Node 24.22.1、PostgreSQL 17.11 执行和 SaaS 切换回归、类型检查及 Python 3.12 的 10 项部署测试通过。[开发记录](../operations/m702-workspace-reservations-2026-12-22.json) | M0-08 核对剩余开发依赖和集中验收入口，沿安装版下发、托管 Runner、比较和批测检查历史标记的实现限制是否已解除。 |

| 2026-12-22 | M0-08 / 原任务逐项核对与集中验收启动 | [67 项交付索引](DELIVERY.md#集中验收入口)已关联每项交付物与代表性证据。沿桌面下发、执行端、比较与批测核对了早期记录依赖的后续实现。转入集中验收，原验收阈值保留。 | **IN_PROGRESS。** 67 项编号唯一且与 BACKLOG 一致，224 个本地引用均已跟踪。核对了 62 份开发记录的源码祖先关系、4 项已有验收索引和 1 份资源快照。[开发记录](../operations/m008-transition-2026-12-22.json) | M0-02、M0-05、M0-07。复核候选契约和当前资源，恢复指定执行机后进行 Linux 契约及 VM 隔离与恢复验收。 |

### 集中验收记录

| 日期 | 任务 | 实测版本与范围 | 父任务状态 | 未决项 |
| --- | --- | --- | --- | --- |
| 2026-12-22 | M0-02 | `d5bd744f` 本机 macOS 26 arm64、Ubuntu 24.04 和 Windows Server 2025 的 Python 3.12 契约结果一致。242 个定义、105 条路径、125 个操作、620 个样例、15 个生命周期用例。Node 24.22.1 检查全部样例无差异。[契约矩阵](../operations/m002-contract-matrix-2026-12-22.json) | IMPLEMENTED | 待同源执行机与真实隔离准入。 |
| 2026-12-22 | M0-05 | `d5bd744f` Ubuntu 24.04 上 38 套 Python 组件测试通过 744 项，无跳过。[Linux 组件回归](../operations/m005-linux-components-2026-12-22.json) | IN_PROGRESS | 指定执行机连接超时，真实 VM 及故障回收待验。 |
| 2026-12-22 | M0-07 | `d5bd744f` Windows Server 2025、Ubuntu 24.04、macOS 15 Intel 的 CI 和本机 macOS 26 arm64 均通过内部包启动及渲染隔离，构建输入摘要一致。[桌面资源核验](../operations/m007-native-resources-2026-12-22.json) | IN_PROGRESS | 托管 macOS 15 契约与 macOS 26 arm64 构建仍排队。安装、签名与独立备份待验。 |
| 2026-12-22 | M0-02 / M1-06 | `3debaaf1` [代理握手与契约复验](../operations/m002-agent-compatibility-2026-12-22.json)。Runner、直连 Worker 及输入 API 检查执行代理和 Adapter。三平台契约与本机 624 个样例一致。HTTPS + PostgreSQL 覆盖握手、授权输入、文件、审批、回执恢复与停止。 | IMPLEMENTED | 需[协调升级](../../deploy/workbench/runner-api.md#execution-component-upgrade)并复验真实 Guest、Harness 与模型。 |
| 2026-12-22 | M4-06 | `815b022b` 回退演练因变更时间门槛发生冲突。按数据库实际变更时间出具测试回执，加入过期拒绝用例后完整联测通过，见[代理握手与契约复验](../operations/m002-agent-compatibility-2026-12-22.json)。 | IMPLEMENTED | 实际切换、恢复与回退未验。 |
| 2026-12-22 | M0-07 | `3debaaf1` [同源原生构建](../operations/m007-component-builds-2026-12-22.json)。四组合均确认未签名包启动与隔离。前一批两个托管 macOS 作业最终取消。 | IN_PROGRESS | 指定服务器连接、真实桌面、签名和独立备份资源未齐。 |
| 2026-12-22 | M0-05 / M7-04 | `ed6c070c` [Guest 基础盘准入](../operations/m005-guest-admission-2026-12-22.json)。两个真实提交的 Guest 配合稀疏空盘复现旧版被放行，修复后只允许文件内容与候选版本一致的基础盘。本机 14 项与 Ubuntu 组件 CI 通过。 | IN_PROGRESS / IMPLEMENTED | 指定服务器未连通，真实升级、VM 隔离、停止回收及回退仍待验。 |
| 2026-12-22 | M1-06 | `07d18ed3` AC-04 [指令丢失回执复验](../operations/m106-ac04-receipt-2026-12-22.json)。真实 PostgreSQL 与 HTTPS 测试客户端覆盖入队后回滚、并发同键提交、提交后断开连接、按原键核对、重发与异内容冲突。 | IMPLEMENTED | 指定环境的安装版断线重启、原生执行及权限和版本窗口待验。 |
| 2026-12-22 | M1-06 / M1-04 / M2-06 | `2ccdccdf` [桌面进程恢复与授权](../operations/m106-desktop-recovery-2026-12-22.json)。修复本人只读时无法核对已受理任务。两进程测试覆盖带附件提交、丢失响应、历史事件裁剪、读取完整回复。同键重发仍需发送权限。已核对[Linux 联测](https://github.com/StateKnot/Harniqo/actions/runs/51094303555)。 | IMPLEMENTED | 指定服务器未同步，待真实安装版、原生执行和 API 重启。 |
| 2026-12-22 | M1-02 | `b5bf29db` 修复存储测试漏用迁移和直接替换部署修订的问题，按 000～129 顺序核对旧记录、并发发布、排空及原登记恢复。本机 PostgreSQL 17.11 存储集成 6 项通过，见[桌面进程恢复与授权](../operations/m106-desktop-recovery-2026-12-22.json)。 | IMPLEMENTED | 真实对象存储、备份及完整站点恢复待验。 |
| 2026-12-22 | M2-06 / M3-02 / M1-06 | `711c8691` [分支回执与续聊](../operations/m206-branch-recovery-2026-12-22.json)。Electron 窗口复现并修复回执恢复后仍指向主会话、重查被拒后缺少核对入口。覆盖原分支续发、草稿隔离、权限和同键回查。渲染器类型检查、窗口回归、桌面业务进程 10 项通过。 | IMPLEMENTED，受控接口。 | 指定服务器与安装版重启，核对原生身份、真实权限及调用次数。 |
| 2026-12-22 | M2-05 / M2-06 / M3-03 | `8cbb417b` [审批中断恢复与待办定位](../operations/m303-approval-recovery-2026-12-22.json)。两次强制中断 API，实际 Worker 重启，PostgreSQL、HTTPS 与独立桌面审批进程核对原事件、待办、决定、防重放与终态。受控执行启动一次。 | IMPLEMENTED | 指定环境安装版与真实工具审批、VM 隔离及故障验收。 |
| 2026-12-22 | M3-06 / M3-04 / M3-03 | `8b313c31` [审批中断恢复与待办定位](../operations/m303-approval-recovery-2026-12-22.json)。修复查看待办误定位到过去的提问或审批。隔离 Electron 窗口已复验当前提问、有效审批、过期提示及焦点。 | IMPLEMENTED | 三端安装版通知、后台重开和辅助功能。 |
| 2026-12-23 | M1-02 / M2-07 / M7-03 | `bf5e5474` [同一任务的文件恢复](../operations/m102-paired-files-2026-12-23.json)。macOS arm64 上运行 Linux amd64 PostgreSQL 与 SeaweedFS。Worker 中断后单次写入，移除源卷后新卷恢复 1 份输入、1 份产物共 68 字节。核对原 ID、快照、尝试、内容与跨账号拒绝，类型检查通过。 | IMPLEMENTED，执行器受控。 | 指定环境安装版、真实工作区与隔离、异地全站恢复和 RPO/RTO。 |
| 2026-12-23 | M3-06 / M5-03 / M6-03 | `11051a92` [跨页定位待办](../operations/m306-pending-navigation-2026-12-23.json)。修复任务中心仅在当前页查找的问题。运行、对比和批测可定位有效请求并返回。macOS arm64 渲染器类型检查与隔离 Electron 窗口通过，覆盖旧尝试、跨页、停止查找、迟到响应、草稿及筛选保持。 | IMPLEMENTED，受控接口。 | 指定服务器真实身份及审批、三端安装版、正式候选与批测。 |
| 2026-12-23 | M4-03 / M4-07 | `37dd9461` [OpenCode 原生审批与续聊](../operations/m403-native-adapter-2026-12-23.json)。修复拒绝写入后状态未知导致会话无法继续。断网 Linux amd64、原生 1.19.5、受控模型通过丢回执恢复、续聊、文件允许与拒绝、取消及 90 项回归。 | IMPLEMENTED | 指定服务器生产镜像、目标模型、安装版、故障隔离和正式准入。 |
| 2026-12-23 | M5-03 / M5-06 | `97241390` [对比候选失效恢复](../operations/m503-candidate-recovery-2026-12-23.json)。修复展开后记录失效导致无法返回、清理后旧事件仍显示。macOS arm64 渲染器类型检查与隔离 Electron 窗口复验通过，含迟到分页、重试、保留其他结果和项目撤权。 | IMPLEMENTED（M5-03） / IN_PROGRESS（M5-06） | 三端安装版与三个正式 Harness 的 AC-17 实测。 |
| 2026-12-23 | M6-06 / M6-07 / M6-08 | `39cf9032` [批测账单与执行归属](../operations/m606-ledger-identity-2026-12-23.json)。修复报告和试验明细接受其他重试或评分账单的问题。对账导出逐笔复算。macOS arm64 主进程、隔离 Electron、180 项合成基线、重跑及故障样本回归通过。 | IMPLEMENTED（M6-06 / M6-07），IN_PROGRESS（M6-08） | 三端安装版、真实基线及独立故障实验、用量与结算。 |
| 2026-12-23 | M1-04 / M1-02 / M8-04 | `29e0a97a` [AC-27 连接复用与跨项目外键](../operations/m104-ac27-pool-2026-12-23.json)。本机 PostgreSQL 17.11 的真实运行角色在同一后端连接切换三组身份，提交及回滚均清除上下文，缺失与混配身份无数据，两次越界事件写入均触发 23503。控制面类型检查、工作台集成通过。 | M1-04 IMPLEMENTED | 指定服务器复验、三端跨组织访问与撤权待验 |
| 2026-12-23 | M2-06 / M2-05 | `522477c5` [派发与停止竞态、事件补取](../operations/m206-stop-replay-2026-12-23.json)。修复 Worker 等锁后仍引用旧停止指令快照的问题。本机 PostgreSQL 17.11 确认派发直接取消、写入事务编号逆序时按序补取、过期游标与终态快照恢复。控制面类型检查及执行集成通过。 | IMPLEMENTED | 指定站点安装版断线、执行中停止、故障隔离与容量仍待验 |
| 2026-12-23 | M2-06 / M3-07 / M3-03 / M3-04 | `867e3c5e` [桌面回复中断与待办恢复](../operations/m206-client-stream-2026-12-23.json)。修复多字节字符中断、同一运行多次缺口、旧快照重复请求和补齐后状态不返回。macOS arm64 桌面主进程类型检查及 72 项回归通过，本机 HTTPS 实测两次从游标 5 恢复，未再次下发。 | IMPLEMENTED | 指定环境安装版重开、重新登录、三端断网与真实待办仍待验 |
| 2026-12-23 | M2-07 / M3-05 / M7-07 | `2fab7653` [AC-31 下载撤权、损坏与恢复](../operations/m207-download-revocation-2026-12-23.json)。本机 PostgreSQL 17.11、SeaweedFS、HTTPS 实测部分传输后移除成员，903 ms 内断流并拒绝旧凭据续传。修复存储损坏误报、桌面失效记录提示与中断后的旧预览。源卷移除后还原、17 项服务端和 60 项桌面回归、隔离窗口通过。 | IMPLEMENTED | 指定环境安装版端到端、真实审批与多并发大文件撤权待验 |
| 2026-12-23 | M3-03 / M3-04 | `02583eeb` [审批后的实际文件写入与迟到待办](../operations/m303-tool-effects-2026-12-23.json)。桌面避免旧轮询恢复已处理动作及澄清并发提交。43 项工作台测试通过。HTTPS 集成在受控网关下调用项目注册的文件工具，拒绝后无文件，旧参数返回 410，重新批准后核对文件和审计。 | IMPLEMENTED | 指定站点安装版、真实原生网关、跨执行实例与其他 Harness 仍待验 |
| 2026-12-23 | M3-04 用户输入 | `4d99405d` [执行尝试与附件草稿恢复](../operations/m304-draft-recovery-2026-12-23.json)。切换提问不带入另一执行的回答，附件额度不足可续传或返回编辑。实测 16 个待上传名额用尽后没有创建 Run，旧执行未派发回答。Electron、类型、HTTPS 和串行 64 项桌面回归通过。 | IMPLEMENTED | 指定站点安装版、真实模型与执行重建仍待验。MCP 回调并行失败一次，独立和串行通过，原因待核实。 |
| 2026-12-23 | M3-05 文件体验 | `5ba77f43` [预览、比较和另存](../operations/m305-preview-save-2026-12-23.json)。修复空白封面阻断翻页、切换基准后的过期预览和另存未绑定版本。生成的三种 Office 文档、隔离 Electron、21 项文件与 5 项桌面权限测试通过。 | IMPLEMENTED | 仍需指定环境真实产物和三端安装版的预览、另存及撤权联验。 |
| 2026-12-23 | M3-06 任务中心 | `1ca55edc` [撤权、断网与恢复](../operations/m306-task-revocation-2026-12-23.json)。修复旧任务摘要、迟到轮询和失效提醒。47 项桌面回归、隔离 Electron 和 HTTPS/JWT 集成通过，撤权后旧缓存、游标和搜索均未返回记录，重新授权后未读状态不变。 | IMPLEMENTED | 仍需指定站点多账号真实任务、三端安装版通知权限和交互验收。 |
| 2026-12-23 | M3-07 失败与恢复 | `a8a54509` [重跑丢回执与重复投递](../operations/m307-rerun-recovery-2026-12-23.json)。切换任务后可找回原请求，阻止并发重跑和旧快照重新开放入口。62 项桌面回归、隐藏 Electron、HTTPS/JWT 与受控执行端通过，同一提交并发投递两次仅新增一个执行尝试。 | IMPLEMENTED | 仍需指定站点、三端安装版和真实执行端失联及取消竞态验收。 |
| 2026-12-23 | M4-01 目录与能力 | `01b1d971` [版本能力与部署审批](../operations/m401-deployment-capabilities-2026-12-23.json)。迁移 130 修复预绑定部署漏报审批禁用。隐藏 Electron、HTTPS/JWT 与 PostgreSQL 通过，覆盖三种受控 Harness 的七组部署组合，Octop 文件通道未就绪时拒绝下发。 | IMPLEMENTED | 指定站点迁移、真实版本及模型、三端安装版和 AC-15 正式组合待验。 |
| 2026-12-23 | M4-02 OpenClaw | `aa18fb34` [物理会话与回复归属](../operations/m402-openclaw-turn-ownership-2026-12-23.json)。拒绝冲突的会话事件和回执，避免重复指令误取上轮结果。42 项回归与受控 HTTPS 集成通过，两种配置各创建一个会话并发送两次，补齐证据后按轮返回对应回复和用量。 | IMPLEMENTED | 待指定环境的固定原生版本、实际模型、安装版、隔离、文件与取消验收。 |
| 2026-12-23 | M4-03 OpenCode | `bb1bed28` [OpenCode 会话和文件复核](../operations/m403-opencode-session-policy-2026-12-23.json)。阻止会话配置变更、越界读取和未经确认的写入结果被当成成功。24 项专项、桌面主进程、隐藏 Electron 和 HTTPS 集成通过。八个受控失败样例均核对诊断及空产物列表。 | IMPLEMENTED | 固定原生服务、真实模型、宿主文件隔离和停止、三端安装版待验。 |
| 2026-12-23 | M4-04 Octop | `a472722b` [Octop 本轮身份和用量](../operations/m404-octop-turn-identity-2026-12-23.json)。34 项适配器、5 项离线委派计量及受控 HTTPS 工作台通过。覆盖指令、续聊、取消、模型冲突、文件审批、重开和计量未知。同步三份适配器源码摘要，发布清单及 5 项演练检查通过。 | IMPLEMENTED | 待指定站点和安装版、实际服务、SDK 和 ACP 分别验证，含故障恢复、外层与内层真实用量及费用。 |
| 2026-12-23 | M4-05 配置/扩展 | `edfd2fc2` [配置快照与 MCP 授权](../operations/m405-consent-availability-2026-12-23.json)。迁移 131 和桌面端区分个人未授权与工具不可用。受控 HTTPS、PostgreSQL、主进程和隐藏 Electron 通过。模型与工具切换后历史快照和回复不变，旧模型请求被拒。撤销安装后下发返回 422 且无新增任务。 | IMPLEMENTED | 站点升级、真实供应商与 OpenBao、物理 VM 隔离及三端安装版仍待验。 |
| 2026-12-23 | M4-06 生命周期 | `b0c7cd62` [切换与回退](../operations/m406-rollout-readiness-2026-12-23.json)。撤销目标版本或 MCP 安装后就绪数从 3 降为 0，禁止完成，零成员仍可发起回退。受控工作台、桌面、类型、契约通过。指定服务器只读核对 6 项已应用，隔离空库验证后续 127 项的回滚、提交与重放。 | IMPLEMENTED | 待独立备份与恢复、现场升级、真实多成员切换故障、外部服务权限和三端安装验收。 |
| 2026-12-23 | M4-07 / M4-02 | `4e2dd703` [OpenClaw 原生下发与恢复](../operations/m407-native-openclaw-2026-12-23.json)。指定主机断网镜像验证普通权限、重开续聊、丢回执单次执行、文件允许和拒绝、取消。39 项专项及类型通过。受控工作台两组 OpenClaw 通过，本机全套在后续用例超时。 | IMPLEMENTED | 测试模型，未计入正式组合。安装版、真实模型、故障隔离及三种正式准入待验。 |
| 2026-12-23 | M4-07 / M4-02 | [0345f0f4 的 Linux 多集成回归](https://github.com/StateKnot/Harniqo/actions/runs/51218719329)通过，含本机在后续用例超时的工作台套件。 | IMPLEMENTED | 保留本机超时记录。未计为真实模型或正式准入。 |
| 2026-12-23 | M0-05 / M2-02 | `ff7d24ec` [Hermes 断网 KVM 基础盘](../operations/m005-sealed-base-2026-12-23.json)。构建、封存和全盘复核通过。错误 Adapter 和旧安装脚本被拒，域清单复原。 | IN_PROGRESS / IMPLEMENTED | 未部署，真实工作区网络、故障、文件隔离、配额和停止待验。 |
| 2026-12-24 | M2-02 / M0-05 | `5c833e39` [修复工作区启动顺序](../operations/m202-guest-boot-2026-12-24.json)。原 KVM 冷启动止于就绪检查，Ubuntu 24.04 systemd 复现启动任务被删除，修复后无循环。13 项基础盘与验收回归、2 项 Guest 回归通过。 | IMPLEMENTED / IN_PROGRESS | 现场 SSH 未通，须重新封盘、双虚机下发并验收真实执行与回收。 |
| 2026-12-24 | M2-06 / AC-06 | `4f2375ff` [工作台历史与断线恢复](../operations/m206-history-refresh-2026-12-24.json)。macOS arm64 Electron 受控接口复现并修复翻页重试和滞留订阅。补读详情一次，保留草稿，无重复下发。23 项主进程回归和桌面类型检查通过。 | IMPLEMENTED | 安装版与真实服务断网、重启重登、游标过期、权限和大事件仍待验收。 |
| 2026-12-24 | M3-03 / M3-04 · AC-06、AC-10 | `423aac19` [刷新部署时保留审批进度和澄清草稿](../operations/m304-inbox-refresh-2026-12-24.json)。macOS arm64 Electron 受控接口复现并修复两处状态丢失。验证无自动重发、原键重试、跨执行隔离及项目撤权清空。7 项主进程回归及桌面类型通过。 | IMPLEMENTED | 草稿仅限当前项目内存。安装版、真实权限与执行端、服务重启和审计待验。 |
| 2026-12-24 | M0-05 / M2-02 / M2-07 | `6e280c1e` 封盘时核对 Hermes 启动器和工具模块，`3c2ff6a4` 修正临时证书，`1be3d4c4` [双虚机文件指令复验](../operations/m202-hermes-pair-2026-12-24.json)。冷启动、拒绝错误工作区、读文件、回复匹配、回执找回、写进程退出及两域回收通过。 | IN_PROGRESS / IMPLEMENTED / IMPLEMENTED | 模型响应受控，未改常驻服务。生产网关、真实模型、安装版、跨租户隔离、故障和停止证明仍待验。 |
| 2026-12-26 | M2-05 / M2-08 · AC-08 | `2c589469`、`875b0e68` [模型回复中停止任务与重开](../operations/m205-stream-stop-2026-12-26.json)。macOS arm64 两个独立 Node 进程加载桌面主进程代码、HTTPS 工作台、实际网关模块及 PostgreSQL 17.11。取消后上下游中断，旧请求和工具均被拒，确认停止后仍保留一笔未确认用量。 | IMPLEMENTED | 上游、Guest 和宿主停止证明受控。指定主机未连通。安装版、真实模型与 VM 停止竞态、账单对账待验。 |
| 2026-12-26 | M3-06 / M2-06 · AC-06、AC-08 | `a530a10f` [任务中心断线恢复](../operations/m306-task-reconnect-2026-12-26.json)。刷新部署后保留同项目搜索、分页和选中项，恢复时重读详情，任务离开筛选后可按编号找回。macOS Electron 受控回归、19 项主进程检查及三组类型检查通过。 | IMPLEMENTED | 未写入磁盘，未更新安装版。真实网络、重登、权限变化和三端系统通知待验。 |
| 2026-12-26 | M5-03 / M5-02 · AC-17、AC-25 | `8d93f68a` [对比重连恢复](../operations/m503-comparison-reconnect-2026-12-26.json)。修复刷新部署后丢失原对比。macOS arm64 Electron 受控验证原候选恢复、自动与手动重试、切换项目与会话、撤权及快照不一致。两项主进程检查和三组类型检查通过。 | IMPLEMENTED | 仅限当前登录期间。指定主机未连通。安装版、跨端、真实三 Harness 并行与失败取消后重跑待验。 |
| 2026-12-26 | M5-06 / M5-05 · AC-17 | `71587031` [失败、取消与对比导出](../operations/m506-comparison-export-2026-12-26.json)。macOS arm64 独立桌面进程通过 HTTPS 与 PostgreSQL 17.11 回读两个候选，复核选择重试、部分回复与产物摘要、工具事件数和未知费用。错误报告拒绝写盘。44 项工作台测试及 Electron 受控回归通过。 | IN_PROGRESS | 候选终态和产物元数据受控。真实三候选隔离、成功候选保留、预设变更与重跑、三类任务及三端安装版待验。 |
| 2026-12-26 | M6-06 / M6-08 · AC-18、AC-21 | `35adbbf4` [批测分母与跨页追溯](../operations/m606-experiment-reconciliation-2026-12-26.json)。独立桌面进程经 HTTPS 与 PostgreSQL 17.11 核对 120 项取消、60 项不兼容、六页账单及一条运行轨迹。47 项桌面与离线检查、Electron 首次和最终评分筛选通过。 | IMPLEMENTED / IN_PROGRESS | 探索实验未调用模型，界面重试为独立样例。指定主机未连通，三种正式 Harness 的 180 项基线、重跑、故障及真实费用待验。 |
| 2026-12-26 | M6-07 / M6-08 · AC-19 | `efbd4875` [固定版本重跑与历史差异](../operations/m607-fixed-rerun-2026-12-26.json)。macOS arm64 桌面主进程经 HTTPS 与 PostgreSQL 17.11 验证文件能力变化拦截、保存回执丢失重试、原始清单不变及两份计划共 360 个独立试验编号。隔离 Electron 验证逐部署差异，47 项主进程与离线检查通过。 | IMPLEMENTED / IN_PROGRESS | 新实验仅保存，未启动。指定主机实装、执行中变更、真实重跑与费用待验。 |
| 2026-12-26 | M7-05 · AC-22 | `5a6fca4a` [待结笔数与账单核对](../operations/m705-pending-ledger-2026-12-26.json)。macOS arm64 上临时 PostgreSQL 17.11 复核取消转待结、原预留、重复入账、更正及账户差异。五份接口快照、45 项工作台测试和隔离 Electron 检查通过。 | IMPLEMENTED | 使用本机缓存镜像，未验证发行镜像。指定主机 SSH 未能连接，真实账单、在途执行、重启和三端安装版待验。 |
| 2026-12-26 | M7-06 · AC-07、AC-22、AC-30 | `e918a696` [直连 Worker 失联与恢复](../operations/m706-direct-worker-2026-12-26.json)。macOS arm64、临时 PostgreSQL 17.11 与 HTTPS 工作台。Worker 进程被终止后原工具仍在运行，绑定过期可见，恢复后保留同一尝试和名额。审批、文件写入及终态通过。模拟 VM 另验无停止证明时保留资金和模型额度。 | IMPLEMENTED | 实际 VM 故障、旧进程回归、供应商账单、生产容量和告警送达仍待验。 |
| 2026-12-26 | M7-07 · AC-03、AC-26、AC-31 | `3903426a` [诊断保存与清理撤权](../operations/m707-diagnostic-retention-2026-12-26.json)。轨迹或历史清理后旧预览失效，撤权时取消保存也清除预览。52 项桌面测试、隔离 Electron 及临时 PostgreSQL 17.11 与 HTTPS 联调通过。新预览和保存字节一致，撤权后刷新未复用旧缓存，原订阅在 5 秒内关闭。 | IMPLEMENTED | 保存框由测试回调驱动。三端安装版、真实存储删除与备份恢复待验。 |
| 2026-12-26 | M8-04 · AC-26 | `6fad9d65` 与 CI 合并提交文件树相同。[三端四份内部归档](../operations/m804-native-archives-2026-12-26.json)按平台核对摘要、142 个输入、包内外清单、声明、MIT 正文和每包 35 个应用文件。Windows 的 Chromium 声明额外包含两项平台材料。 | IN_PROGRESS | 仅验证内部构建与打包启动。正式安装、签名、原生二进制和离线镜像复核、隔离与发行批准待验。 |
| 2026-12-26 | M3-01 / M1-07 / M3-02 · AC-05、AC-06、AC-09 | `7d85ad71` [登录首屏与两轮下发](../operations/m301-command-view-2026-12-26.json)。登录后优先展示项目、部署、指令及附件。受理后定位运行，续接能力未知时仅提供返回输入框。macOS arm64 隔离 Electron 三种尺寸及五个 TypeScript 项目通过。 | IMPLEMENTED | 桌面接口使用合成数据。指定主机 SSH 两个入口超时。实装、真实续聊、长历史及并发验收待执行。 |
| 2026-12-26 | M3-03 · AC-10、AC-03 | `37c03840` [双人审批与撤权](../operations/m303-approval-conflict-2026-12-26.json)。macOS arm64、临时 PostgreSQL、HTTPS 和受控网关验证相反决定、重复提交、撤权、两次 API 中断恢复和实际文件内容。桌面主进程 45 项、Electron 合成接口和五项类型检查通过。 | IMPLEMENTED | 指定服务器两条 SSH 路径超时。实装、多 Harness、真实身份及隔离验收待执行。 |
| 2026-12-26 | M3-04 · AC-03、AC-06 | `c858b3b2` [提问撤权与草稿恢复](../operations/m304-answer-access-2026-12-26.json)。macOS arm64 下五项类型检查、45 项工作台测试及隔离 Electron 回归通过。失效问题不会重复请求，撤权后同项目草稿消失，断网恢复沿用原提交标识。 | IMPLEMENTED | 本次使用合成 HTTP 与桌面接口。指定站点真实身份接管、三端安装版及完整任务恢复仍待验。 |
| 2026-12-26 | M3-05 · AC-11、AC-31 | `57d372cf` [多文件另存与预览失效](../operations/m305-save-status-2026-12-26.json)。macOS arm64 渲染与测试类型、21 项文件测试及隔离 Electron 回归通过。另存确认归属具体文件，校验异常后不再展示旧对比。 | IMPLEMENTED | 本次使用受控响应。三端安装版、原生保存框及真实站点撤权仍待验。 |
| 2026-12-26 | M4-02 / M4-01 / M4-07 · AC-09、AC-10、AC-15 | `8202be7b` [OpenClaw 网关重启和历史回退](../operations/m402-gateway-restart-2026-12-26.json)。macOS arm64 上以官方 Linux amd64 容器、脚本 HTTPS 模型验证重启续聊、审批、回执恢复和取消。独立 PostgreSQL 工作台验证历史回退后拒绝第三次发送。41 项适配与执行检查、2 项接口测试、桌面拒绝提示和版本核对通过。 | IMPLEMENTED | 仅核对最近一轮，证据不足时拒绝续聊。指定主机 SSH 两个入口超时。正式模型、安装版、隔离与执行中重启仍待验。 |
| 2026-12-26 | M4-03 · AC-09、AC-10、AC-15 | `41de6cc9` [OpenCode 重启与续聊](../operations/m403-reply-continuity-2026-12-26.json)。macOS arm64 上 Linux amd64 原生 OpenCode 两次空闲重启、隐藏回复后禁止发送与历史恢复通过。独立 PostgreSQL 工作台核对托管、外部接入及文件审批三种配置。115 项回归与 2 项接口测试通过。 | IMPLEMENTED | 只验证最近一轮。指定主机 SSH 超时，生产镜像、真实模型、安装版和隔离待验。 |
| 2026-12-26 | M4-04 · AC-16 | `c3ce8db3` [Octop 长会话与身份复核](../operations/m404-thread-history-2026-12-26.json)。修复投影历史超过 200 条时续聊中断，以及翻页或回读期间用户、专家、模型变化后仍提交指令、批准或发布回复。macOS arm64 上 38 项受控测试及 2 项 PostgreSQL 工作台集成通过。 | IMPLEMENTED | 保留 50 页限制及独占专家要求。指定服务器 SSH 转发超时。实装与真实服务、SDK、ACP 的重启、模型及费用归属分开待验。 |
| 2026-12-26 | M4-05 · PR-01、AC-03 | `7aabfcef` [原任务的配置明细](../operations/m405-run-settings-2026-12-26.json)。迁移 133 按任务固定版本与摘要返回五类设置。macOS arm64 上 630 个契约样例、61 项桌面回归、隔离 Electron 和 PostgreSQL 17.11 工作台 2 项集成通过。发布后回读旧任务，换任务、组织或用户均未越权。 | IMPLEMENTED | 配置模型与实际回执分开。11 服务器 SSH 超时。未升级常驻服务或安装版，指定环境和真实供应商待验。 |
| 2026-12-27 | M4-06 · AC-14、AC-24 | `a97262f1` [多成员升级和回退](../operations/m406-member-transfer-2026-12-27.json)。隔离 Electron 验证自动刷新和断线保护。临时 PostgreSQL 17.11、HTTPS 工作台 2 项测试通过。两名成员分别下发和取消，升级和回退后均只读到各自原指令，工作区归属匹配。 | IMPLEMENTED | 原生启动前取消，文件内容和心跳受控。指定服务器 SSH 超时。安装版、真实运行中任务、跨机切换及独立备份恢复待验。 |
| 2026-12-27 | M4-07 / M4-03 · AC-15 | `8abd8f6d` [共享 Worker 故障隔离](../operations/m407-worker-isolation-2026-12-27.json)。临时 PostgreSQL 和 HTTPS 工作台验证启动时隔离缺失证书、OpenClaw 等待期间 OpenCode 两轮对话、原任务恢复无重发、模型不符时停止接单和原任务明确失败。 | IMPLEMENTED | 原生服务和模型受控。指定主机 SSH 超时，执行镜像、安装版、正式准入和生产故障隔离待验。 |
| 2026-12-27 | M5-01 / M5-02 · AC-17 | `46d6b3b8` [对比预算与冻结快照](../operations/m501-comparison-budget-2026-12-27.json)。修复项目或组织额度不足仍允许提交的问题。临时 PostgreSQL 17.11、HTTPS 工作台 2 项测试和隔离 Electron 回归通过。覆盖金额精度、预检后竞争、拒绝后同键重试和历史回看。 | IMPLEMENTED | 双候选受控验证。指定服务器 SSH 超时，三种正式 Harness、安装版和实际隔离待验。 |
| 2026-12-27 | M5-02 · AC-17 | `69bf707d` [三个候选并行与结果保留](../operations/m502-comparison-isolation-2026-12-27.json)。临时 PostgreSQL 17.11、HTTPS 工作台 2 项测试通过。三个独立工作区使用同一输入。失败和取消后，OpenClaw 只收到一次指令，Worker 停止后仍能读取输出，其他未授权成员读取被拒绝。 | IMPLEMENTED | Octop、OpenCode 终态由测试写入，OpenClaw 网关受控。真实三种 Harness、文件与记忆隔离、修改预设重跑、安装版待验。 |
| 2026-12-27 | M5-03 / M5-04 · AC-17、AC-22 费用展示 | `29bbfa78` [候选进度与费用总览](../operations/m503-comparison-costs-2026-12-27.json)。macOS arm64 渲染器类型检查和隔离 Electron 回归通过。复现并修复取消后仍显示执行中的旧指标。验证从总览定位失败候选、保留取消费用、延迟对账刷新、不同币种和精度分开、未知与实际零额区分。 | IMPLEMENTED | 桌面接口与金额受控，指定站点 SSH 超时。真实三种 Harness、供应商账单、安装版与跨端待验。 |
| 2026-12-27 | M5-05 · AC-17 | `dbadfe55` [重跑回执恢复](../operations/m505-rerun-recovery-2026-12-27.json)。macOS arm64，桌面 56 项、隔离 Electron、HTTPS 工作台与临时 PostgreSQL 17.11 两项测试通过。预设第 3 版下按原第 1 版重跑，原结果保留。第二进程只读查询，错来源 404、越权 403，重试被预算拒绝后仍可找回回执。 | IMPLEMENTED | 指定服务器 SSH 超时。真实三种 Harness、安装版、工作区隔离与费用对账待验。 |
| 2026-12-27 | M5-06 · AC-17、AC-22 | `e23ac37b` [候选指标与账单核对](../operations/m506-export-measurements-2026-12-27.json)。macOS arm64，桌面 56 项、HTTPS 工作台和临时 PostgreSQL 17.11 两项测试通过。失败和取消的候选与导出逐项一致，保留 25 条工具启动、一个产物和未知费用。桌面用例验证缺失指标、账单冲突、延迟结算、裁剪和更正。 | IN_PROGRESS | 正式三种 Harness、文件与代码任务、审批放行和拒绝、真实账单及安装版待验。 |
| 2026-12-27 | M6-01 | `100d2500` [任务集摘要与权限核对](../operations/m601-dataset-integrity-2026-12-27.json)。macOS arm64，桌面 56 项、HTTPS 工作台与临时 PostgreSQL 17.11 两项测试通过。核对两版 20 项任务集、重复发布复用、维护者与只读及执行成员的样本和评审细则可见性。客户端拒绝错摘要及损坏附件。 | IMPLEMENTED | 只核对获准读取的字段。目标站点、三端安装版、分发许可终审和真实矩阵待验。 |
| 2026-12-27 | M6-02 · AC-18 / AC-19 | `cf927c58` [矩阵筛选与清单核对](../operations/m602-matrix-integrity-2026-12-27.json)。macOS arm64，桌面 56 项、隔离 Electron、HTTPS 工作台与临时 PostgreSQL 17.11 两项测试通过。拒绝清单摘要错误、重复任务和重复项兼容性冲突。实测组合筛选定位第 180 与 174 项，180 个试验与报告逐项一致。 | IMPLEMENTED | 受控探索实验，120 项取消、60 项不兼容，未调用模型。三端实装、真实基线、故障与固定版本重跑待验。 |
| 2026-12-27 | M6-03 · AC-18 / AC-22 | `7d3f4068` [实验控制回执恢复](../operations/m603-control-recovery-2026-12-27.json)。macOS arm64，桌面专项 2 项、隔离 Electron、HTTPS 工作台与临时 PostgreSQL 17.11 两项测试通过。暂停提交后丢弃响应，刷新一次恢复暂停状态和原 Run，180 项计划保留，用量仍为一次准入。无权及登录失效时停止操作。 | IMPLEMENTED | 暂停经 HTTPS，启动与取消中断在桌面接口注入。真实故障、全站重启、容量与供应商对账待验。 |
| 2026-12-27 | M6-04 · AC-18 / AC-19 | `62d5645c` [回执与桌面轨迹核对](../operations/m604-trace-reconciliation-2026-12-27.json)。受控 Runner 核对输出，另在原生启动前取消的试验核对恢复回执、版本、输入、空输出及终态序号。修复跨尝试和跨类型事件关联。 | IMPLEMENTED | Linux 实装和三种正式 Harness 基线待验。 |
| 2026-12-27 | M6-05 · AC-20 / AC-21 | `56e97539` [评分冲突与试验身份](../operations/m605-grade-identity-2026-12-27.json)。评分文件、人审材料和报告核对同一试验。桌面回归及隔离 Electron 验证冲突筛选和逐项检查。复用同轮后端受控结果核对主评分不被覆盖、评分异常分列。 | IMPLEMENTED | 真实评分 VM 隔离、模型评审、现场恢复与安装版导出待验。 |
| 2026-12-27 | M6-06 · AC-18 / AC-21 | `37833af6` [从分歧组追到原始运行](../operations/m606-source-drilldown-2026-12-27.json)。报告绑定运行快照，按主评分区分首次与最终分歧组。桌面专项与 Electron 验证编号定位、分歧组和附加评审异常。HTTPS 与临时 PostgreSQL 读回 180 项、6 页账单及 4 条事件。 | IMPLEMENTED | 120 项取消、60 项不兼容，受控联调不计入真实基线。 |
| 2026-12-27 | M6-07 / M6-08 · AC-19 / AC-21 / AC-22 | `f9bd54a1` [重跑预留与候选核对](../operations/m607-rerun-budget-2026-12-27.json)。初次预检、重跑和离线读取核对预留。工作台 46/47 首轮通过，单独放行回环后 MCP 回调用例通过。离线对账 4 项通过，含合成的 180 项基线、独立重跑和五种故障。 | M6-07 IMPLEMENTED，M6-08 IN_PROGRESS | 本轮新预算检查使用受控数据。仍待真实基线、故障验收和账单复核。 |
| 2026-12-27 | M7-01 · AC-23 / AC-26 | `1443771c` [私有执行节点登记](../operations/m701-private-enrollment-2026-12-27.json)。控制机签发单次票据和独立摘要，执行机校验后生成各角色配置。macOS 10 项配置测试、PostgreSQL 17.11 与 Runner API 联调及文档计划生成通过。 | IMPLEMENTED | 两条 SSH 路径超时。新版双包、隔离安装、真实身份及客户端对话和实验待验。 |
| 2026-12-27 | M7-02 · AC-23 | `14d6ec8e` [评分登记与令牌受众](../operations/m702-tenant-enrollment-2026-12-27.json)。复现并修复 8 个错误输入被接受的问题。配置回归 9 项通过，缺固定镜像跳过 1 项。核对入口生成器、测试、样例及原日志摘要后复用已有 Nginx 检查记录。 | IMPLEMENTED | 配置检查未覆盖真实 OIDC、跨租户隔离、过载或故障切换。 |
| 2026-12-27 | M7-03 · AC-24 | `e42097ad` [任务附件和产物恢复](../operations/m703-task-recovery-2026-12-27.json)。复现附件丢失被误判成功并修复。30 项回归通过。删除临时源卷，以 PostgreSQL 物理备份和 SeaweedFS 冷备还原，HTTPS 读取回复、原始附件和产物与灾前一致。未共享账号访问均返回 404。 | IMPLEMENTED | 本机同故障域、受控身份和执行器。待独立介质、正式身份、真实工作区与评分、基线规模及 RPO/RTO 验收。 |
| 2026-12-27 | M7-04 · AC-14 | `e5d16d3b` [旧平台指令下发与版本拒绝](../operations/m704-desktop-compatibility-2026-12-27.json)。当前桌面主进程使用测试版本号连接历史控制面，选项目、读能力、提交一次并从历史核对同一任务。98 项回归通过，重叠握手误发从 1 次降为 0 次。隐藏窗口验证版本提示和草稿保留。 | IMPLEMENTED | 受控身份与临时库，未执行模型。待三端安装包、站点升级排空和匹配备份回退验收。 |
| 2026-12-27 | M7-05 · AC-22 | `41e3cae3` [并发账单更正与断连重试](../operations/m705-overlapping-corrections-2026-12-27.json)。临时 PostgreSQL 17 复现排队更正重复计入前一笔金额，修复后账户与账单差额由 4 美元降至 0。提交前断连回滚、重放历史回执、过期更正拒绝通过。 | IMPLEMENTED | 合成账单。待真实供应商、控制面重启及跨主机在途占用验收。 |
| 2026-12-27 | M7-06 · AC-07、AC-22、AC-30 | `4968e00a` [失联 Runner 离线停止证明与迟到回执](../operations/m706-offline-stop-2026-12-27.json)。12 项回归通过，真实 SQLite 导出与临时 PostgreSQL 恢复命令联调，未验证停止前保留写入权，恢复回执重放未重复执行。迟到模型响应只确认一次，资金仍待结算。 | IMPLEMENTED | 模拟 VM 与测试签名。真实宿主、模型账单、站点告警及容量待验。 |
| 2026-12-27 | M7-07 · AC-03、AC-31 | `17e2abad` [任务导出取消与撤权](../operations/m707-export-access-2026-12-27.json)。修复取消保存后旧预览可复用及撤权刷新失败仍显示旧任务。70 项桌面回归、隔离 Electron 及临时 PostgreSQL 17 通过。取消期间撤权后复查返回 403，零归档下载。 | IMPLEMENTED | 保存框由回调驱动，存储字节受控。待三端实装、对象流和外部备份验收。 |
| 2026-12-27 | M8-01 · AC-25 | `e366c0c6` [更新中断与撤回恢复](../operations/m801-update-recovery-2026-12-27.json)。更新中断后提示重试，拒绝同版本替包，修复断网时丢失恢复提示。28 项回归、隔离 Electron、临时 HTTPS 源强制中断与 macOS arm64 工程包解包通过。 | IMPLEMENTED | 安装器交接为模拟。待正式签名、公证、原生实装、真实渠道撤回与任务连续性。 |
| 2026-12-27 | M8-02 · AC-25 | `42cde53b` [重开提交次数核对](../operations/m802-run-counts-2026-12-27.json)。首次应实测两次下发，重开零次。验收进程拦截未授权重复下发。受控失联后一次提交、一次查回执。55 项回归及未登录 Electron 开发版启动通过。 | TODO | 仅修复验收工具，四种原生组合、真实登录、对话和服务端对账待执行。 |
| 2026-12-27 | M8-04 · AC-26 | `8cd07d2c` [原生声明随包核验](../operations/m804-native-materials-2026-12-27.json)。原生许可、Chromium 声明受回执与 SBOM 约束。33 项回归、Mac arm64 工程包解包和清单格式通过。 | IN_PROGRESS | 其他平台实装、正式签名、原生库与镜像许可、环境隔离待核对。 |
| 2026-12-27 | M8-05 · AC-26 | `8cd07d2c` [macOS 源码还原与构建](../operations/m805-mac-restore-2026-12-27.json)。提交与树一致，179 个依赖离线复用，桌面 192 项测试、构建和未登录启动通过。 | IMPLEMENTED | 同一台 Mac 独立目录，三类示例仅核对输入。待独立主机部署与真实任务。 |
| 2026-12-27 | M8-06 · AC-15、AC-16 | `7dc92397` [版本登记、任务可用性与冲突报告](../operations/m806-catalog-scope-2026-12-27.json)。修复目录稳定版被标为正式及同组失败证据被忽略。隐藏 Electron 工作台、比较和实验预览，四候选及共享回归 121 项通过。 | IMPLEMENTED | 无新增正式组合。待指定环境真实模型、升级与 Octop 三类独立验证。 |
| 2026-12-27 | M6-08 · AC-18、AC-19、AC-21 | `7adca8a0` [取消样本启动事件与轨迹](../operations/m608-running-cancellation-2026-12-27.json)。桌面按注入位置筛选，运行中取消须能查到启动事件。631 个契约样例、隐藏 Electron、离线对账和临时 PostgreSQL 通过。修复 M8-06 登记测试对组件证据的误判。 | IN_PROGRESS | 受控计划 180 项，取消 120，不兼容 60。未执行真实基线、重跑、故障与费用验收。 |
| 2026-12-27 | M1-07 · AC-02、AC-25 | `a3f64624` [HTTP 登录后补齐工作台地址](../operations/m107-http-workbench-2026-12-27.json)。修复旧环境空地址锁死和登录未配置无引导。Mac 工程包完成两种协议发现、真实本机浏览器登录与退出，15 项凭据与登录回归通过。 | IMPLEMENTED | 两轮下发使用受控响应。M0-07 上一版四种内部构建通过，保留目标设备、真实联调、签名和独立备份缺项。 |
| 2026-12-27 | M1-03 · AC-02 | `85a29b77` [真实续期、退出与权限复查](../operations/m103-live-session-2026-12-27.json)。本机临时服务验证两次登录、自动轮换、工作台禁权、撤销与自然过期，桌面回归 16 项通过。 | IMPLEMENTED | 工作台鉴权函数已验。待外部身份、三端安全存储与安装版、真实订阅下载和续传。 |
| 2026-12-27 | M1-04 · AC-02、AC-03 | `03f36512` [成员名单撤权与过期响应](../operations/m104-roster-withdrawal-2026-12-27.json)。收起清空名单，重开复查权限，拒绝后或旧响应迟到均无法凭旧名单发起变更。桌面 49 项、隐藏 Electron 与临时 PostgreSQL 团队接口通过。 | IMPLEMENTED | 服务端测试使用受控身份。待真实双组织、安装版与传输中撤权时限。 |
| 2026-12-27 | M2-06 · AC-06、AC-29 | `1dee5ded`、`5acb5d67` [新进程恢复、待办与大回复](../operations/m206-history-reconnect-2026-12-27.json)。修复刷新历史后详情卡住、分页累计误判扩展字符。三个无本地回执的进程找回同一任务，执行仅启动一次。隐藏 Electron、受限堆事件流与工作台回归通过。 | IMPLEMENTED | 本机受控执行与界面分项。待指定服务器、三端安装版和真实网络负载。 |
| 2026-12-27 | M2-07、M3-05 · AC-11、AC-31 | `241a8e6a` [单次续传和撤权](../operations/m207-range-recovery-2026-12-27.json)。预览及另存可在原操作内恢复输入和产物。桌面 33 项通过，64 MiB 使用受控流，HTTPS 小文件按实际路由续传，独立撤权用例 904 ms 关闭并拒绝重取。 | IMPLEMENTED | 待指定环境实网中断、三端安装版、真实隔离和存储。 |
| 2026-12-27 | M3-02 · AC-06、AC-09 | `c0637bd9` [交接刷新与来源校验](../operations/m302-handoff-refresh-2026-12-27.json)。刷新得知首轮已发送时取消默认附件、清除未改的预填内容并保留手改草稿。拒绝来源与已知历史冲突或快照被替换。工作台 48 项、隐藏 Electron 回归通过。 | IMPLEMENTED | 受控接口模拟另一端首发。待指定环境双客户端实测、真实原生续聊与独立身份。 |
| 2026-12-27 | M4-01、M3-02 · AC-15 | `0bbcb10d` [交接目标能力检查](../operations/m401-target-capabilities-2026-12-27.json)。选附件、创建分支或预留会话前核对目标能力。延迟到达的原部署结果无法覆盖新限制。失去文件能力后保留草稿，重新支持时尊重已取消的选择。 | IMPLEMENTED | 隐藏 Electron 回归，复用此前 HTTPS 拒绝记录。待安装版、真实托管与外部部署、三种正式 Harness 全套。 |
| 2026-12-27 | M4-04 · AC-16 | `48504ae0` [Octop 指令与模型回执](../operations/m404-dashboard-prompt-2026-12-27.json)。修复首尾空白导致的回执漏认、模型冲突误报成功。官方发行包静态核对、64 组输入、42 项受控回归及发行指纹通过。 | IMPLEMENTED | 待固定镜像与真实模型、独立 SDK 和委派身份、费用及恢复验收。 |
| 2026-12-27 | M4-04 · AC-16 | `bb2c5f7d` [Octop SDK 与委派对账](../operations/m404-acp-attribution-2026-12-27.json)。修复跨会话回执、重复账单与分次对账冲突。断网容器内 3 项原生组件、34 项受控回归及指纹检查通过。 | IMPLEMENTED | 待指定环境复核留存原始轨迹、真实费用与三种执行方式。 |
| 2026-12-27 | M5-01 · AC-17 | `f15d287d` [对比附件与候选权限](../operations/m501-comparison-attachments-2026-12-27.json)。修复附件改名、大小冲突和候选权限、交接状态、版本变化后仍可保存。审批预检显示受影响的候选。类型检查、63 项工作台与文件回归及 Electron 受控流程通过。 | IMPLEMENTED | M5-06 保持 IN_PROGRESS，待指定环境三类任务的安装版实测。 |
| 2026-12-27 | M4-07 · M1-06 | `0cbe4bb5` [客户端恢复时的契约校验](../operations/m407-desktop-recovery-startup-2026-12-27.json)。上版四种原生内部构建通过，多 Harness 联调两次超时。改为首次使用时编译，保留校验错误和 120 秒限制。本机 HTTPS 联调 88.73 秒通过，诊断回归通过。 | IMPLEMENTED | 当前版本单独核对 CI，指定环境实际集成与安装仍待验。 |
| 2026-12-27 | M4-03 · AC-09/15 | `e393754e` [OpenCode 早期回复与分页](../operations/m403-paged-continuity-2026-12-27.json)。修复早期回复丢失仍可续聊。原生服务逐页核对、28 项适配器和 2 项工作台检查通过，受控模型未计入正式准入。 | IMPLEMENTED | 待指定环境安装版、目标模型和长会话时延。 |
| 2026-12-27 | M4-02 · AC-09/15 | `027c0a28` [OpenClaw 早期回复与分页](../operations/m402-paged-continuity-2026-12-27.json)。修复重启后早期回复丢失仍可续聊。原生网关分页、59 项组合检查和 2 项工作台检查通过，受控模型未计入正式准入。 | IMPLEMENTED | 待指定环境安装版、目标模型和长会话时延。 |
| 2026-12-27 | M2-03 · AC-09 | `7d15477d` [Hermes 原生历史回退](../operations/m203-native-continuity-2026-12-27.json)。逐轮核对历史，避免续聊时重建会话。固定版本 SessionDB 三组数据、受控接口回放、重启和回执重试及四类适配器回归通过。 | IMPLEMENTED | 真实服务、VM、模型和安装版待验。 |
| 2026-12-27 | M5-06 · AC-17 | `70014961` [选择、版本复用与导出](../operations/m506-choice-reuse-2026-12-27.json)。选择后核对真实候选，阻止默认首项、误发下一版及跨页少计。普通成员选择、维护者发布、换版后重跑和导出通过分层回归。 | IN_PROGRESS | 待三端安装版、正式候选、三类实际任务和费用对账。 |
| 2026-12-27 | M6-08 / M6-06 · AC-18/21/22 | `9e6c0e40` [首次与重试环境用量](../operations/m608-retry-duration-2026-12-27.json)。修复首次与重试占用时间对调但总量一致时仍可读取错误明细的问题。临时 PostgreSQL 17.11 实测未授权和未派发重试，合成批测拒绝故障实验复用基线结算。 | IN_PROGRESS / IMPLEMENTED | 正式三候选基线、独立重跑、故障注入与真实账单待验。 |
