# 平台升级前检查

平台、桌面端和 Runner 当前支持稳定的 `0.1.x` 系列，共同协议为 `0.1.0`。平台按组件分别声明最低补丁版本。补丁号按数值比较，构建元数据不改变排序。未验证的其他系列和预发布版不能建立兼容会话。涉及特定功能的升级仍要遵守[对应迁移要求](README.md)。

桌面在工作台首次请求前协商版本，读取可复用 30 秒内的结果。写入使用发起操作之后开始的握手。若已有握手正在进行，先等它完成。版本被拒时，客户端只读查询 `/v1/meta`，能确认站点和版本要求时显示当前版本及最低要求，否则保留通用错误。更新客户端前请复制草稿。平台 ID 或恢复代次改变时，重新登录并核对原任务，客户端不会因版本变化自动重发指令。Runner 收到版本拒绝后必须先以兼容版本完成握手，才能恢复心跳。

早期稳定版 `0.1.x` 不识别部署列表的 `project_id`。已选授权项目的只读目录请求收到 HTTP 400 和 `VALIDATION_FAILED` 时，桌面再次核对站点与恢复代次，读取旧版授权目录。主进程校验整份响应的组织、部署 ID 唯一性和数量后，只向界面返回所选项目。旧版最多返回 100 个部署，未列出目标时请升级控制面。权限错误、其他业务接口和写入均不使用该兼容路径。

## 检查已有数据库

以安装管理员身份从**候选版本**根目录执行。私有站点的默认配置目录如下。

```sh
./node/bin/node deploy/workbench/bootstrap.mjs /etc/harniqo-private schema-plan
```

命令用迁移账号开启只读事务。它不创建账号、不写入项目配置，也不执行迁移。输出包含当前账本摘要 `currentFingerprint`、候选清单摘要 `fingerprint`、已应用数量 `applied`、按序待执行的文件名 `pending` 和按运行账号汇总的当前连接 `active`。连接数是即时观测，不能证明在途工作已结束。

升级前保存这份计划。以[旧工作台升级演练](../../docs/operations/m704-legacy-workbench-2026-12-31.json)为例，旧库最后一项为 `005`，从 `000` 算起已有 6 项。候选版本列出 146 项待执行迁移。初始化成功后返回的 `migrations` 包含全部 152 项。再次运行 `schema-plan`，确认 `pending` 为空、`currentFingerprint` 与升级前保存的候选 `fingerprint` 一致，再检查原项目、历史任务和权限。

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

使用下文的 `cutover.py` 时，由晋级流程按封存修订恢复接单，禁止同时手动执行 `resume`。在未启动自动切换的情况下取消升级或完成手动切换后，使用与当前数据库匹配的版本检查实例、运行状态与恢复代次。确认可接单后，通过最新修订解除 `draining` 或 `sealed`。

```sh
./node/bin/node deploy/workbench/bootstrap.mjs /etc/harniqo-private intake resume "$REVISION"
```

遇到 `INTAKE_REVISION_CONFLICT` 或操作返回不明时，重新查询状态并核对已有运维变更。每次成功切换都会在 `harniqo_deploy.intake_history` 记录前后修订、目标模式、数据库登录角色与时间。恢复接单不会切换发行包或回退数据。

## 私有站点升级与回退前检

本流程用于已经支持迁移 106 和升级备份标记的私有站点。支持内置或外部身份、本地 SeaweedFS 和受管执行节点。保持身份模式不变。升级工具会运行候选包中的程序，请从受信任的发布渠道独立核实控制包和 Runner 包的来源及摘要。迁移期间保留维护窗口。迁移后按下文分阶段切换，再做业务验收。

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

## 私有控制节点灰度切换

适用同一身份模式、单控制节点、兼容当前服务单元和依赖版本的两个发行包。当前安装位于 `/opt` 的直接子目录，源版本包含本工具，目标版本支持灰度配置和探测。全程从**源版本安装根目录**执行命令，沿用上面的计划摘要、配置和记录目录。目标目录为 `/opt/harniqo-<计划摘要>`。记录目录需能容纳一份完整控制包，目标目录所在磁盘还需留出独立安装空间。

保持外部业务入口、执行机和其他写入方隔离，仅允许管理探测访问原地址。数据库、身份、密钥和对象依赖保持在线。停止并禁用旧 API 和 Runner API 的自启动，保留原 systemd 单元及站点配置，不运行 `control.py down`。平台接单开关只保护任务派发，晋级时会启动正式 API，外部入口仍需保持维护状态。不要并行修改配置、恢复接单或刷新部署。

### 指定一名灰度成员

