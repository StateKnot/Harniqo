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
