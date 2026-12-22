# Harniqo

**The open-source control center for agent harnesses.**

开源的 Agent Harness 控制中心：通过 macOS、Windows、Linux 客户端，在自有云部署、使用和比较不同 Agent Harness。

## 当前能力与验收状态

Harniqo 正在按 [M0—M8 里程碑](docs/planning/ROADMAP.md)开发。仓库已包含桌面客户端、控制面、Runner 和部署工具。客户端可连接 HTTP 或 HTTPS 控制面，登录后按权限选择已配置的部署，在会话里下发指令、跟进任务和处理文件与审批。比较、批量实验与独立评分已有实现。不同 Harness 的能力取决于部署版本和授权。

**当前为工程版本。** [版本说明和支持矩阵](RELEASE_NOTES.md)列出候选组合、已知限制和测试入口。 [任务清单](docs/planning/BACKLOG.md)分别记录实现与验收。实际安装、模型、隔离、负载、故障恢复和正式发布按[集中验收条件](docs/planning/ACCEPTANCE.md)核对。已有原生构建记录仅覆盖对应提交、系统和操作。

## 从源码开始

使用干净的 Git 检出，或按[源码包说明](scripts/release/README.md)还原带提交身份的工作区。准备 Node.js 24.22.1、pnpm 11.5.2。先在仓库根目录检查公开的[三类对比输入](examples/evaluation/comparison/README.md)，这一步无需登录、模型密钥或运行中的服务。

```sh
pnpm install --frozen-lockfile --ignore-scripts
node scripts/qualification/comparison-cases.mjs check
```

输入检查只核对样例。实际任务需要先完成以下配置。

1. 根据场景选择[小型私有部署](deploy/private/README.md)或[多租户部署](deploy/saas/README.md)。独立部署随站点提供身份服务，也可配置外部 OIDC。按站点说明准备自己的数据库、存储、证书、账号和密钥。
2. 按[工作台初始化](deploy/workbench/README.md)和[执行节点说明](deploy/private/execution.md)配置组织、项目、成员、预算、执行资源与至少一个部署。查看 [Hermes](deploy/workbench/managed-host.md)、[OpenCode](deploy/workbench/opencode.md)、[OpenClaw](deploy/workbench/openclaw.md) 或 [Octop](deploy/workbench/octop.md) 接入要求。
3. 启动桌面客户端，输入控制面地址并登录。HTTP 连接还需管理员单独提供 HTTPS 身份服务地址和公开 Client ID。选择获授权部署，发送第一条指令，并在任务中心查看结果。

开发与故障反馈见[贡献指南](CONTRIBUTING.md)，涉及安全与隐私的问题使用[私密报告渠道](SECURITY.md)。

## 客户端工程

使用 [.node-version](.node-version) 和 [package.json](package.json) 中固定的 Node/pnpm，运行：

```sh
pnpm install --frozen-lockfile
pnpm --filter @harniqo/desktop exec install-electron
pnpm --filter @harniqo/desktop typecheck
pnpm --filter @harniqo/desktop test
pnpm build:desktop
pnpm --filter @harniqo/desktop start
```

打包、原生冒烟和构建来源见 [桌面工程说明](apps/desktop/README.md)。macOS arm64 的[内部安装流程](docs/operations/DESKTOP-INTERNAL-INSTALL.md)已在真实 Mac 验证。正式签名、公证、其他目标系统安装及完整用户流程按里程碑验收。

生产目标同时覆盖团队私有部署和多租户 SaaS；执行环境首版限定为 Linux，客户端覆盖三端。

| 文档 | 用途 |
| --- | --- |
| [产品规格](docs/product/PRD.md) | 首版权限、导航、六条完整用户流程和验收口径 |
| [机器契约](packages/contracts/README.md) | JSON Schema、OpenAPI、状态迁移和可复现验证 |
| [技术架构](docs/architecture/ARCHITECTURE.md) | 技术栈、七个业务 Module、数据与接口、执行隔离、双部署和关键决策 |
| [开发主线与收尾清单](docs/planning/MAINLINE.md) | 每轮任务选择、退出条件、资源约束及已有代码复用归属 |
| [开发方案与里程碑](docs/planning/ROADMAP.md) | 产品范围、架构、阶段依赖与发布门槛 |
| [开发任务清单](docs/planning/BACKLOG.md) | 67 项任务，含交付物和验收条件 |
| [M0 执行证据索引](docs/planning/M0-RESULTS.md) | 已验收状态、真实验证摘要、失败历史和未覆盖边界 |
| [验收与执行规则](docs/planning/ACCEPTANCE.md) | 真实环境验收、失败场景与证据要求 |
| [领域术语](GLOSSARY.md) | 后续文档、API 与代码采用的统一概念 |
| [预研报告](research/multi-harness-client-research.md) | 候选运行时、协议、复用边界和资料来源 |

## 命名

Harniqo 读作「哈尼科」，取意于 Harness 与 IQ。建议仓库名 `harniqo`，未来命令名使用同一拼写，界面品牌使用 `Harniqo`。

2026-10-29 对 GitHub 仓库名称及公开搜索进行了重名初筛，未发现明显同名软件项目；域名、包名与商标尚未核验或注册。当前文档采用此项目名。

正式仓库：[StateKnot/Harniqo](https://github.com/StateKnot/Harniqo)。项目采用 **MIT** 许可证；第三方依赖、数据和集成运行时分别遵循各自许可，见[源码包第三方声明](THIRD_PARTY_NOTICES.md)。镜像存放规范见 [images](images/README.md)。
