# 贡献指南

从[任务清单](docs/planning/BACKLOG.md)选择已有目标，在改动说明中列出任务 ID、用户能完成的动作和验证方式。先阅读[项目约定](AGENTS.md)和[领域术语](GLOSSARY.md)。使用合成测试数据，保留 MIT 与上游声明。运行前检查磁盘空间，原始报告和部署参数放在 Git 之外。

使用 [README](README.md) 指定的工具链和冻结锁。按受影响范围执行类型检查、单元测试和示例。桌面端还需安装对应平台 Electron。数据库集成使用独立的空测试库，变量与启动方式见[运行矩阵](.github/workflows/runtime-matrix.yml)。契约改动按[契约工程](packages/contracts/README.md)重新生成并验证。

```sh
pnpm --filter @harniqo/control-plane typecheck
pnpm --filter @harniqo/control-plane test
node scripts/qualification/comparison-cases.mjs check
git diff --check
```

PR 说明应包含行为变化、失败场景、实际运行的检查、结果与未覆盖的原生环境。发布材料变更请提供[同版清单](docs/compliance/DEPENDENCIES.md)和脱敏索引。涉及安全问题请按[私密报告流程](SECURITY.md)处理。

## 常见问题

- 登录前提示身份待配置时，核对站点身份配置和服务状态。外部登录需匹配 issuer、客户端 ID 与回调配置。
- 登录后没有可用部署时，按[工作台说明](deploy/workbench/README.md)检查项目成员、目标版本、运行能力、预算与执行端就绪状态。
- 离线升级或节点失联时，按[升级步骤](deploy/workbench/upgrade.md)和[恢复指南](deploy/private/recovery.md)核实原写者、恢复点和数据版本。未确认停止前禁止重复执行任务。