`MEMBER` 使用该站点已授权的 Harniqo 成员 UUID。准备该成员的短期访问令牌，单独保存为管理员独占的 0600 普通文件。变量 `TOKEN_FILE` 只存放绝对路径。令牌仅通过标准输入交给探测进程，通过 HTTPS 发给本站工作台。不要把令牌放入命令行、备份、操作记录或环境变量。

```sh
python3 -EsB deploy/private/cutover.py stage "$SPEC" "$RECORDS" --plan-sha256 "$PLAN_SHA256" --principal "$MEMBER"
python3 -EsB deploy/private/cutover.py verify "$SPEC" "$RECORDS" --plan-sha256 "$PLAN_SHA256" --token-file "$TOKEN_FILE"
```

- `stage` 重查迁移、封存修订、恢复点与发行包。在独立目录安装候选控制包，保留原平台 ID、恢复代次和兼容下限。配置限于指定组织和成员，只启动工作台及已启用的 HTTP 发现服务。工作台仅允许元数据、版本握手、部署列表，其他操作返回 503，其他已认证成员返回 403。Runner API 保持停止。
- `preview` 表示候选服务启动并通过发现与依赖检查。仅在 `verify` 通过最低受支持桌面版本握手、精确平台信息、灰度标识及部署列表契约检查后进入 `verified`。该探测不会执行 Harness 任务。过期令牌需要换发后重做检查。

### 切换托管工作区执行机

控制机在 `verified` 阶段执行下列命令。此时数据库仍处于封存状态，普通工作台访问仍受限。命令重查恢复点、登记集合和工作区绑定，在候选版本上启动 Runner API。即使站点暂时没有托管工作区执行节点也应执行此步。

```sh
python3 -EsB deploy/private/cutover.py runners "$SPEC" "$RECORDS" --plan-sha256 "$PLAN_SHA256"
```

每个执行节点对应 `$RECORDS/runner-<Runner UUID>.json`，`tickets` 列出对应摘要。将各节点自己的文件按 0600 安全投放，另经受信渠道提供摘要和已批准的 Runner 离线包。文件包含项目、成员与工作区标识，须按受限运维记录保管。按[执行机原位升级](../private/execution.md#执行机原位升级)逐台切换。`runner-roster.json` 留在控制机。单独部署的评分 Runner 和其他专用连接器按其部署手册管理，本步骤只编排登记在 `vm_preparation_hosts` 的执行节点。

### 晋级和异常处理

```sh
python3 -EsB deploy/private/cutover.py promote "$SPEC" "$RECORDS" --plan-sha256 "$PLAN_SHA256" --token-file "$TOKEN_FILE"
python3 -EsB deploy/private/cutover.py status "$SPEC" "$RECORDS" --plan-sha256 "$PLAN_SHA256"
```

晋级前会重做成员探测及回退材料核对，确认恢复点工作区绑定仍匹配。候选 Runner API 保持运行，工作台与发现服务切回正式配置。检查正式握手、部署列表、Runner TLS 对未带客户端证书的请求返回 401，以及数据库仍处于原封存修订。检查通过后启用自动启动。恢复接单事务锁定登记及托管节点，复核同一批节点的身份、作用域、凭据有效期、版本、平台策略、有效心跳与已就绪工作区所需容量，再按原修订开放接单。若晋级预检报 `RUNNER_UPGRADE_PENDING` 且阶段仍为 `runners`，先排查对应节点及网关，等有效心跳后再晋级。若为 `RUNNER_INVENTORY_CHANGED`，核对登记变动，禁止直接编辑名单。成功返回 `promoted`、新修订和新安装目录。后续控制面管理、定时任务和备份均按新目录与配套镜像清单执行。业务恢复后再开放外部入口。

`status` 同时读取操作阶段和数据库当前接单状态。若停在 `opening`，先对照 `intake_history` 的前后修订。已进入 `accepting` 或修订已改变时禁止重试晋级、停机回退或覆盖数据。保留现场，核对新写入、费用与运行状态。状态不明时保持隔离。

仅在仍处于原封存修订且确定中止本次切换时执行下列命令。

```sh
python3 -EsB deploy/private/cutover.py abort "$SPEC" "$RECORDS" --plan-sha256 "$PLAN_SHA256"
```

中止先停用控制机候选服务，再校验独立回执及恢复材料。此命令不会远程停用其他机器。若执行机已切换，保持入口与执行网络隔离，逐台停用候选单元并确认旧资源已停止，再转入隔离恢复。材料损坏时保持 `stopped`，取得匹配材料后可重做中止检查。`restore_required` 返回批准的恢复点及快照 ID。按[离线恢复](../private/recovery.md#离线恢复)和执行卷绑定流程在隔离环境恢复整套状态。不得直接启动原二进制，或用旧备份覆盖已接单的站点。保留原计划、`cutover.json` 以及两份发行包，直到恢复和业务复核完成。
