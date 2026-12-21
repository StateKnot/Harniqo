# 私有站点的备份与离线恢复

M7-03 开发中。当前工具处理 PostgreSQL 17 物理备份、加密存储、保留预览及恢复到隔离目录和新卷。跨节点一致性采集、恢复后执行授权切换、定时完整演练尚未接通。恢复目录不得直接用作在线站点。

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

仅在完成业务一致性协调后使用。先停止新增写入，记录已运行的任务、外部调用与所有执行节点，等待实际写者停止或由可信存储提供一致快照。保持数据库在线。不得把运行中的数据库目录、写入中的 VM 盘或分开采集的对象数据和索引拼成恢复点。采集期间发生写入或节点失联则废弃本轮。停写流程仅用于隔离开发或已批准的维护窗口，周期备份需要一致性快照集成。

在 0700 的 `POINT` 中准备下列目录及文件。使用物理文件和独立副本，禁止硬链接、符号链接和设备文件。

| 路径 | 内容 |
| --- | --- |
| point.json | 采集前生成的下述元数据。started 使用带时区的 UTC 时间。workspaces 必须来自完整资产清单。 |
| config/ | 控制机私有配置目录的同批快照，保留 UID 和权限。包括站点、数据库访问、TLS、身份、对象、执行和密钥引用。 |
| release.json | 对应安装版本的清单，匹配站点 build_id 和身份模式。 |
| objects/ | SeaweedFS Volume、Filer、Master 数据与配置，或外部对象服务的一致导出，包含可恢复的元数据。 |
| images/ | 基础镜像、发行物和来源摘要，包含重建所需的控制与执行包。 |
| workspaces/ | 每个持久工作区按 UUID 建子目录，包含 active.raw、manifest.json 和对应原生文件。另存各执行节点的配置和盘归属至 config 下的独立子目录。 |
| raft.snap | 使用 OpenBao 时必须提供一致的 Raft 快照。custody 引用可恢复该快照的独立托管记录。 |
| postgres/ | 下方命令创建，须不存在。外部身份服务的数据及恢复责任由客户另行保障。 |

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
python3 -B deploy/private/database_backup.py capture "$POINT/postgres" --identity "$MODE"
python3 -B deploy/private/vault.py index "$POINT"
# 在此封存整个 POINT 为只读快照，后续步骤读取该快照。
receipt=$(mktemp "$RECEIPTS/point.XXXXXXXX")
"${vault[@]}" publish "$POINT" > "$receipt"
```

数据库工具按部署标签定位唯一运行实例，使用已安装的同版本镜像和服务网络命名空间的回环复制连接。仅支持默认表空间，要求本地复制策略允许该连接。归档含角色、业务数据和恢复所需 WAL，打包前检查数据库系统标识并运行 pg_verifybackup。index 为三个数据目录生成独立清单，后续恢复重新计算文件摘要。暂存文件不具备不可变性时不要发布。仅将退出码为零且内容完整的 JSON 回执存入独立可信台账。部分上传、无回执或仓库中的最新快照均不能自动晋升为恢复点。

## 离线恢复

切断旧站点和旧执行端的写入权限，记录灾难时间。恢复机隔离网络，按回执取回匹配版本安装包、仓库口令与密钥保管记录。使用独立台账核准的回执，按回执中的 identity 和 database 分别设置 MODE 与 DATABASE_SHA。将 NEW 设为 0700 私有父目录下尚不存在的目标。

```bash
"${vault[@]}" recover "$receipt" "$NEW"
python3 -B deploy/private/database_backup.py restore "$NEW/postgres" \
  --identity "$MODE" --manifest-sha256 "$DATABASE_SHA"
```

输出为新建的 Docker 卷 ID。不会覆盖运行卷、启动 Compose 或授予执行权限。仅在隔离网络恢复密钥与存储，检查数据库、对象、工作区引用和权限。核销旧授权，生成新恢复代次，逐一确认旧写者和 VM 已停止并重绑执行节点。无法核实的外部消耗和副作用保持待核对，禁止自动重试。上述切换仍待自动化，未满足时保持隔离。

## 保留与演练

`"${vault[@]}" retain` 仅预览。默认建议保留最近 2 天全部快照、30 个日点、12 个月点以及 hold 标记的快照。逐站核对独立回执、可用恢复点、保留义务和存储侧不可变副本，审批后才可用 `retain --apply` 移除过期快照引用。未自动执行 prune。不要把快照 ID 已改变的记录沿用为原回执。

按[原始基线](../../docs/operations/ACCEPTANCE-BASELINE.md)在上线前、每月和破坏性迁移或恢复策略变更后做完整演练。计时从宣告恢复起到登录、查询、文件、提交与评分通过，保留丢失窗口和受影响清单。回执时间只说明采集起点，不能证明 RPO 或 RTO 达标。
