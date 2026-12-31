# 从单一提交生成源码包

[发布演练与最终验收](../../docs/operations/RELEASE-DRILL.md)涵盖原生渠道回读、灰度撤回、服务回退与交接。

在 Linux 或 macOS 使用 Git、Python 3.12、tar 和 shasum。在可信、干净的仓库根目录执行。输出目录必须尚不存在，父目录仅构建者可写。保持 `source.json` 与归档在源码树之外。

~~~sh
COMMIT=$(git rev-parse HEAD)
python3 -I -B scripts/release/source.py --check "$COMMIT"
python3 -I -B scripts/release/source.py "$COMMIT" "../candidate-$COMMIT"
~~~

工具按完整提交 ID 从 Git 读取普通文件、可执行位和该条提交的原始元数据，不打包父提交、工作区、Git 配置或镜像。仓库中新增的二进制、链接、子模块和超大文件需要单独复核。检查受限路径、私钥标记、部分令牌格式、私网 IPv4 及主目录字面量。[例外](public-fixtures.json)仅记录已审阅的网络策略、文档和测试样例中各文件去重排序后以 LF 拼接的字面量集合 SHA-256。变更前复核实际内容，禁止直接批量更新。自动检查无法判断任意文本是否包含用户数据，提交元数据、源码、第三方通知和全部发布材料仍须按[发行复核](../../deploy/operations/isolation-drill.md)人工确认。

`--check` 只读取指定提交和文件，不生成归档。它和导出共用同一套检查，覆盖 Windows 用户目录、带密码的 PostgreSQL 连接地址及常见签名令牌格式。已有两个本机隔离测试地址和两个部署地址模板按路径及字面量集合摘要登记。修改这些样例须逐项复核。检查只针对该提交的快照，不含历史提交和未跟踪文件，也无法自动识别所有用户内容。通过时仍保留 `approved_for_distribution=false`，公开前须独立复核。

## 还原工作区

从受信渠道独立核实提交、归档 SHA-256 和[还原脚本](restore.sh)。只有来自已确认发布者的归档才可解包。使用支持可执行权限的空目录。以可信检出中的脚本或单独验证过的同版脚本运行，不依赖本地 Git 历史。

~~~sh
sh "$RESTORE_SCRIPT" "$COMMIT" "$ARCHIVE_SHA256" "$ARCHIVE"
cd "Harniqo-$COMMIT/Harniqo"
git status --short
pnpm install --frozen-lockfile --ignore-scripts
node scripts/qualification/comparison-cases.mjs check
~~~

脚本先验证归档摘要，在全新目录恢复单提交浅仓库，核对提交对象、Git 文件树、完整性和干净状态。目录中 `Harniqo.commit` 是该公开提交原始记录。遇到摘要不符、文件模式丢失、路径大小写冲突或树不匹配时停止，在新目录从可信来源重试。Windows 可用原始 Git 检出或在支持文件模式的 Linux 环境还原后通过 Git 克隆到原生环境。

接着按[根目录指南](../../README.md)构建客户端和准备部署。源码归档不含第三方二进制或私有服务配置。正式签名依赖、离线包、镜像和升级元数据各自核对摘要与来源。

## 版本支持

维护者在[候选清单](../../deploy/workbench/runtime-support.json)中固定 Linux amd64 组合。[版本说明](../../RELEASE_NOTES.md)列出目标模型、版本、镜像摘要、适配器指纹、检查与限制。模型列只定义本轮支持评估的范围。自行配置其他模型仍按平台能力、身份和预算策略执行。Octop 服务、SDK 和 ACP 委派分别记录，后两者没有独立的正式产品适配器。DSH 保持预览实验。

### 维护和升级

