# M2-07 文件生命周期

Assets 将上传、冻结输入和产物的数据库归属与真实 S3 字节连接起来。[对象存储配置](OBJECT-STORAGE.md)、[010 生命周期迁移](../workbench-store/010-object-lifecycle.sql) 和 [011 产物认领迁移](../workbench-store/011-artifact-publication-claims.sql) 是部署前置；迁移须由独立 schema owner 按顺序在事务中应用。API/Worker 不自动迁移，也不自动运行生产回收。

## 登记、发布与恢复

每次新 PUT 前，`workbench_objects` 已持久保存精确 key、组织/项目/主体、文件名、大小/hash，以及 upload 或 run/attempt 归属。对象 key 每次尝试独立且不可改写。009 已知的上传/产物 key 由010回填；数据库从未登记过的旧 bucket 对象不猜测、不列举、不删除。

上传中断时保留当前 key 和日志，CAS 释放本次传输认领。原上传重试先读回旧 key：内容正确则复用并校验本次调用者输入；确定不存在或 hash 不符才登记新 key、切换尝试，旧 key 仍可对账。完成接口也能读回恢复没有 `uploaded` 回执的对象；确认不存在/损坏时重置为可重传并返回 `VALIDATION_FAILED`。网络错误不会被解释为对象不存在。

产物按同一组织/项目/主体、Run、Attempt、逻辑文件名定位登记记录，再核对 size/hash。重试先读回，完整对象直接发布；已发布回执直接返回。逻辑身份 advisory lock 与持久 `writer_token` 防止并发重复 PUT；独立 `claim_until` 使用数据库时间限定为60秒，配合协调器每轮25秒的操作截止，不续期。失败只释放自己的 token；硬退出遗留的认领到期后可由同一 Attempt 接管。每次 GET/PUT 前、流校验及发布事务都复核当前 token 和期限，旧发布者不能提交或清除新认领。接管期间 `writer_until` 继续提供15分钟的对象回收保护；未知 PUT 的原 key 日志仍保留，确定缺失或损坏才登记新 key。

产物恢复允许已经开始且仍匹配当前精确 Assignment 的 Attempt 收口，即使对应 binding 已停用或不再健康；身份、代次、当前 active Attempt 和未释放检查继续生效。输入读取仍要求 binding 启用。本模块不授予原生执行权限；执行协调器须先取得同一 writer 的真实停止证明，再调用产物发布器。端到端硬退出与执行授权过期恢复的集中验收仍归原 M2-05。

上传的 `uploaded`/`ready` 状态、产物引用和日志 `published_at` 在对应数据库事务内提交。SQL COMMIT 或 S3 回执不明时保留精确记录，不凭本次异常删除对象。日志 `published_at` 是辅助审计，维护以实际上传/快照/产物引用为准。

快照创建、上传完成和上传过期使用同一 upload 行锁；多文件快照按 UUID 顺序加锁。数据库触发器再次检查归属、元数据和对象状态。快照先获得锁并发布引用，回收就保留内容；回收先留下 `expired` 墓碑，后续提交返回 `UPLOAD_EXPIRED`。未被任何快照保护且已过期的 ready 文件不能建立新引用。已受快照保护的内容和所有已发布产物均不属于此回收入口的删除范围。

## 显式维护入口

入口为 `reconcileAssets(db, store, scope, options)`，CLI 使用独立 migration-owner 数据库凭据，拒绝 API/Worker、superuser 和 BYPASSRLS 角色。`scope` 必须同时给出 organization、project、principal；每类最多检查 `batchSize` 个候选（默认25，上限100），默认时间预算30秒，上限120秒，SQL/锁等待和每次 S3 DELETE另有短超时。时间预算耗尽时不开始下一项；失败或超时不会回滚此前已完成的独立步骤。

默认只读预览，不加载 S3 凭据、不访问对象端点：

```bash
node apps/control-plane/workbench-assets/cli.ts \
  /absolute/private/migration-database-url \
  ORGANIZATION_UUID PROJECT_UUID PRINCIPAL_UUID \
  --dry-run --batch=25 --duration-ms=30000
```

管理员审阅 scope 和预览结果后显式应用，并使用拥有该 bucket 前缀删除权限的独立 S3 配置：

```bash
node apps/control-plane/workbench-assets/cli.ts \
  /absolute/private/migration-database-url \
  ORGANIZATION_UUID PROJECT_UUID PRINCIPAL_UUID \
  --apply --assets-file=/absolute/private/maintenance-s3.json \
  --batch=25 --duration-ms=30000
```

`--before=ISO_TIMESTAMP` 可固定本次截止时间；不能超过数据库当前时间，未传入则采用数据库当前时间。`--after-upload=UUID`、`--after-object=UUID` 分别承接结果中的双游标；`hasMore=true` 时可继续当前扫描。后续周期应从空游标重新开始，才能覆盖失败重试、新到期对象和 ID 位于旧游标之前的记录。命令输出仅含计数、游标和是否还有候选，不输出凭据、业务文件或内部 object key。

预览中 `examinedUploads` 表示拟到期回收的上传，`expiredUploads` 只有实际应用才增加；`eligibleObjects` 包含拟过期上传的对象。应用中的 `deletedObjects` 表示本批收到删除确认且记账成功的精确对象操作，包含墓碑周期重删，不等于独立对象累计数或实际释放磁盘字节数。`failedDeletes>0` 时 CLI 以非零状态退出，保留可重试记录。

## 回收边界

- 默认上传 TTL 为一小时。过期且没有任何 snapshot 引用的上传（包括 ready）可转为 `expired`；保留原 ID、幂等键及元数据墓碑，相同键仍返回410，逻辑上传 quota不再计入。对象存储实际释放取决于删除完成及其版本/保留配置，不能把逻辑 quota释放当作物理磁盘测量。
- 活跃传输、有效 writer 窗口及未确认释放的 Artifact Attempt 均跳过。新对象 writer 窗口15分钟，普通孤儿最早24小时后可回收；已过期上传对应对象可以提前进入候选，但仍须满足 writer/引用保护。
- 只删除日志中的精确 key。先提交不可重新引用的 `deleting` 状态，再调用 S3 DELETE，最后记 `deleted`。DELETE 成功而返回丢失，或数据库完成回执丢失时，下一批可安全重复同一个 DELETE。
- writer期限不是 S3 服务端停止证明。`deleted` 墓碑保留，距离 `last_delete_at` 至少24小时后再次成为精确重删候选，处理延迟 PUT 在首次 DELETE 后重新出现的内容；仍受 scope、batch、时间和游标限制。[站点运维作业](../../../deploy/operations/README.md)可按计划运行。默认只巡检，启用自动回收须明确设置 apply。
- API/Worker 对日志只有登记、读取、发布和 writer认领列权限，不能更改回收状态/记账或删除日志。墓碑不恢复为可发布状态；回收、发布和引用的数据库检查保持互斥。

本入口不实施已引用输入、已发布产物或数据库墓碑的最终保留/销毁政策，也不清除数据库从未记录的旧对象。跨站备份、bucket版本历史清理、正式保留政策和真实 SeaweedFS/S3 故障/容量验收仍属于原M7/M8及集中验收；本轮不把它们标为完成。
