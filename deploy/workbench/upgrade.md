# 平台升级前检查

平台、桌面端和 Runner 当前支持稳定的 `0.1.x` 系列，共同协议为 `0.1.0`。平台按组件分别声明最低补丁版本。补丁号按数值比较，构建元数据不改变排序。未验证的其他系列和预发布版不能建立兼容会话。涉及特定功能的升级仍要遵守[对应迁移要求](README.md)。

桌面在工作台首次请求前协商版本，读取可复用 30 秒内的结果，写入前重新协商。版本不兼容时按提示更换客户端。平台 ID 或恢复代次改变时，重新登录并核对原任务，客户端不会因版本变化自动重发指令。Runner 收到版本拒绝后必须先以兼容版本完成握手，才能恢复心跳。

## 检查已有数据库

以安装管理员身份从**候选版本**根目录执行。私有站点的默认配置目录如下。

```sh
./node/bin/node deploy/workbench/bootstrap.mjs /etc/harniqo-private schema-plan
```

命令用迁移账号开启只读事务。它不创建账号、不写入项目配置，也不执行迁移。输出包含候选清单摘要 `fingerprint`、已应用数量 `applied`、按序待执行的文件名 `pending` 和按运行账号汇总的当前连接 `active`。连接数是即时观测，不能证明在途工作已结束。

- 出现 `UNKNOWN_OR_MISSING_MIGRATION` 或 `APPLIED_MIGRATION_CHANGED` 时停止。检查目标库、候选版本和迁移历史。不要编辑历史记录或补写摘要。
- 存在待执行迁移，或首次从缺少迁移表读取权限的旧版升级时，先停接任务、完成排空、禁用自动重启并断开旧进程。保留经验证的[配套备份](../private/recovery.md)。旧版可能没有连接保护，必须阻止旧实例重新连接。
- 迁移在事务内持有排他锁。遇到 `RUNTIME_CONNECTIONS_ACTIVE` 时先检查残留连接。已完成迁移且六个运行角色权限齐全时，重复初始化会校验现有版本，跳过迁移和授权，继续执行原有种子一致性检查。
- 本版运行进程在每个物理连接上持有共享锁并校验完整迁移清单。使用直连或会话级连接池。遇到 `SCHEMA_UPGRADE_ACTIVE` 时等迁移结束，遇到 `SCHEMA_RELEASE_MISMATCH` 时用匹配的发行包重新检查。

清单只覆盖已登记的迁移。手工修改数据库对象、文件或 Harness 原生状态需要单独核查。此检查不执行灰度切换或回退。迁移后不要直接启动旧二进制，恢复时使用匹配的发行包和整套备份。

## 暂停全站接单和核对在途任务

迁移 106 引入数据库级接单开关，覆盖同一控制库的所有 API 副本和组织。仅限持有迁移账号配置的站点运维人员使用。从**当前运行版本**根目录执行，私有安装示例如下。每一步先查看返回值，再把最新的 `revision` 填入下一步。不要把这些命令串成无人核对的脚本。

```sh
./node/bin/node deploy/workbench/bootstrap.mjs /etc/harniqo-private intake status
./node/bin/node deploy/workbench/bootstrap.mjs /etc/harniqo-private intake drain "$REVISION"
```

进入 `draining` 后，新的指令、重跑、比较和批测执行、新实例准备、模型检查会被拒绝。重复读取原回执、查看任务、回答问题、审批和取消仍可继续。已经受理的比较或批测会继续生成对应工作区和 Run。各项目原先设定的暂停策略保持不变。

保持控制面、调度器和执行节点运行，反复用 `intake status` 查看 `workload`。各计数可能重叠，不要相加。等待输入和审批的 Run、暂停且尚有候选的实验也会阻止排空。请由原授权成员处理或恢复它们。不要删除队列、提前释放预留，也不要把租约超时当作执行结束。

| 字段 | 核对范围 |
| --- | --- |
| runs、comparisons、trials | 未结束的 Run 和尚未转为 Run 的候选 |
| attempts、assignments | 未释放的执行和没有终态回执的 Runner 分配 |
| ungraded、grading_leases | 未产生评分结果的验证任务和没有停止证明的评分租约 |
| queue、reservations | 仍可运行或正运行的工作台队列任务、未结算的并发预留 |
| preparations、model_checks | 实例准备、清理和有效期内的未完成模型检查 |

仅在 `mode=draining` 且 `idle=true` 后执行下列命令。命令会在锁内重新检查，仍有工作则返回 `PLATFORM_NOT_DRAINED`，保留暂停状态。

```sh
./node/bin/node deploy/workbench/bootstrap.mjs /etc/harniqo-private intake seal "$REVISION"
```

`sealed` 还会阻止继续派生执行、评分和清理。这个开关仅管理任务接单。迁移前仍需停止外部写入、协调备份、停服、核对旧实例及连接。106 之前的版本需要手动停接并排空，首次应用 106 会核对遗留工作并在有积压时回滚。从 106 开始，后续有待执行迁移时还要求旧库已经进入 `sealed` 且没有在途工作。

