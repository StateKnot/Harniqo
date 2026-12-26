# M8-07 发布演练和最终验收记录

当前为待执行手册。演练使用隔离的发行源、签名渠道、原生机器、测试租户与恢复站。按[验收基线](ACCEPTANCE-BASELINE.md)冻结版本、容量、预算、恢复点和观察窗口。预览与稳定渠道分别执行。不得把演练包投放到公众渠道，不要在共享站点模拟数据损失。

## 发布清单

在私有目录为每次演练建立新记录。登记发布负责人、各端签名人、服务与数据恢复负责人、值班接收人、复核人、候选提交、旧版本、停止条件和回退目标。实际地址、人员、密钥、原始日志和业务数据只保存在私有记录。

- [ ] 确认[任务清单](../planning/BACKLOG.md)中 M0—M7 及 M8-01 至 M8-06 的必选项和[验收目录](../planning/ACCEPTANCE.md) AC-01 至 AC-31，逐项引用原始结论。保留 [180 Trial 基线和独立故障实验](../../scripts/qualification/evaluation/README.md)、[双站实测](../../deploy/operations/dual-site-drill.md)、[容量与故障](../../scripts/qualification/capacity/README.md)和[隔离检查](../../deploy/operations/isolation-drill.md)。
- [ ] 核对[源码归档及正式组合](../../scripts/release/README.md)、第三方材料、正式提交、升级迁移清单、外部服务边界、签名证书与撤销手段。核对至少三种正式原生集成和 Octop 各条路径的独立结论。
- [ ] 从原生作业独立取得 [macOS 两种架构](DESKTOP-MACOS.md)、[Windows MSIX](DESKTOP-WINDOWS.md)、[Ubuntu APT](DESKTOP-UBUNTU.md) 的正式回执、包和两个材料文件。保留签名、公证、时间戳、APT 验签、安装、更新与卸载记录。
- [ ] 核对独立身份、外部 OIDC 控制包和执行包的 [release.json 与安装器](../../deploy/private/README.md)。逐项列出另行交付的 Harness、评分环境及 VM 镜像。比对 [镜像来源](../../images/README.md)、平台 manifest、配置 ID、归档 SHA-256、SBOM、NOTICE 与分发许可。自备或外部服务须列明版本、实际来源和责任方。

## 从演练渠道回读

先发布到隔离目录或仓库，使用空缓存的独立下载端按摘要获取内容。禁止复用上传目录作为下载结果。镜像按不可变 digest 拉取，逐一核对目标平台及配置，另行归档的镜像还需复核归档字节。按[桌面更新流程](DESKTOP-UPDATES.md)先上传安装包再切换签名清单。在 Ubuntu 上验证 InRelease、Packages 和包签名信任链。

使用受保护的空目录 `READBACK`。从审核台账生成 UTF-8 的 `plan.json`，独立保存其 SHA-256。不要用待验下载物自行生成预期摘要。下例的大写占位符需替换为真实值，各目标的上次序号分别填写。仅首次发布可使用 0。Ubuntu 填同一应用版本之前的最高 deb 修订号。

~~~json
{
  "source": "COMMIT",
  "version": "0.1.0",
  "channel": "preview",
  "source_sha256": "ARCHIVE_SHA256",
  "desktop": {
    "darwin-arm64": {"receipt_sha256": "MAC_ARM_RECEIPT_SHA256", "previous_sequence": 0},
    "darwin-x64": {"receipt_sha256": "MAC_INTEL_RECEIPT_SHA256", "previous_sequence": 0},
    "win32-x64": {"receipt_sha256": "MSIX_RECEIPT_SHA256", "previous_sequence": 0},
    "linux-x64": {"receipt_sha256": "DEB_RECEIPT_SHA256", "previous_sequence": 0}
  },
  "bundles": {
    "standalone": "STANDALONE_RELEASE_SHA256",
    "external": "EXTERNAL_RELEASE_SHA256",
    "runner": "RUNNER_RELEASE_SHA256"
  }
}
~~~

目录根放 `plan.json` 和 `Harniqo-<提交>.tar.gz`。每个平台用表中的键名作子目录，放可信 `receipt.json`。macOS 和 Windows 另放回读的 `manifest.json` 及其对应的 `<安装包摘要>/<原文件名>`。Ubuntu 另放 `InRelease` 和 deb，回执使用构建命令末行原始 JSON。在各安装包所在目录保留从同一渠道回读的 `NOTICE.txt`、`sbom.cdx.json`、`LICENSE` 和 `LICENSES.chromium.html`。此处 `LICENSE` 是 Electron 的原文，保留各平台原始换行。三个服务包各在同名子目录保存完整离线包，附加记录须在包外。

