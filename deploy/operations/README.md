# 执行运维与文件巡检

[私有部署与 SaaS 演练手册](dual-site-drill.md)列出工作台操作、故障控制、恢复条件和分站报告。

[权限与发行复核](isolation-drill.md)列出工作台跨组织回归和两种部署下的集中验收步骤。

平台运维通过专用管理机读取 `/var/lib/harniqo-operations/index.html`，按需刷新查看最新快照。面板按控制数据库汇总，显示排队、容量、失联、停止证明、在途消耗与对象健康。只有获准的运维人员和本机指标采集器可读。不要将目录挂到 HTTP 发现、租户站点或公共文件服务。

## 安装与权限

使用同一发行版的控制包和已迁移至 109 的数据库。私有版在控制节点运行。SaaS 每个独立主库及其对应的对象存储部署一个作业，若共享管理机，按库分开账号、凭据、unit 和输出目录。不要同时调度还原副本。监控数据只跨越本地机器边界进入运营方选定的监控系统。

- 创建无登录账号 harniqo-maintenance 和专用只读组 harniqo-ops。服务通过 systemd LoadCredential 读取迁移所有者数据库文件和 maintenance.json。账号只能运行受控版本，不能写安装目录。该服务拥有跨项目读写权限，勿把该账号或凭据授予面板读者。
- 内置 SeaweedFS 的新站点生成独立维护身份。已有站点与外置 S3 由平台管理员按[存储配置](../../apps/control-plane/workbench-assets/OBJECT-STORAGE.md)提供相同端点和桶的独立凭据，限制在 harniqo/ 前缀的读取和删除，按存储实现授予识别 404 所需的最小权限。不要重新初始化已有站点。凭据文件置于 /etc/harniqo-private，由 root 独占。SaaS 可用 systemd 覆盖配置更换凭据路径及私有 CA。
- 确认数据库和桶一一对应，存储保留、版本策略和备份已核实。没有对象服务时此作业不能完成巡检。控制面的调度与宿主停止保护独立运行。

以下命令供 Linux 站点管理员在安装目录执行，首次仅巡检。

```sh
systemd-analyze verify --man=no deploy/operations/harniqo-operations.{service,timer}
install -m 0644 deploy/operations/harniqo-operations.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl start harniqo-operations.service
systemctl enable --now harniqo-operations.timer
```

每次完成后约一分钟再运行。数据库会话锁阻止并发巡检。默认 inspect 写入巡检时间、观测结果与脱敏报告，只预览回收。完成核对并获得站点回收授权后，通过 `systemctl edit harniqo-operations.service` 写入以下配置并重载。切回 inspect 可停止后续删除。升级、还原或存储切换前停 timer，等待当前 service 完成，重新核实凭据和桶后再启用。

```ini
[Service]
Environment=HARNIQO_GC_MODE=apply
```

## 到期轨迹清理

迁移 113 后，原有文件回收配置仍只允许回收文件。自动清理执行轨迹需要站点另行启用。先复核历史保留设置和暂停要求，再在同一服务的 [Service] 段同时设置 `Environment=HARNIQO_GC_MODE=apply` 和 `Environment=HARNIQO_TRACE_RETENTION=apply`。要单独关闭轨迹清理，把后者改为 `Environment=HARNIQO_TRACE_RETENTION=inspect`。重载后查看下一轮报告。项目内的手动删除使用单独的保留管理授权。

每轮按任务 ID 检查至多 25 条终态任务。预览不推进游标，实际执行推进游标，到末尾后下轮从头开始。报告中 trace_enabled、trace_candidates 和 trace_deleted 分别表示开关、本轮符合条件和本轮已删除轨迹的任务数。候选数仅反映本轮扫描范围。遇到超时或事务冲突，本轮轨迹清理和游标修改一起回滚。文件回收另行提交。

## 到期文件清理

迁移 114 后，手动确认的输入和产物清理会立即撤下访问入口，进入已有的对象回收队列。站点处于 inspect 模式时队列等待处理。实际回收依赖 HARNIQO_GC_MODE=apply，存储删除失败会按精确对象键重试。收到存储确认后才扣减已用容量。清理影响对象存储中的当前文件，版本化桶的历史版本、独立备份与工作区副本遵循各自的保留策略。

按项目期限自动移除文件需要额外启用。先检查组织约束、历史项目策略和待处理数量，确认站点授权后在 harniqo-operations.service 的 [Service] 段配置以下两行并重载。

~~~ini
Environment=HARNIQO_GC_MODE=apply
Environment=HARNIQO_FILE_RETENTION=apply
~~~

将第二行改为 Environment=HARNIQO_FILE_RETENTION=inspect 可停止自动发起新清理。已确认的任务仍会继续回收。每轮最多选取 25 条终态任务作为起点，若输入由同一会话共用，会再按整个会话复核期限及关联引用。预览不推进扫描游标。file_retention_enabled 表示自动清理是否启用，file_candidates 统计本轮可清理的文件，file_detached 统计已撤下访问入口的文件。deletion_pending、failed_deletes 和 deleted 涵盖全部对象回收来源。

## 运行历史与审批审计清理

迁移 115 后两类作业默认只预览。先核对组织和项目策略、暂停状态、候选数量以及独立备份要求。在 harniqo-operations.service 的 [Service] 段启用 HARNIQO_GC_MODE=apply 后，只为已获授权的类别设置对应环境变量并重载服务。

