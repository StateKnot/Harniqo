# 按组织分批升级

适用于[独立组织部署](fleet.md)。每批一个组织，第一个组织先试运行。其他组织继续使用原版本。每个组织升级时有停接和停机窗口。共用控制库、在同一组织内混用两个版本、同步修改拓扑不适用。第一次从 106 升级时旧版没有进程登记表，须另行核对每台源机的安装清单。从 107 开始，排空前还会核对源服务的全部进程租约和发行清单摘要。更早版本按[兼容升级](../workbench/upgrade.md)先建立排空能力。

## 生成并审批计划

在受控运维机安装已核验的源版和候选版，保留不同的物理目录。所有路径用绝对路径，目录 0700、文件 0600、禁止链接。使用候选版内的脚本。每个管理目录 `admin/<组织 UUID>/` 保存该组织的 `migrator.database-url` 和入口 CA `trust.pem`。数据库使用受保护的本机转发，连接单独的 harniqo 库，端口在 10000–10100 内并避开已用端口。

在 `inputs/<组织 UUID>/` 放入原来的工作台和各执行机计划，按候选版本更新 workbench.json 的构建、版本及兼容窗口，保持已有平台 ID、代次、项目、登录设置和执行机身份。另放 grading.json，键为每台有评分容量的主机名，值为对应评分 Runner UUID，无评分节点用空对象。必须保留所有故障域。不得重新初始化组织。

准备 `spec.json`，其中 `control` 和 `runner` 取自独立审核的发行清单 SHA-256。下面的尖括号是待替换字段。

```json
{
  "inventory": "/srv/ops/fleet.json",
  "inputs": "/srv/ops/inputs",
  "admin": "/srv/ops/admin",
  "order": ["<试运行组织 UUID>", "<第二个组织 UUID>"],
  "source": {
    "root": "/srv/ops/old", "runnerManifest": "/srv/ops/old-runner/release.json",
    "control": "<源控制包摘要>", "runner": "<源执行包摘要>"
  },
  "candidate": {
    "root": "/srv/ops/new", "runnerManifest": "/srv/ops/new-runner/release.json",
    "control": "<新控制包摘要>", "runner": "<新执行包摘要>"
  }
}
```

```sh
R=/srv/ops/release-001
install -d -m 700 "$R"
python3 -IB deploy/saas/rollout.py plan "$R" --spec /srv/ops/spec.json
```

对照 `plan.json` 核准每个组织、迁移差异、发行物、`release/capacity.json` 和主机配置。独立保存输出的 sha256。所有步骤在同一台运维机使用同一个记录目录，按 order 设置 ORG，设置 APPROVED 为已审批的计划摘要。以下为分步调用示例，每步核对输出再继续。

```sh
rollout_site() {
  python3 -IB deploy/saas/rollout.py "$1" "$R" --organization "$ORG" --sha256 "$APPROVED" "${@:2}"
}
rollout_site drain
rollout_site status
```

## 切换一个组织