1. 先保留当前版本的配置、清单、测试结果和可恢复备份。核实上游版本、镜像类型、许可与变更，按[原生适配约定](../../docs/adr/0003-native-harness-adapters.md)修订适配器和能力声明。OpenClaw 采用 Linux amd64 manifest 摘要，Docker 配置 ID 只供本机核验。其他固定镜像的身份见各自配方。不同摘要不沿用旧证据。
2. 逐项核对清单中的测试和说明链接。适配器版本跟随控制面版本，指纹覆盖对应 `packages/adapters/<名称>/` 中全部直接生产 TypeScript 文件。文件名升序，每行为文件名、一个空格及原始文件 SHA-256，排除 `.test.ts`，按 LF 拼接且末尾无 LF 后取 SHA-256。连接器、共享模块和打包输入另由完整源码提交绑定。
3. 运行 `node scripts/release/support.mjs --write` 更新工程预览并审查差异。[兼容 CI](../../.github/workflows/runtime-matrix.yml)执行 `--check`、原生协议回归与数据库工作台回归。破坏性协议变更必须先更新[兼容窗口](../../packages/contracts/compatibility.ts)和各端握手测试。在旧端实测拒绝不兼容写入后再决定升级范围。新增上游版本不得自动替换已登记部署。
4. 按[私有站升级](../../deploy/workbench/upgrade.md)或 [SaaS 分批交接](../../deploy/saas/rollout.md)执行排空、版本兼容、备份与回退检查。每个拟发布的部署方式独立重跑[原生用例](../qualification/runtime-runs.md)，复核重启、撤权、审批、取消、数据格式及可恢复性。发现回归时暂停新版本，保留旧会话和证据，按匹配恢复点回退。撤销支持时先排空，再退役旧目录记录并在版本说明写明影响和替代范围。

### 正式组合的证据

按[目录登记](../../deploy/workbench/runtime-catalog.md#register-evidence)准备每份原始报告。计算报告摘要之前加入顶层 `support` 字段，沿用原始 `subject`、`cases`、`passed`、`tested_at` 等字段。每份报告只覆盖一个明确的模型与配置。

| 字段 | 来源 |
| --- | --- |
| `source` | 实际运行的 Harniqo 40 位 Git 提交，与复核的源码包一致 |
| `adapter_sha256` | 同版本适配器指纹，对照清单和实际构建输入 |
| `model`、`served_model` | 请求的模型 ID 和来自供应商的实际服务模型记录，二者需精确一致。只见请求或配置时保留未知 |
| `configuration_sha256` | 私有记录中冻结的有效配置文件原始字节摘要，覆盖端点身份、模型参数、工具、记忆、权限和资源策略。使用凭据版本引用，禁止写入密钥 |
| `platform_configuration_sha256` | M5-06 和 M6-08 另需对应平台发布版本的配置摘要。登记原生结果前，独立核对实际运行配置与平台版本，记录该版本在 ComparisonCandidate 中的 `configuration_sha256`。不能用有效配置文件的字节摘要代填。同组每份原生报告都须记录同一平台摘要，否则该组不能用于正式对比核对。旧报告仍按原范围评估版本支持。 |

正式单任务比较与批测还须在每份 `model_configuration` 用例中记录[冻结条件及逐次上游记录](../../deploy/workbench/runtime-catalog.md#model-execution-for-comparison-and-batch-qualification)。区分平台参数标识和解析默认值后的实际参数。缺少上游证明时保留历史范围，不用网关组名、响应标签、请求配置或默认值标识代填。核对服务商原件、实际端点映射、调用次数、参数表示及各次追踪后再审核矩阵。平台参数标识与端点必须和保存的候选一致。私有矩阵的 `execution` 摘要不写入发布说明。

在可信管理端运行以下命令。目录、数据库角色和报告文件权限沿用登记要求。用已部署的代码版本，并独立核对 `COMMIT`。报告目录、原始记录、配置和运行时标识限私有保存。

~~~sh
umask 077
node deploy/workbench/bootstrap.mjs "$PRIVATE" runtime matrix "$REPORTS" "$COMMIT" > "$PRIVATE/support.json"
~~~

检查每条记录的缺失能力、故障、限制与原始追踪。常规目录汇总不能代替该结果。未绑定模型的旧报告、未知模型、预览版本、委派组合、缺失的能力和故障证据均不能用于正式声明。只有同一发行身份、配置、模型及提交的报告可以补充彼此。切换镜像、适配器、模型或配置均需重新核验。同组原生报告中若有失败项、空用例集、重复用例名、无效追踪摘要，或实际服务模型缺失、与请求不一致，该组标记为 `unavailable_or_invalid`，其他通过报告无法覆盖。组件测试的摘要不会进入正式支持说明。

在同提交的干净发行工作区，使用复核后通过独立渠道保留的报告 SHA-256。输出目录位于工作区之外。仅在命令成功后保留发行说明。

~~~sh
node scripts/release/support.mjs --release "$PRIVATE/support.json" "$REVIEWED_SHA256" > "$OUTPUT/RELEASE_NOTES.md"
~~~

至少三个不同 Harness 的正式组合才会生成说明。输出只展示已核对的配置与报告摘要、固定模型、能力、限制和公开检查链接。原始证据的真实性、适用条件及签名仍需负责验收的人员核查。生成说明不会修改能力、部署阶段或对外发布任何文件。
