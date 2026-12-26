# 私有站点的备份与离线恢复

M7-03 开发中。当前工具处理 PostgreSQL 17 物理备份、SeaweedFS 冷卷、OpenBao Raft、受管工作区、加密存储、保留预览与隔离恢复。已接入离线授权切换与恢复卷绑定。已支持维护窗口内跨节点协调采集。已提供[全站业务恢复演练](#全站业务恢复演练)的宣告、业务检查与计时。已支持按月定时还原并交给隔离恢复站继续演练。已接通[执行端重建](#恢复执行端和成员工作区)。[在线定时快照](#在线定时快照)已接入控制机与执行机。真实 Btrfs、VM 和跨站恢复时限待集中验收。使用本流程前，源站须已应用迁移 105。按原发行版本恢复较早的备份，禁止直接混用不同版本的恢复脚本。恢复目录不得直接用作在线站点。

## 环境与保管

在客户边界内准备独立故障域的专用 SFTP 仓库。每个站点独立账号、路径与密钥。限制账号仅访问该目录，固定 SSH 主机密钥，禁用交互认证。备份机不能删除存储侧的不可变副本。仓库口令、OpenBao 恢复份额与备份回执由独立保管人异地托管。禁止把这些材料放进恢复点。源端 Docker 数据卷、临时卷、快照目录和恢复机必须使用受控加密存储，容量包含物理备份、WAL 和暂存空间。

另备 [restic 0.18.1](https://github.com/restic/restic/releases/tag/v0.18.1)，按[校验清单](restic.sha256)核对对应平台的压缩包，再解压至管理员控制的工具路径。按客户流程初始化一次专用仓库。口令文件和父目录分别为本账号独占的 0600 与 0700。口令与 SSH 私钥均不作为命令行参数传入。

以下命令从已安装的控制节点版本目录运行。示例中的 `harniqo-backup` 是 SSH 配置中的专用别名。用实际平台 UUID 替换环境变量，按站点选用 standalone 或 external。设定 `POINT` 为新的绝对物理路径，`RECEIPTS` 为独立私有回执目录。示例使用 Bash。

```bash
set -euo pipefail
umask 077
vault=(python3 -B deploy/private/vault.py --restic /opt/backup/restic
  --repository sftp:harniqo-backup:/archive/harniqo
  --password-file /run/credentials/harniqo-backup/password --platform "$PLATFORM")
```

## 生成恢复点

仅在完成业务一致性协调后使用。先停止新增写入，记录已运行的任务、外部调用与所有执行节点，等待实际写者停止或由可信存储提供一致快照。保持数据库在线。不得把运行中的数据库目录、写入中的 VM 盘或分开采集的对象数据和索引拼成恢复点。维护模式下发生写入或节点失联则废弃本轮。停写流程仅用于隔离开发或已批准的维护窗口，周期备份按[在线定时快照](#在线定时快照)操作。

在 0700 的 `POINT` 中准备下列目录及文件。使用物理文件和独立副本，禁止硬链接、符号链接和设备文件。

| 路径 | 内容 |
| --- | --- |
| point.json | 由 recovery_plan.py begin 生成。started 使用带时区的 UTC 时间。workspaces 取自业务库的受管实例。 |
| config/ | 控制机私有配置目录的同批快照，保留 UID 和权限。包括站点、数据库访问、TLS、身份、对象、执行和密钥引用。 |
| release.json | 对应安装版本的清单，匹配站点 build_id 和身份模式。 |
| objects/ | SeaweedFS Volume、Filer、Master 数据与配置，或外部对象服务的一致导出，包含可恢复的元数据。 |
| images/ | 基础镜像、发行物和来源摘要，包含重建所需的控制与执行包。 |
| workspaces/ | 由执行机导出，每个 UUID 目录包含 active.raw 与 manifest.json。配置中的 workspace-bindings.json 保存工作区归属，另存执行机安装计划与镜像来源。不要复制旧 Broker 日志密钥、注册票据或启动种子。 |
| raft.snap | 使用 OpenBao 时必须提供一致的 Raft 快照。custody 引用可恢复该快照的独立托管记录。 |
| postgres/ | 下方命令创建，须不存在。外部身份服务的数据及恢复责任由客户另行保障。 |

### 跨节点协调采集

若该恢复点用于版本升级，请先按[升级与回退前检](../workbench/upgrade.md#私有站点升级与回退前检)封存接单，将本次封存的 UUID 填入维护计划的 `upgradeRevision`。此前采集的普通恢复点仍可按原流程恢复，不能替代本次封存的升级恢复点。

[coordinate.py](coordinate.py) 在小型私有控制机运行，支持自有或外部身份、本地 SeaweedFS、可选本地 OpenBao 和独立受管 VM 执行机。下列维护模式要求事先批准的停写窗口。禁止把 --maintenance-window 配置为周期任务。外部对象存储和客户自管快照按下节的逐项流程交接。

**执行机。** 为每个 [预备账号](execution.md) 配置只接收备份控制机请求的专用 SSH 身份。该身份可读工作区全部用户数据，应单独保管、限制来源并审计。用服务端强制命令限制为以下入口，禁用终端、转发、用户启动脚本和其他远程命令。保持预备账号已有的 libvirt 权限和文件归属。不要向控制机开放通用远程 shell。示例为管理员控制的固定入口，不能拼接 SSH_ORIGINAL_COMMAND。

```sh
cd /opt/harniqo || exit 1
exec /usr/bin/python3 -EsB -m scripts.deploy.workspace_snapshot /var/lib/harniqo-execution/preparer/config.json
```

控制机用专用 SSH 别名和已核准的主机密钥连接。请求仅允许 harniqo-workspace-backup-v1。执行机核对本机 Runner、epoch 和分配清单，在持有分配锁与每个工作区写锁时查验实际停机证据。双方确认绑定后才传输固定规格的数据块，接收方本地构造路径并校验 SHA-256。零块保留为稀疏文件。最后一个实例也通过二次停机与磁盘检查后，才允许交接这一组恢复数据。

**控制机。** 按 [计划样例](coordinate.example.json) 生成安装管理员独占的 0600 文件，保存在采集目录之外。

- 从 workbench.json 读取 platform 和 epoch，custody 引用独立保管记录。runners 使用实际 Runner UUID 和一一对应的 SSH 别名。包括已登记且未撤销的空闲 VM 宿主以及仍持有待恢复工作区的节点。没有执行机时使用空对象。
- images 是 0700 的专用归档目录，只放 control、runner、bases 三个子目录。前两个是同版本离线包，第三个是 resources.py 导出的基础盘包。分别从独立发布记录填写两个 release.json 和 resources.json 的摘要。不要指向活动 VM 目录。
- spool 是独立的 0700 暂存父目录，容量需覆盖控制与执行包、对象卷、数据库物理副本和全部工作区。使用 OpenBao 时 snapshotToken 指向单独保管的只读快照令牌文件。禁止把保管材料放进配置目录、离线包或暂存目录。

先排空业务，停止 API、Runner API、执行和预备服务、外部写入与清理任务。确认身份写入、密钥变更已冻结，SeaweedFS 已正常停机且保留原容器。数据库和 OpenBao 保持在线。工具不代替现场停写，不会主动停止任何运行中的 VM。数据库表锁在有冲突时立即失败。采集窗口上限一小时，失败时检查各节点进程与锁释放情况，待确认恢复服务安全后结束维护。

```bash
cd /opt/harniqo
python3 -EsB deploy/private/coordinate.py --maintenance-window "$PLAN"
```

默认使用 Btrfs 子卷和 btrfs 工具生成只读快照，核对只读属性后发布同级 ready.json。其他存储添加 `--stage-only`，仅生成 `spool/<point UUID>`，输出 announced=false。由受控存储封存该目录后，再按[定时发布流程](#定时异地发布与归档还原)运行 announce。恢复点内的 config/recovery-nodes.json 记录参与采集的节点。若中途断连、归属或磁盘变化、存储重启、数据库锁丢失，不更新 ready.json。核查失败残留和最近有效回执，切勿根据目录时间自行晋升恢复点。

### 在线定时快照

本模式用于 Linux 私有控制机。对话和任务服务保持运行。每个数据库的写入最多受该采集事务阻挡 10 秒，遇到已经持有冲突锁的业务立即退出。先确认业务的超时和重试策略能承受这个窗口。运行中的每个工作区和对象卷提供磁盘崩溃一致性。控制面业务表在采集时保持稳定，各盘的快照时间可能不同。内存、进行中的外部副作用、未落盘的原生状态须在恢复时按未知结果核对。需要应用主动落盘或精确停机点时使用维护模式。

1. 按上节准备配置和受限 SSH 账号。在线执行机要求 Linux 工作盘支持同目录 FICLONE。把上节强制命令末尾加上 `--allow-live`，同时允许原停机协议和 `harniqo-workspace-live-v1`。分配锁忙、工作区清单不一致、无法创建原子克隆时整轮失败。不会改用逐块读取活动盘。
2. 控制机使用本机 Docker、PostgreSQL 17、本地 SeaweedFS、可选本地 OpenBao、Btrfs 工具和 findmnt。业务库、自有身份库和对象各自的命名卷根目录须是独立 Btrfs 子卷。安装前由存储管理员提供本地子卷挂载，也支持 local 驱动以 type=none、o=bind 挂载同一个物理子卷。卷名依次为 harniqo-private-database_workbench-data、harniqo-private-identity_identity-data、harniqo-private-data_seaweed。还原站使用已登记的新卷名，启用定时器前也要检查新卷布局。普通目录、额外表空间、独立 WAL 设备、子挂载、嵌套子卷及其他写容器均不适用。禁止在已有数据上覆盖挂载空卷。
3. 在[采集计划](coordinate.example.json)中指定 `snapshotScratch` 为与各卷同一 Btrfs 文件系统上的空闲私有目录，root 持有，0700，不与 spool、镜像或站点配置重叠。禁止向备份机共享此目录。spool 也需 Btrfs，按业务规模为快照变化量、匿名数据库副本和多轮完整暂存预留空间并设置容量告警。OpenBao 快照凭据以只读文件提供，避开密钥轮换、配置变更、DDL 和升级窗口。外部 OIDC 与外部密钥的备份和恢复由对应服务负责。
4. 将计划保存到 /etc/harniqo-snapshot/plan.json，root 持有，0600。控制机以 root 在有维护授权的环境执行以下命令。仅在首轮快照和异地回执已核对、写延迟和容量可接受后启用计时器。

```bash
cd /opt/harniqo
systemd-analyze verify --man=no deploy/private/harniqo-snapshot.{service,timer}
install -m 0644 deploy/private/harniqo-snapshot.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl start harniqo-snapshot.service
journalctl -u harniqo-snapshot.service -n 20
# 在独立备份机按下文执行 publish 和 health，确认同一 point 的异地回执
systemctl enable --now harniqo-snapshot.timer
```

[服务](harniqo-snapshot.service)按[定时器](harniqo-snapshot.timer)在每小时第 2、7、12 分钟等采集。锁内固定各 Runner 的匿名磁盘克隆、只读数据子卷及可选 Raft 快照。核对所有来源后，释放数据库锁，再接收克隆，以无外网的临时容器在新卷上重放数据库日志，核对工作区与数据库系统标识，执行物理备份并验证。config/snapshot.json 记录采集方式和一致性等级。只有完成清单检查并封存只读子卷后才更新 ready.json。单轮设置 14 分钟超时，超时和源变化时检查服务日志及最近异地回执时间。失效恢复点不能靠重新宣告来刷新。五分钟采集间隔不保证 RPO，必须实测传输、异地发布和还原总耗时。

默认保留所有本地交接副本。若已批准回收，可在计划增加 `"handoffRetention": {"minutes": 120, "ledger": "/mnt/harniqo-receipts"}`。ledger 为另一设备上的独立台账只读挂载，映射为执行账号独占。新快照宣告后，以台账最新核准回执作为时间基准。仅回收启用此选项后生成、同站点同代次、达到保留分钟数的只读在线暂存副本，最短 30 分钟。保留当前交接点、最新核准点、维护快照以及未标为可回收的目录。尚未被发布器选中过的较旧暂存点也可能被回收。台账缺失或不符时不回收。若回收步骤报错，先核对 ready.json，新一轮可能已经宣告。此操作不修改独立仓库或台账。

### 采集受管数据

先把受控配置复制到 `$POINT/config`，复制匹配的 release.json 和镜像。执行机基础盘可用 [resources.py](resources.py) 导出到 images 的子目录。不得让备份进程改写在线配置。以下过程用于默认私有部署的维护窗口。外部身份库、外部对象与密钥服务按客户恢复约定导出。未使用的本地服务跳过对应命令。

1. 控制机在应用写入已冻结、数据库在线时执行下列命令。`CUSTODY_ID` 是保管记录 UUID。可从已授权的独立密钥保管路径提供 OpenBao 快照读取凭据。快照读取只需 [Raft 快照接口](https://openbao.org/docs/commands/operator/raft/) 的读取权限。SeaweedFS 由运维在窗口内先正常停止，保留容器和卷，采集工具会检查退出码与前后容器状态。整个过程中禁止重新调度写者。

```bash
python3 -B deploy/private/recovery_plan.py begin "$POINT" --custody "$CUSTODY_ID"
python3 -B deploy/private/data_recovery.py raft "$POINT" --credential "$SNAPSHOT_TOKEN_FILE"
python3 -B deploy/private/data_recovery.py objects "$POINT"
```

2. 各执行机只接收匹配的 point.json，文件归预备账号且权限 0600。以预备账号在安装目录执行，下方输出目录必须不存在，上级为该账号的 0700 物理目录。工具在分配锁和各工作区 Broker 锁内检查实际网络、VM 和停止记录，复制原始磁盘前后都要确认停止。缺盘、额外盘或未确认停止时放弃本轮。通过客户专用加密链路归并各节点 UUID 目录至 `$POINT/workspaces`，拒绝重复 UUID。空站点也要建立空目录。

```bash
python3 -B -m scripts.deploy.workspace_recovery capture --point "$POINT_FILE" \
  --profile /var/lib/harniqo-execution/preparer/config.json --output "$EXPORT"
```

3. 控制机在数据库物理备份前后核对工作区、成员、Runner、部署版本与执行代次。发现已绑定的非受管持久工作区、归属漂移或服务切换时停止。此检查只能证明清单一致，跨节点停写仍须由维护流程保证。生成的 point.json 示例如下。

```json
{
  "id": "88a7e60b-927d-4408-82a0-4ce6a26973f3",
  "started": "2026-12-21T09:00:00+00:00",
  "custody": "f8707d67-a6fc-4308-a7c0-4c81b598c497",
  "platformEpoch": "0f532eb1-d751-443c-92f5-90af91515901",
  "workspaces": ["04a1373a-1a66-4460-94c2-937fd3697e28"]
}
```

```bash
python3 -B deploy/private/recovery_plan.py capture "$POINT"
python3 -B deploy/private/vault.py index "$POINT"
# 在此封存整个 POINT 为只读快照，后续步骤读取该快照。
receipt=$(mktemp "$RECEIPTS/point.XXXXXXXX")
"${vault[@]}" publish "$POINT" > "$receipt"
```

数据库工具按部署标签定位唯一运行实例，使用已安装的同版本镜像和服务网络命名空间的回环复制连接。仅支持默认表空间，要求本地复制策略允许该连接。归档含角色、业务数据和恢复所需 WAL，打包前检查数据库系统标识并运行 pg_verifybackup。index 为三个数据目录生成独立清单，后续恢复重新计算文件摘要。暂存文件不具备不可变性时不要发布。仅将退出码为零且内容完整的 JSON 回执存入独立可信台账。部分上传、无回执或仓库中的最新快照均不能自动晋升为恢复点。

## 定时异地发布与归档还原

只在独立备份机上安装 [备份任务](backup_job.py) 和 [定时器](systemd/)。控制机向它提供经过一致性协调并封存的只读快照。定时器不在运行中的站点停机、暂停任务或读取活跃磁盘。上游必须持续生成新的协调快照，只有维护窗口冷备的站点不能据此承诺 15 分钟 RPO。

**快照交接。** 每次采集结束后，以 point.json 的 id 作为封存子目录名。在生产方可写的私有父目录内准备好封存目录，运行下方命令原子发布同级的 ready.json。不同恢复点不能复用目录。仅允许更新父目录的通知文件，已封存的目录须由底层存储保证不可变。等备份机核准对应回执后再按保留策略移除本地副本。

```bash
python3 -B deploy/private/backup_job.py announce "$SEALED_POINT"
```

**部署。** 使用同版本安装包中的脚本。模板使用 /opt/harniqo、专用的 harniqo-backup 用户与同名组。按 [配置样例](backup.example.json) 准备 /etc/harniqo-backup/job.json，文件归任务账号，权限 0600。平台与 epoch 必须来自实际部署，灾备切换后同步更新。预先准备 SSH 主机别名、主机密钥、受限身份与加密仓库。定时任务只接受 SFTP 目的地。对仓库、快照源、独立台账和密钥保管位置分别登记真实故障域及权限。设备号检查只能识别同文件系统。

| 配置 | 用途与约束 |
| --- | --- |
| source | 快照源的只读挂载，包含 ready.json 与各 UUID 目录。给任务账号映射私有目录所有权和文件读取权，保留原始文件权限，禁止为了备份公开配置或令牌。 |
| ledger | 备份机上独立于 source 的持久目录。每个站点独占，单写者，支持文件锁、硬链接、原子改名和目录同步。另行保留不可变副本。 |
| scratch | 只供还原检查使用的加密暂存目录，容量覆盖完整恢复点，结果 JSON 保存在此。独立还原机可只读挂载台账。 |
| passwordFile / restic | 独立保管的口令文件与校验过的程序绝对路径，两者都在上述目录之外。 |

三个目录均为任务账号独占的 0700 物理路径。不要把密钥保管目录或仓库挂入快照源。先由安装管理员验证并安装单元，再触发一次发布和归档检查。按机器分工启用定时器。以下示例将三项安装在同一独立备份机。

```bash
cd /opt/harniqo
systemd-analyze verify --man=no deploy/private/systemd/*.service deploy/private/systemd/*.timer
install -m 0644 deploy/private/systemd/* /etc/systemd/system/
systemctl daemon-reload
systemctl start harniqo-backup@publish.service
systemctl start harniqo-backup@restore-check.service
systemctl enable --now harniqo-backup-{publish,health,restore-check}.timer
systemctl list-timers 'harniqo-backup-*'
```

- 每 5 分钟读取一次 ready.json。核对站点、epoch、采集时间、启动文件和清单，按平台标记写入加密仓库。从仓库按完整快照 ID 读回元数据、point.json 和数据库清单。成功后写入 `<point UUID>.json` 并原子替换 current.json。恢复时将核准的独立台账回执用作下文的 receipt。
- 上传后已登记 .pending 但尚未通过读回时，重试只检查同一快照。上传完成前后若尚未落盘就崩溃，可能遗留没有回执的快照。核对仓库后处理，不要直接将该快照或 .pending 晋升为恢复点。错误或过期的通知不能让已登记的恢复时间倒退。
- 每分钟单独检查台账，按原采集时间算年龄。超过 900 秒、无完整回执、站点或 epoch 错误均返回失败。健康检查无需访问快照挂载或远端。监控系统需要订阅三个 service 的失败状态及定时器缺失，用 journalctl 检查原因。检查通过仅说明回执时效，独立的仓库访问故障由发布任务报告。
- 每月 1 日 02:17 UTC 将确切快照完整还原到新临时目录，校验文件摘要、集群和工作区清单并清理临时数据。结果包含声明时间、恢复点、窗口、耗时和最后阶段。超窗仍尝试还原并报告失败。异常退出后清查残留暂存目录。archiveVerified 只表示归档还原成功，businessVerified 保持 false。下方的全站业务恢复与计时仍须执行。

### 月度业务演练交接

经授权保留解密副本的站点可选用 `harniqo-backup-restore-drill.timer` 取代 `harniqo-backup-restore-check.timer`。两者时刻相同，只启用一个。先在独立恢复机上确认 scratch 是容量足够、访问受控且加密的物理存储。普通归档检查不会保留解密副本。切换前检查当前作业已经结束。

```bash
systemctl disable --now harniqo-backup-restore-check.timer
systemctl enable --now harniqo-backup-restore-drill.timer
```

演练模式在选定独立回执后、读取远端数据前，把故障模拟时间、原始声明时间、回执与实验 ID 写入台账 `<check>.drill.json`。完整校验后一次性交付 `scratch/pending-drill`。有未处理的交接目录时，下一次作业会报错并保留原件。收到归档作业成功通知后按以下步骤继续，人工授权和等待时间均计入恢复耗时。

1. 从独立台账保管人取得该记录原始文件的 SHA-256 作为 SEAL。核对 scratch 中同一 check 的报告、回执和快照 ID。超出恢复点目标时作业会报错，但仍保留成功还原的数据以便排查。
2. 通过受控通道仅将 pending-drill/operator 子目录中的 declaration.json 按原字节交给运维工作站，放入新的 0700 目录 DRILL，文件权限 0600。不要再次运行 declare。IMPACT 使用声明中的 fault 和 receipt.point。
3. NEW 指向隔离恢复机上的 pending-drill/site，receipt 指向独立台账中同一恢复点的回执。核对 pending-drill/receipt.json 一致。在下文跳过 vault recover，直接从 data_recovery.py 开始。定时器不会启动旧工作区、签发权限、登录账号或调用模型。继续完成[全站业务恢复演练](#全站业务恢复演练)中的 verify。
4. 独立保管对账清单、报告及失败记录。演练结束后按站点保留及销毁流程处置解密副本并腾空交接目录。监控未交接、超时和未完成验收的演练。定时器成功只表明数据交接完成。

## 离线恢复

切断旧站点和旧执行端的写入权限，记录灾难时间。演练时先[宣告恢复](#全站业务恢复演练)并保管声明摘要，再还原数据。恢复机隔离网络，按回执取回匹配版本安装包、仓库口令与密钥保管记录。使用独立台账核准的回执，按回执中的 identity 和 database 分别设置 MODE 与 DATABASE_SHA。将 NEW 设为 0700 私有父目录下尚不存在的目标。

```bash
"${vault[@]}" recover "$receipt" "$NEW"
# 使用自有 OpenBao 时由保管人共同提供三份独立恢复材料。无本地 OpenBao 时省略 --share。
python3 -B deploy/private/data_recovery.py recover "$NEW" --receipt "$receipt" \
  --share "$SHARE_1" --share "$SHARE_2" --share "$SHARE_3"
python3 -B deploy/private/database_backup.py restore "$NEW/postgres" \
  --identity "$MODE" --manifest-sha256 "$DATABASE_SHA"
```

保留两次输出的新 Docker 卷 ID。数据服务恢复首先复核独立回执中配置、对象、镜像、工作区、数据库及密钥快照的摘要。OpenBao 在无网络、无映射端口的临时实例中向空卷导入快照，重启后用旧集群的三份材料解封并核对集群 ID，退出后卷重新处于密封状态。SeaweedFS 归档在无网络的容器内用非特权账号写入独立新卷。

原生数据还原需要执行机的 libguestfs。由管理员从核对过摘要的 config/workspace-bindings.json 中取出该 UUID 对应的完整绑定对象，验证数据库归属后将其保存为独立的 0600 文件。向隔离的预备账号交付该对象、point.json 及该 UUID 的恢复目录。确保文件归该账号，文件权限 0600，目录权限 0700。运行以下命令生成已有工作区导入格式的私有归档。只读取访客系统内的 home 和 workspace。导入新授权的受管工作区前须重新检查目标成员、配置和版本。禁止直接启动原磁盘。

```bash
python3 -B -m scripts.deploy.workspace_recovery salvage --point "$POINT_FILE" \
  --binding "$BINDING_FILE" --directory "$RECOVERED_DISK_DIR" --output "$WORKSPACE_ARCHIVE" > "$WORKSPACE_ID.json"
```

WORKSPACE_ID 是原工作区 UUID。逐个复核导出文件的字节数、SHA-256、原始磁盘摘要和恢复点。将受信预备账号生成的回执单独安全交付给控制机管理员，存入 ARCHIVES 私有目录。目录中只放 `<原工作区 UUID>.json`，文件归执行恢复命令的账号独占，权限 0600。无受管工作区时可使用空目录。归档二进制留在受保护的执行端。不要把归档或回执写回 NEW。

## 恢复前核对已清理数据

旧快照无法记录采集之后的清理。站点管理员须独立保管最新累计清单、各代清理记录和审批材料，保存到所有受影响的可还原副本过期并经核销。清单包含资源与归属标识和轨迹截点，按敏感元数据保护。控制节点上的清单与数据库放在同一故障域会同时丢失。

在**原站**控制数据库运行期间，设置 `INDEX` 为独立加密介质上 0700 目录内尚不存在的绝对文件路径。每次采集恢复点后、人工或定时清理完成后、交接前停止所有写者后分别导出，使用不同文件名。没有清理也需保存空清单。核对并在站外留存输出的文件摘要、采集时间和条目数。

```bash
python3 -B deploy/private/retention_checkpoint.py --config /etc/harniqo-private --output "$INDEX"
```

在**恢复站**将选定的最新清单存为本账号独占的 0600 普通文件，继续用 `INDEX` 指定。与站外回执核对文件摘要。由保管人独立确认从备份采集开始直到旧站写者全部隔离之间的清理已完整覆盖，包括原站最后一次采集之后是否还有写入。将这份确认记录绑定到平台、原代次、备份点、新代次和清单摘要。把其 SHA-256 小写摘要填入下文 `STOP_FILE` 的 `retention.coverage`，清单文件本身的 SHA-256 填入 `retention.sha256`。这两个字段与写者证明分开。程序核对摘要格式、清单完整性、数据库系统标识、平台、原代次、采集时间、资源归属与已有删除记录，无法从摘要推断现场记录是否完整。无独立覆盖证据、跨代缺少连续记录、旧版本缺少保留表或清单超过 256 MiB 时保持隔离，禁止伪造空清单或拆分后只应用一部分。

预演与启用使用同一事务逻辑。预演回滚业务及授权变更，跳过密码轮换。只重放已经提交的清理，忽略备份中尚未创建的资源。输入快照失效，产物引用解除，恢复出的对象重新交给[对象清理作业](../operations/README.md)，以当前存储回执核销。核对报告中的 `entries` 与各类 `replayed`，二者差额须能解释为备份中已清理或不存在的资源。预演或启用失败时保留隔离，复查写入租约、清单和原始证明，再用同一目标配置重试。密码轮换可能已完成一部分，切勿手动启用登录。

## 隔离旧执行端并绑定恢复卷

在隔离的替代控制机上，以安装管理员身份操作。禁止直接运行备份里的配置或将旧执行节点连入新站。使用原安装路径、相同版本、相同身份模式及主机名。保留离线恢复的原始材料和独立回执。每次操作只接受未挂载的恢复卷，临时数据库无网络，仅使用本地套接字。

将前两条恢复命令输出的 JSON 对象合并保存为权限 0600 的 `VOLUMES` 文件。键为 `database`、自有身份的 `identity` 和实际使用的本地服务 `seaweed`、`bao`，值为本次生成的完整卷 ID。将 `DATABASE_VOLUME` 设为其中的 database 值。指定 `FRESH` 为 0700 私有父目录下尚不存在的绝对路径。按站外代次台账预留高于所有历史分配的 `NEXT_GENERATION`，不能只按快照推算。

```bash
authority=(python3 -B deploy/private/recovery_authority.py --volume "$DATABASE_VOLUME" --receipt "$receipt")
"${authority[@]}" isolate --point "$NEW" --target "$FRESH" --generation "$NEXT_GENERATION" --archives "$ARCHIVES"
"${authority[@]}" report > "$RECEIPTS/review.json"
```

1. 隔离事务禁用服务登录、旧 Runner、执行绑定、授权和租约，保留历史。新目录包含新的平台 epoch、Broker 密钥、Runner 签发密钥和数据库登录材料。隔离后如有异常，先用 report 确认事务状态。配置丢失时从原恢复点生成全新卷并重新预留代次。不要手动放开角色。
2. 按报告 `checks` 中每一条 `writer=true` 的完整键，核对旧站网络与存储隔离、执行机、工作区、VM、评分和准备任务的实际停止记录。站点证据还要覆盖备份后新增的写者。独立保管经核准的记录原文。将其 SHA-256 小写摘要按键存入 `STOP_FILE` 的 `proofs` 对象，同级 `epoch` 使用报告中的新值。程序校验代次、摘要格式和键集合，无法代替现场停止确认或鉴定证据真伪。任一不明则保持隔离。
3. 按[恢复前核对已清理数据](#恢复前核对已清理数据)补齐清单和证明。确认无其他恢复站点被批准运行，先预演，核准后再启用并绑定。启用事务把未结束的 Run 收口为失败，保留待核账资金，停止旧队列投递。配置与回执不符、缺卷、错卷或占用均应停止。bind 仅登记挂载信息，未启动服务。

```bash
"${authority[@]}" preview --target "$FRESH" --evidence "$STOP_FILE" --retention "$INDEX"
# 保管人核对分类计数、两份摘要和新代次后才继续
"${authority[@]}" activate --target "$FRESH" --evidence "$STOP_FILE" --retention "$INDEX"
"${authority[@]}" bind --target "$FRESH" --volumes "$VOLUMES"
"${authority[@]}" report > "$RECEIPTS/activated.json"
```

对 `writer=false` 的记录，核实恢复窗口内的模型请求、工具副作用、任务和资金。使用含 `epoch`、`reference`（完整键）、`outcome`（confirmed、unused 或 disputed）及 `evidence`（原始凭据的 SHA-256）的 0600 JSON 文件，执行 `"${authority[@]}" record --evidence "$DECISION_FILE"`。同一凭据重复提交幂等，冲突会拒绝。该操作只登记判断，实际对账、资金处置和外部补偿须按独立审核流程完成。未知结果禁止重放。后续追加判断也须在停机且卸载卷的状态下进行。

在隔离环境复核恢复窗口内的权限变更、账号与已撤销令牌，补做外部身份、模型网关、对象存储和 OpenBao 的凭据撤销或轮换。控制面 TLS、身份库与存储原有配置仍随快照恢复。按原属主与权限将已绑定的 FRESH 部署到空白机器的 `/etc/harniqo-private`。先运行 [control.py 的 check 和 services](README.md)，使用原份额执行 bao-unseal，再以独立管理员材料执行 bao-provision，重新签发所需网关与 MCP 授权。禁止运行 init 或 bao-init。执行 up 时沿用恢复卷、验证已激活代次及八个数据库角色，跳过初始建站和授权。恢复旧节点前须按新 epoch 和恢复代次重建并登记执行端，重建评分签发密钥，旧运行盘只作离线数据恢复。完成登录、历史、文件、提交、评分和权限复核后才能解除业务隔离。

### 核对恢复的输入文件和产物

保持恢复站与业务流量隔离，完成恢复代次激活与服务启动后，在控制节点已安装的发行目录运行以下命令。核对期间暂停上传、任务、保留清理和其他存储写入。使用原站点配置的受信 CA，回执保存在私有目录。

```bash
umask 077
NODE_EXTRA_CA_CERTS=/etc/harniqo-private/trust.pem \
  /opt/harniqo/node/bin/node deploy/private/check.mjs /etc/harniqo-private restored-data \
  > "$RECEIPTS/restored-data.json"
```

命令核对恢复代次、八个数据库角色和迁移版本。若数据库已绑定 SaaS 站点，私有恢复检查在读取对象前以 `RESTORED_SITE_MISMATCH` 停止。保持隔离并核对组织、平台和代次，按对应站点流程恢复，保留原绑定。迁移所有者在只读一致性快照下逐页检查全部 ready 输入与已发布产物的归属、对象登记、大小与摘要，逐个流式读回内容。每个对象读取限时 60 秒。按有效文件总量安排读取流量和恢复窗口。该操作不列举桶、不改动对象，也不复用备份里的巡检结果。

退出码为零时将 `verifiedFiles.inputs`、`artifacts` 和十进制字节总数 `bytes` 与恢复点清单及已确认的清理范围核对。空清单也须核对。登记不匹配、对象缺失、字节损坏或访问失败均会终止并返回非零。保持隔离，核对备份配对、保留清单、存储端点和权限，修复后完整重跑。此检查不覆盖未发布的上传、存储历史版本或工作区盘。

### 非生产演练：按原任务取回文件

在仓库根目录运行。需要 Node 24、已安装的工作区依赖、Python 3.12、[运行矩阵](../../.github/workflows/runtime-matrix.yml)中的 Harbor 虚拟环境、Docker Compose 和 [bundle.py](bundle.py) 锁定的 PostgreSQL、SeaweedFS 镜像。预留回环端口 10092、10095 及工作台集成用例端口和测试子网 192.0.2.216/29。无需站点配置、真实用户或模型密钥。

```bash
mkdir -p .state
export HARNIQO_TEST_HARBOR_PYTHON=/absolute/path/to/harbor/bin/python
python3.12 -B deploy/private/test_file_recovery.py --mode private
python3.12 -B deploy/private/test_file_recovery.py --mode saas
```

两次演练使用独立临时卷，按顺序运行。两种模式共用创建文件任务的工作台夹具。SaaS 用例在备份前注册组织、绑定站点并激活组织，恢复后用 SaaS 准入配置启动 API。两种模式都要求误选恢复流程时在读取对象前失败。SaaS 还核对错误代次。

演练通过工作台 HTTPS 接口上传文件，在受控执行器返回产物后中断 Worker，恢复并核对单次写入。所有业务写者退出后，采集对象冷卷与 PostgreSQL 物理备份，删除临时源服务和原卷，在两个新卷上校验。新站启动工作台，用新的测试签名密钥签发短期令牌，通过 HTTPS 重读同一任务的回复、输入和产物，核对灾前摘要。另以未共享任务的同项目成员下载，两个文件接口均应返回 404。授权共享后核对完整内容和带 `If-Range` 的续传片段。撤销该成员的项目读取权后，使用原令牌访问两个接口，完整和续传请求均应返回 403，且无下载头。原用户仍能读回原任务。成功时输出输入与产物数量、字节数、原快照及尝试归属、跨账号拒绝和内容比对结果。脚本仅清理本次临时项目及新建卷。此用例不涉及独立备份介质、身份切换或真实工作区，仍需执行下文的全站演练。

## 恢复执行端和成员工作区

1. 在新执行机按[执行节点配置](execution.md)核验相同版本的基础镜像和适配器。控制机重新批准预备目标，使用新 epoch 申请一次性票据。使用新 Runner ID、已启用的 generation、新 Broker 密钥和新数据库凭据重建节点。依次完成 Runner 注册、预备主机登记、网关授权和评分槽登记。禁止复用旧票据、资源标识或 VM 写盘。
2. 在预备账号的 stateRoot 下创建 `transfers/<回执 content>/<原工作区 UUID>.bin`。content 取自经核准的独立快照回执。将导出的 WORKSPACE_ARCHIVE 安全复制到该新路径，文件 0600，目录 0700，均归预备账号。与隔离时登记的回执核对字节数和摘要。恢复期间保留原始归档和回执，直至新的工作区已完成独立备份。若领取槽位之前再次故障，按原归档和原 content 交接。分支资料保留在独立备份中，不自动并入成员主会话。
3. 在桌面客户端由当前项目部署管理员打开原部署的配置，展开「托管实例」，选择「首次授权或恢复成员实例」。核对成员与当前发布版本，再点「授权并准备实例」。只有原站启用的主会话列入重建范围。先前已停用的成员不会因保留历史而自动获得资格。外部身份、读写权限和预备目标授权必须有效。受管 VM 数据要求原发布版本、配置摘要以及新一代已登记的 VM 主机匹配。恢复期间不要切换发布版本。
4. 控制面为成员创建新会话、工作区与运行时身份。执行端按原归档摘要还原 home 和 workspace，为新配置重建连接并回传安装凭据。缺失归档或校验失败时保留拒绝状态，核对文件和授权后重试同一准备任务。原会话保留历史，不复用原运行授权。只有新的绑定和心跳就绪后才允许下发。通过工作台核对历史、持久内容、新指令与评分。

## 保留与演练

工作台清理不会改写独立备份、工作区原生副本、外部导出、历史存储版本或已下载的文件。开放业务访问前核对当前成员授权、保留暂停和到期策略，按清理范围逐一检查恢复的对象与历史版本、工作区归档、原生会话和导出副本。无法排除数据重新暴露时禁止恢复相关成员实例或开放入口。SaaS 由运营方按组织在自身备份与恢复系统执行同等核对，禁止直接套用私有站点卷命令。

快照引用移除后仍应由存储保管人核对共享数据块、版本、异地与离线副本的物理回收回执。保留暂停、法定保管或存储锁期间继续隔离，到期后再审批回收，核销前不可承诺彻底擦除。


`"${vault[@]}" retain` 仅预览。默认建议保留最近 2 天全部快照、30 个日点、12 个月点以及 hold 标记的快照。逐站核对独立回执、可用恢复点、保留义务和存储侧不可变副本，审批后才可用 `retain --apply` 移除过期快照引用。未自动执行 prune。不要把快照 ID 已改变的记录沿用为原回执。

按[原始基线](../../docs/operations/ACCEPTANCE-BASELINE.md)在上线前、每月和破坏性迁移或恢复策略变更后做完整演练。计时从宣告恢复起到登录、查询、文件、提交与评分通过，保留丢失窗口和受影响清单。回执时间只说明采集起点，不能证明 RPO 或 RTO 达标。

## 全站业务恢复演练

由独立的 macOS 或 Linux 运维工作站运行[业务演练程序](../../apps/desktop/scripts/recovery-drill.mjs)。适用于自有身份与外部 OIDC。定时归档检查不会代替以下操作。只在获批的隔离恢复站点使用，禁止将恢复站与原站同时接入生产写路径。演练会真实创建一个实验、发出一条指令并评分，使用专用账号、项目和已批准的模型额度。

**灾前准备**　在工作站准备对应版本源码、锁定依赖和 Node.js 24.22.1。使用受信 CA，确保工作站和站点使用同步的 UTC 时钟。预先保存下列核准信息到独立保管位置。文件由当前账号独占，目录 0700，输入文件 0600。命令从源码根目录运行。

```bash
set -euo pipefail
umask 077
(cd apps/desktop && node_modules/.bin/tsc -p tsconfig.main.json --outDir .state/drill)
drill=(node apps/desktop/scripts/recovery-drill.mjs)
```

**灾前采集**　在备份覆盖的源站选择一个成功的互动任务，至少带一个非空输入附件和一个非空产物。选择已发布且不超过 8 MiB 的产物作为探针。将以下源站信息保存为 `SOURCE` 指向的私有 JSON 文件。

- `api`、`issuer`、`clientId`、`subjectSha256`、`organization`、`project`、`run`、`artifact` 的格式见下表。使用源站的工作台 HTTPS 地址、身份和任务信息。
- `platform`、`epoch`、`revision` 分别取自源站核准的 platform_id、platform_epoch 和 40 位小写构建提交号。

在独占终端登录，`BASELINE` 指向独立保管位置下不存在的文件。以下命令只读，不创建任务。成功后独立保管输出及其摘要，确保选取的恢复点已包含该任务。

```bash
( set -C; "${drill[@]}" capture "$SOURCE" > "$BASELINE" )
```

采集逐个下载该任务的全部输入和已发布产物，核对长度和 SHA-256。输出只包含标识、数量、长度和摘要。文件清单摘要还绑定组织、项目、任务、输入快照、文件顺序、名称、类型和产物所属的执行尝试。若采集失败，保留失败记录并改用新的输出路径。禁止用恢复站的结果补作灾前基准。

**宣告恢复**　在首次还原数据之前运行。FAULT 是实际故障时间，使用 UTC 的 YYYY-MM-DDTHH:mm:ss.sssZ。receipt 为站外核准的精确快照回执。DRILL 指向私有物理父目录下尚不存在的新路径。把输出的摘要独立保管，原目录和摘要保留到演练结束。禁止通过重新宣告缩短时间。

```bash
SEAL=$("${drill[@]}" declare "$DRILL" "$receipt" "$FAULT")
printf '%s\n' "$SEAL"
```

执行[离线恢复](#离线恢复)与[授权隔离](#隔离旧执行端并绑定恢复卷)。保留 activated.json。按原站版本启动恢复站，重新授权执行端，核对旧写者已停止，恢复受控模型路由、评分执行槽和预算。准备同一项目下新的演练根会话。只允许演练工作站向经过核对的恢复站访问业务接口。

**演练输入**　TARGET 是平铺的 JSON 对象，字段如下。UUID 与 SHA-256 均用小写。摘要按原始字节计算，文本使用 UTF-8，不增删换行。

| 字段 | 来源与约束 |
| --- | --- |
| api、epoch | 独立核准的新站工作台 HTTPS origin，例如 `https://restore.example.invalid:10051`，不含尾斜线。新 epoch 必须匹配启用报告。HTTP 发现端口不接收凭据。 |
| issuer、clientId、subjectSha256 | 核准的身份服务 issuer、桌面公开客户端 ID 和演练账号 sub 的 SHA-256。程序复用桌面 PKCE 登录，只在本机回环 10098 接收回调。 |
| organization、project | 演练账号有读写授权的原组织、项目 UUID。 |
| run、session、replySha256 | 灾前独立留存的已成功互动 Run UUID、所属会话 UUID、完整回复文本摘要。 |
| artifact、bytes、fileSha256 | 同一 Run 的已发布文件 UUID、原始字节数和摘要。选择非空且不超过 8 MiB 的探针文件。另按基线验证全量数据。 |
| filesSha256 | 使用独立保管的 BASELINE 中的同名值。将 run、session、replySha256、artifact、bytes、fileSha256 也从同一份基准复制到 TARGET。缺失灾前摘要时不能通过本版演练。 |
| dataset、datasetSha256 | 已保存的数据集版本 UUID 和版本摘要。只含一条无需审批、无需二次裁判的 exact_text 任务，评分器版本须可用。 |
| root、deployment、configurationSha256 | 恢复后专用根会话 UUID、目标部署 UUID 和核准的配置摘要。用新会话，避免复用历史互动状态。 |
| maxSpend | 核准的非负十进制金额字符串。仅按次数计额的演练可显式填 JSON null。始终限制一个候选、一次重复、最多一次运行。 |

IMPACT 为独立核账的 JSON 对象。point 和 fault 对应回执 UUID 和故障时间，inventorySha256 指向完整对账清单摘要，affected 是受影响对象的脱敏标识数组。firstMissing 和 lastMissing 为实际缺失记录的最早及最晚 UTC 时间。已确认无丢失时使用空数组和两个 null。无法确认时应保留未完成状态。程序检查时间范围和关联，清单真实性与完整性由独立核账确认。

**业务检查**　在独占终端运行并使用本机浏览器登录。不要转发或记录临时登录链接。完成耗时包含恢复、重新授权、人工核账及登录等待。

```bash
"${drill[@]}" verify "$DRILL" "$SEAL" "$RECEIPTS/activated.json" "$TARGET" "$IMPACT"
```

- 成功时生成 report.json，含各阶段完成时间、历史回复摘要、输入和产物数量、文件清单及下载摘要、执行与评分关联、缺失清单和时间指标。rpoMs 从采集开始算到故障，rtoMs 从宣告算到新运行的归档评分核对完成。退出码 0 表示业务及两个时间指标通过，2 表示业务恢复但至少一项时间超标。数据规模、链路带宽、独立故障域、所有受保护数据和现场证据仍需按 AC-24 单独核对。
- 退出码 1 表示检查未完成或失败。文件阶段发现快照、文件归属、清单或内容不符时，不提交新实验。查看私有目录的 failure-*.json 中最后阶段，先排查原因。单轮等待受令牌有效期及 15 分钟上限约束。超时不代表远端已取消。断线后使用原目录、原摘要和同一目标文件再次执行 verify。程序重新登录和检查历史，沿用第一次生成的实验 ID、清单摘要和请求键。已启动的实验只查询执行进度，禁止通过删除目录重复发起。已生成报告时拒绝覆盖。