在可信检出根目录使用 Node 24.22.1 和 Python 3.12 运行。输出保存到新文件。退出码非零时保留失败现场，按目标重新拉取、修正来源后改用新目录复验。

~~~sh
umask 077
node scripts/release/drill.mjs "$READBACK" "$PLAN_SHA256" > "$EVIDENCE/readback.json"
~~~

工具会比对源码归档、同版回执、安装包、材料与服务包全部文件，核对 macOS 和 Windows 的清单签名、序号、渠道、时效与平台。Ubuntu 核对已审批的 InRelease 摘要和 deb。它不替代原生验签、实际下载、单独交付镜像核验和运行结果。输出始终保留 `approved_for_distribution=false`。

## 顺序演练

| 步骤 | 执行与判据 |
| --- | --- |
| 1. 交付和灰度 | 在隔离源重做回读。分别按[私有发布](../../deploy/workbench/upgrade.md)和 [SaaS 分批交接](../../deploy/saas/rollout.md)选定成员和首批组织。核对其他组织未切换、原会话状态保留、读写者唯一。按[四种原生安装路径](DESKTOP-E2E.md)从上一版本升级，执行登录、下发、续聊、下载、停止、重开恢复、比较和批测。任何指标越过基线、身份混淆、重复执行、缺失审计或数据漂移即停止扩批。 |
| 2. 撤回 | 保留未升级、已升级、下载中三组设备。在演练渠道撤回问题版本，使用更高序号发布核准的旧回执，检查旧序号重放被拒。已安装新版本的设备按更高版本号发布修复，不静默降级。APT 恢复受信快照并验证已升级机器的修复版本优先级。撤销问题镜像引用，禁止新实例使用，先保留在途任务依赖的只读内容与审计。 |
| 3. 服务回退 | 分别演练迁移前、迁移后未开放写入、开放后有新写入三种情形。先读取切换状态与接单历史，排空和封存。未知结果进入核对，禁止第二写者。已恢复写入时先保护新增任务与账本，按兼容性和恢复计划处理。不得直接覆盖数据库或只降级二进制。 |
| 4. 独立恢复 | 依据[备份手册](../../deploy/private/recovery.md)从独立备份恢复数据库、对象、身份、工作区和原生状态。复核旧写者与凭据隔离、新代次、清理范围、取消与计量。两站各记录 RPO 和 RTO，灾难目标分别不超过 15 分钟和 4 小时。重做登录、任务、审批、文件、评分及预算对账。 |
| 5. 事故与交接 | 在演练渠道触发一项真实演练告警。值班人记录发现时间、影响范围、冻结点、证据和通信决定。接班人独立定位当前版本、签名渠道、备份与回退目标，核对失败任务和账本并演示停止扩批。确认处置完成、遗留风险与下一责任人。对外通信另走获准渠道。 |
| 6. 恢复发布 | 逐项复验失败路径。独立复核人根据相同提交、环境和证据决定是否恢复灰度。换包、换镜像或改配置时重新核对受影响范围。任何必选项未通过、证据不可追溯或阻塞未解释时维持停止。 |

## 最终验收记录模板

下表按渠道、平台和站点分别复制，保留首次失败与每次复验。摘要对应原始私有记录。填写实际责任人和交接确认时间，公开版只保留脱敏摘要。

| 项目 | 必填证据 | 结果与复验 |
| --- | --- | --- |
| 发行身份 | 提交、版本、清单与回读摘要、制品、镜像、签名身份及有效期 | 未执行 |
| 阶段退出 | 各任务和 AC 编号、执行环境、结论、证据位置与摘要 | 未执行 |
| 灰度与撤回 | 对象范围、批次、序号、指标、停止时刻、问题版本与修复结果 | 未执行 |
| 回退与恢复 | 封存修订、写者、恢复点、实测 RPO/RTO、数据与费用差异 | 未执行 |
| 事故处置 | 事件时间线、影响、决策、恢复时刻与复盘 | 未执行 |
| 发布交接 | 交出方、接收方、权限确认、交接动作、阻塞与负责人 | 未执行 |
| 最终决定 | 发布范围、未支持组合、评审人、日期和回退责任人 | 待验收，禁止发布 |