1. 以上函数使用 Bash。保持所有服务运行，等待 status 的 actual.gate.idle 为真。按[在途工作处置](../workbench/upgrade.md)完成审批、取消和核账。运行 `rollout_site seal`，保存返回的 binding。停止本组织所有旧版服务和自动重启，隔离写入者，核对无运行连接。
2. 对同一封存点完成数据库、对象、工作区、身份、密钥和配置的一致快照，在隔离环境验证配套恢复。由运营方的备份系统或审批人提供 `$R/recovery-$ORG.json`。其中 binding 原样复制封存回执，point 为恢复点 UUID，snapshots 对象中的 database、objects、workspaces、identity、secrets、configuration 分别为对应快照清单的小写 SHA-256。独立传递审批后的文件摘要。工具只核对回执绑定及完整性，外部快照的正确性与可恢复性由运营方验证。运行 `rollout_site migrate --receipt-sha256 "$RECOVERY_SHA"`。
3. 执行 `rollout_site tickets`，按输出的 Runner UUID 分发各自的 `runner-<UUID>.json`，通过独立渠道传递对应摘要。按[部署说明](fleet.md)切换该组织控制机和调度机，核验并安装候选控制包至 /opt/harniqo，部署 `$R/release/$ORG/<主机名>/` 中的单元、配置及网络限制，保留密钥和独立数据，重新加载单元并启动 API、Runner API、调度。此时仍处于 sealed。
4. 在停机的托管工作区节点用已安装源版执行 `python3 -IB deploy/private/runner_cutover.py "$TICKET" "$TICKET_SHA" "$RUNNER_PACKAGE"`。保留原账号、资源、挂载与网络限制。评分 Supervisor 单独按[评分节点说明](../runner/grading.md)切到核准的候选 Runner，更新单元执行路径与配置 buildId，保留身份和状态目录。补充新的未使用评分资源，禁止重新登记已消耗的资源。运维机脚本不通过 SSH 分发安装包和凭据。
5. 使用该组织有权列出部署的短期成员令牌文件。分别执行 `rollout_site verify --token-file "$TOKEN_FILE"`、`rollout_site promote --token-file "$TOKEN_FILE"`。探测 HTTP 和 HTTPS 发现，只通过 HTTPS 发送令牌完成桌面握手及读取部署。恢复接单事务再次检查版本、进程、调度租约、执行节点及评分资源。此前通过的组织也要通过在线检查。
6. 观察真实指令、会话和任务恢复，确认本组织稳定后执行 `rollout_site finish --token-file "$TOKEN_FILE"`。保存 completed 回执。只有此时才允许设置下一组织并开始 drain。最后一个组织完成后 phase 为 complete。

## 旧宿主升级

跨越迁移 129 且首次设置预留时，在制定计划前核对每台目标宿主。须先按正常运维流程迁移或结束占用并确认已清理。仍有工作区时停止本次策略变更，保留原工作区及数据。不要直接清空槽位字段。

1. 在候选站点的执行机输入中填写[预留数](fleet.md#3-执行边界)。保留原始 `plan.json`、`registration.json` 和已审批的备份。旧版排空和封存仍核对 Runner 身份、总容量和原有镜像等字段。
2. 第 2 步迁移成功后、签发切换票据前，复制原 `operator/registration.json` 到受保护的新文件，仅增加与计划一致的 `interactive_reserve` 和 `trial_reserve` 数字。使用候选版及该组织管理目录执行[预备登记](../private/execution.md#首次登记)中的 `runner-vm-preparer`。确认成功后，在已停机的执行机上以同样的登记文件更新 `operator/registration.json`，保持属主和 0600 权限。已登记预留的主机不能用此流程改配。
3. 源版切换工具仍使用旧格式 `operator/plan.json`。第 4 步切换完成后、验证和恢复接单前，在此文件补齐经审批的 `slotReservations`，其余字段和文件权限保持不变。后续升级将校验这两份文件与票据是否一致。若核对失败，保持封存并按原恢复点处置。

## 中断或失败

先用 `rollout_site status` 对照本地进度和数据库。写入步骤中断并留下 intent 时执行 `rollout_site reconcile`。它只接受原修订或可追溯的相邻修订，迁移没有改变清单时须重新执行迁移前检。只读探测失败可以修复后重试。若出现无关的修订、无法确认数据库状态或版本异常，停止升级。

用 `rollout_site halt` 永久停止本计划，数据库不可达时也能生成 handoff.json。它保存已完成、当次进度、版本和未开始的组织，不会替操作员停止在线服务。

交接文件写入后即使进度写入中断，停止仍生效。用 `rollout_site status` 查看停止状态、未核对的操作和数据库实际接单状态。使用原计划和组织再次执行 `rollout_site halt` 可补写进度。交接记录冲突时保留原文件，隔离并核对计划，不要删除记录后重试。停止后不能再用该计划执行 `reconcile` 或推进其他组织。

若已经恢复接单，先对当前运行版本执行[排空和封存](../workbench/upgrade.md)，保留新写入并核账。优先按当前状态向前修复。必须回退时隔离故障环境，在独立环境按已批准的原版配套恢复点恢复全部依赖，核对平台代次、工作区绑定和变更窗口内的新写入，完成恢复验证后再切换入口。禁止把旧二进制直接指向新库，禁止用旧快照静默覆盖新写入。后续批次重新生成并审批计划。