取消升级或完成切换后，使用与当前数据库匹配的版本检查实例、运行状态与恢复代次。确认可接单后，通过最新修订解除 `draining` 或 `sealed`。

```sh
./node/bin/node deploy/workbench/bootstrap.mjs /etc/harniqo-private intake resume "$REVISION"
```

遇到 `INTAKE_REVISION_CONFLICT` 或操作返回不明时，重新查询状态并核对已有运维变更。每次成功切换都会在 `harniqo_deploy.intake_history` 记录前后修订、目标模式、数据库登录角色与时间。恢复接单不会切换发行包或回退数据。

## 私有站点升级与回退前检

本流程用于已经支持迁移 106 和升级备份标记的私有站点。支持内置或外部身份、本地 SeaweedFS 和受管执行节点。保持身份模式不变。升级工具会运行候选包中的程序，请从受信任的发布渠道独立核实控制包和 Runner 包的来源及摘要。当前步骤只处理数据库迁移，保留维护窗口，后续仍需灰度切换和业务验收。

### 准备回退材料

1. 完成上面的 `seal`，记录返回的修订。按[维护窗口协调采集](../private/recovery.md#跨节点协调采集)停止所有写者，保持数据库在线。在本次维护计划单独添加 `"upgradeRevision": "<seal 返回的 revision>"`。不要把它加入定时快照计划。采集程序在数据库写锁内检查封存状态，将修订、数据库系统标识、迁移摘要和恢复点 ID 写入受备份清单保护的 `config/upgrade-seal.json`。
2. 按[异地归档流程](../private/recovery.md#定时异地发布与归档还原)发布并还原这一个快照，保留受信任的独立回执及其 SHA-256。升级期间冻结站点、外部服务及原生状态的其他写入，保护恢复点免于清理。若重新开放过接单、换过站点配置或无法确认停写，应重新排空并采集。回退前检不会验证实际的密钥托管人能否解封，也不能证明外部身份提供方可用。
3. 根据[升级配置样例](../private/upgrade.example.json)填写管理员独占的 0600 文件。使用当前 `workbench.json` 中的 platform_id 和 platform_epoch。当前包与候选包的四个摘要均取自对应的 `release.json`。候选目录中分别存放完整的 `control/` 和 `runner/` 包。还原点、候选目录和操作记录目录使用互相独立的 0700 物理路径。操作记录目录所在文件系统需允许执行，预留候选运行时归档与解压后的空间。独立保存回执、计划和计划摘要，确保候选站点故障时仍能取得。

### 审核和执行

使用当前版本的控制节点安装管理员，在安装根目录操作。每次尝试使用全新的记录目录。先执行只读前检。

```sh
umask 077
mkdir -m 700 "$RECORDS"
python3 -EsB deploy/private/upgrade.py plan "$SPEC" "$RECORDS"
```

审核 `plan.json` 中的源版本、平台、恢复点、候选版本、两套控制与执行包、待迁移文件和目标摘要。确认后使用已核准的计划摘要。不要在执行阶段从可变文件重新生成批准值。

```sh
python3 -EsB deploy/private/upgrade.py migrate "$SPEC" "$RECORDS" --plan-sha256 "$PLAN_SHA256"
```

迁移前会重新核对源站、候选包和回退材料。在迁移事务内还会检查源与目标迁移清单、接单修订和排空状态，提交前复核结果。命令不执行项目初始化，不切换站点，不开启接单。成功回执为 `migrated_sealed`。保留 `attempt.json` 和 `migrated.json`，在后续切换前保持停写。

### 失败或没有收到回执

有 `attempt.json` 时禁止直接重跑。保持站点封存，先用同一份计划查询实际迁移状态。查询不会再次应用 SQL。

```sh
python3 -EsB deploy/private/upgrade.py reconcile "$SPEC" "$RECORDS" --plan-sha256 "$PLAN_SHA256"
```

| 结果 | 运维处理 |
| --- | --- |
| `source_schema` | 库仍与源版本匹配。核查迁移进程已停止及失败原因，重新审核后安排下一次尝试。 |
| `target_schema` | 库已更新。继续核对候选版本，禁止直接拉起旧进程。 |
| `unchanged_schema` | 两个版本数据库清单一致。另行核对实际运行版本与原生状态。 |
| 查询失败 | 不推断提交结果。保持隔离并核查数据库、接单修订、运行实例与备份。 |

需要隔离恢复时，即使源站或候选程序已损坏，也可在受信任的独立恢复机上用原版本工具检查材料。

```sh
python3 -EsB deploy/private/upgrade.py rollback-check "$SPEC" "$RECORDS" --plan-sha256 "$PLAN_SHA256"
```

`isolated_restore_inputs_checked` 只确认材料与已批准的恢复点一致。按[完整恢复流程](../private/recovery.md)重建匹配的数据库、对象、配置、密钥和工作区，完成授权交接、旧任务核对及业务检查后再决定恢复接单。若新站已对外接受写入，必须先核对增量数据及在途费用，禁止直接覆盖现有站点。