- 设置 `Environment=HARNIQO_HISTORY_RETENTION=apply` 后，按终态任务清理指令和回复。重跑关联需要在同一会话一起核对。自动处理会等待已有回放事件清理完毕，轨迹作业仍需单独启用。
- 设置 `Environment=HARNIQO_AUDIT_RETENTION=apply` 后，按记录数清理到期审批和澄清审计以及关联请求。只要有待处理请求或任一记录未到期就保留该任务的审计。

分别改为 inspect 可停止对应类别的自动清理。每类每轮最多选择 25 条终态任务作为起点，预览不推进游标。history_enabled 和 audit_enabled 显示启用状态，history_candidates 和 audit_candidates 为本轮候选数量，history_deleted 和 audit_deleted 为本轮已处理数量。清理不会回收原生会话和独立备份。

## 到期报告清理

迁移 116 后，比较与实验报告默认仅预览。在已授权回收的站点，复核项目报告期限、组织约束、暂停和备份要求后，在 harniqo-operations.service 的 [Service] 段同时设置 `Environment=HARNIQO_GC_MODE=apply` 与 `Environment=HARNIQO_REPORT_RETENTION=apply` 并重载。将后者改为 inspect 可单独关闭自动报告清理。reports_enabled 表示开关状态，reports_candidates 和 reports_deleted 分别表示本轮符合条件和已清理的报告数。

每轮最多各检查 12 份比较和实验。按整个执行矩阵最近的任务结束、准入关闭、回执、评分和人工标注时间计算期限。无执行资格的试验保留在原清单中。尚未启动、缺少关闭证据或仍有待确认执行、评分和账单时跳过。所有准入失败且有明确关闭时间的报告也可以到期。预览不推进游标。

报告作业先于文件、轨迹、历史和审计作业执行。已移除的报告不再保护关联任务，各类数据仍需各自的作业开关和有效期限。同一轮内可能继续清理其他已到期数据。报告不可恢复生成，保留清单、自动评分依据、结算和导出登记。独立备份和用户保存的副本不受影响。

## 告警与处置

将 harniqo.prom 交给本地 textfile collector，监控抓取 job 命名为 harniqo-operations。用 `promtool check rules deploy/operations/alerts.yml` 检查并加载[规则](alerts.yml)，由运营方配置告警路由和独立的采集目标缺失监控。报告以临时文件逐个原子替换。作业错误时检查 systemd 状态及最后成功时间，超过五分钟的旧页面不能代表当前状态。

| 信号 | 核对与恢复 |
| --- | --- |
| 直连执行未确认就绪 | `harniqo_ops_direct_binding_unavailable` 统计仍占用写入权、原直连执行绑定已过期、停用或不再匹配的任务。持续两分钟触发执行待核对告警。按原工作区、实例代次和 Attempt 检查 Worker 与连接器，恢复原绑定后核对原生回执。就绪过期无法证明进程已停，保留写入权和预留额度。Runner 分配由下一项单独统计。 |
| 失联、写入者不匹配、VM 待停止 | [Worker](../../apps/control-plane/workbench-worker/README.md)按原分配恢复原生回执。[Runner](../../apps/runner/supervisor/service.mjs)续约、观察并交回停止证明，[Broker watcher](../runner/README.md)按所有权核对宿主域与进程，回收失效租约的受管 VM。Runner API 每五秒核对数据库。对照原节点的本地日志和分配记录，恢复原连接，保留未知写入者。若原 Runner 已撤销且签名停止证明留在原机，按任务 ID [导出待确认的停止证明](../runner/supervisor.md#export-a-pending-vm-stop)，再由[控制面核验并恢复](../workbench/runner-api.md#recover-a-stopped-vm-after-losing-its-runner)。不得凭过期时间重启第二个写入者或清空日志。 |
| 模型回执超时、异常释放 | 核对五分钟以上未确认的供应商请求。已有尝试的终态费用保留待结算，按[账单](../workbench/README.md#project-spending-and-reconciliation)补录，巡检不会释放资金。评分 VM 单独核对。 |
| 排队与容量 | 在线容量为有效注册报告的容量总数。检查批测组织、项目、模型池额度及交互预留。[调度器](../../apps/control-plane/workbench-store/087-provider-concurrency.sql)等待可用容量。[批测重试](../../apps/control-plane/workbench-store/088-trial-retries.sql)仅限能证明未派发或未授权、没有消耗证据并满足原策略的任务，至多一次。 |
| 文件缺失、损坏、读取超时 | 暂停回收，按受控恢复流程核对存储凭据和恢复点。单轮检查最多 25 个发布对象，按实际流长度与 SHA-256 判断。正常对象每天复查，异常五分钟后重查。超时保留上次缺失或损坏结论。超过 25 小时未巡检时检查吞吐。 |
| 回收积压 | 每次最多处理 50 项过期上传和 50 个对象候选。保留传输、有效写入、快照、产物及未释放尝试。只对日志中的精确键按[回收边界](../../apps/control-plane/workbench-assets/README.md#回收边界)操作。失败后按原键重试，确认删除后释放逻辑占用。历史版本与从未登记的对象须单独核对。 |
