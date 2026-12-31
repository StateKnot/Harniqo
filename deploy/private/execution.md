# 私有执行节点首次配置

适用范围为独立的 Ubuntu 24.04 amd64 执行机、单个项目的专用执行目标和托管 VM。独立评分另按[评分部署](../runner/grading.md)操作。下文假设已安装 [Runner 离线包](README.md)，在 /opt/harniqo 下执行。控制机和执行机使用同一版本。客户端可用 HTTP 或 HTTPS 发现平台，Runner API 必须用专用 HTTPS 入口。

## 先准备长期资源

1. 满足[托管宿主前置条件](../workbench/managed-host.md#configure-the-linux-host)。准备三个不同的非 root 账号和仅含三者的读组。预备账号独占 Broker、受控 libvirt 权限、工作区基础盘和持久用户服务，开启 linger。Runner 与模型网关均无需 libvirt 权限。核对 KVM、磁盘余量、QEMU 遍历、私有目录权限。角色目录和 IPC 不继承 ACL。
2. 在控制机完成项目、执行目标、池、审批及[预备授权](../workbench/README.md)。以下示例的变量均为真实登记值。在两端配置[专用回环转发和网关证书绑定](README.md#跨机连接和按需签发)。每条模型路由使用本项目授权的自动换发绑定文件。其父目录归网关账号独占，绑定旁保留原有 gateway.pem 和 gateway.key。
3. 在执行机准备 root 独占的绝对物理目录，例如 /etc/harniqo-execution-input。目录 0700，文件 0600，无链接，上级目录由 root 持有且禁止组和其他用户写。按下方命令从[样例](execution.example.json)创建 plan.json，在签发前把保留的字段全部换成现场值。base 使用已导入并核验的工作区镜像及来源摘要，imagesRoot 指向预备账号的 images 目录。首次恢复代次从 1 开始。每个槽位占一个专用私有 /30 和两个未占用端口。核对宿主已有路由、网络 UUID、网桥、MAC 和监听端口，不复用现存定义。槽位顺序固定。
4. 通过批准的私密通道投放以下输入。trust.pem 是验证 Runner API 服务端的信任链。broker.key 是与控制机 Runner API 配对的 32 字节二进制凭据，只分配给获准的可信 Broker 宿主。provisioner.database-url 和 model_gateway.database-url 分别来自控制机对应角色，连接 127.0.0.1 的转发端口。禁止提供管理账号、控制机签发私钥或整个控制机目录。配置前先核对基础盘，保留五分钟票据的有效时间。

执行机管理员在安装目录生成计划。目录应已按第 3 步准备好。命令拒绝覆盖已有文件。

```sh
cd /opt/harniqo
umask 077
python3 -I -B - <<'PLAN'
import json
from pathlib import Path
plan = json.loads(Path('deploy/private/execution.example.json').read_bytes())
for key in ('platformOrigin', 'platformId', 'platformEpoch', 'runnerId',
            'organizationId', 'projectId', 'executionTargetId'):
    del plan[key]
with Path('/etc/harniqo-execution-input/plan.json').open('x') as out:
    json.dump(plan, out, indent=2)
PLAN
```

首次登记时，执行机从控制机签发的文件补入上述七项。若需固定预期项目或目标，可在计划中显式填写相应值。任何已填写的值都必须与登记一致，不能保留示例占位值。

## 工作区容量预留

控制面应用迁移 129 后，执行机的 `plan.json` 可增加顶层字段 `"slotReservations": {"interactive": 2, "trial": 1}`。两个整数都要填写，最小为 0，总和不能超过 `slots` 的长度。这个例子需要至少三个工作区。省略整个字段时沿用原行为，所有工作区都可共享。评分使用单独的 Runner 和名额。

按计划中的网络顺序从 1 编号。前两个位置留给交互请求（含单任务对比），第 3 个留给实验 Trial，余下位置为弹性容量。两类请求都先占用本类名额，再使用弹性位置。客户端不能指定类别或位置。正在清理或尚未确认停止的工作区继续占用原位置。独立比较与批测等待可用名额，普通工作区无名额时返回容量不足。

首次登记前核对生成的 `operator/registration.json` 中的 `interactive_reserve`、`trial_reserve` 和总数 `slots`。已有登记只能按相同配置重放。旧版未配置预留的宿主可以在确认无占用后一次性补录，参见[旧宿主升级](../saas/rollout.md#旧宿主升级)。

## 首次登记

控制机以管理员身份执行。先完成授权再签发五分钟有效的单次票据。将 `CAPACITY` 设为计划的槽位数（1 到 50），将 `TICKET_FILE` 设为管理员独占的 0700 目录下尚不存在的绝对文件路径。

```sh
node/bin/node deploy/workbench/bootstrap.mjs /etc/harniqo-private preparation-host grant \
  "$ORG_ID" "$PROJECT_ID" "$TARGET_ID" "$EPOCH"
node/bin/node deploy/workbench/bootstrap.mjs /etc/harniqo-private runner-enroll-private \
  "$ORG_ID" "$PROJECT_ID" "$TARGET_ID" "$POOL_ID" "$EPOCH" "$CAPACITY" "$TICKET_FILE"
```

保存控制机回执中的 `runnerId`、`expiresAt` 和 `enrollmentSha256`。通过批准的私密通道将票据原样投放为执行机的 `/etc/harniqo-execution-input/enrollment.json`，保留换行，属主 root，权限 0600。通过独立可信渠道取得控制机回执，将其中的 `enrollmentSha256` 赋给执行机变量 `ENROLLMENT_SHA256`。不要从收到的票据自行计算期望摘要。执行机的 `trust.pem` 和 `broker.key` 必须与控制机对应文件逐字节相同。

执行机管理员在票据过期前运行以下命令。

```sh
python3 -I -B deploy/private/execution.py prepare --input /etc/harniqo-execution-input \
  --enrollment-sha256 "$ENROLLMENT_SHA256"
python3 -I -B deploy/private/execution.py check
op=/var/lib/harniqo-execution/operator
systemd-analyze verify --man=no "$op"/*.service
```

摘要、版本、已固定的身份、槽位数量或凭据不匹配、票据过期时，prepare 在发布前终止。若需重发，先按[撤销步骤](../workbench/runner-api.md#operator-enrollment-and-revocation)使用原登记范围和回执的 Runner ID 撤销旧登记。已有安装先按下文故障流程处理。

兼容旧流程时，控制机使用 `runner-enroll`，执行机在计划中手工填写全部七项并核对站点，`platformOrigin` 填专用 Runner API 地址。票据投放为 `enrollment.token`，不要提供 `enrollment.json` 或 `--enrollment-sha256`。旧流程缺少上述跨机一致性校验。

prepare 在 /var/lib/harniqo-execution 原子发布新目录，拒绝覆盖。check 在各自 UID 下读取生成文件，对照管理员保存的首次安装摘要，校验证书、路由绑定、票据格式和完整工作区基础盘。两条命令均不联网注册，不启动服务，不改防火墙。只有全部检查通过才继续。

1. 检查 operator 中的服务和网络定义。示例为两个槽位。管理员确认没有同名定义后，对每个槽位安装 nwfilter 和网络。禁止启用 NAT、DNS 或转发。按站点规则只允许对应网关和连接器端口。检查隔离后再允许调度。

```sh
for i in 1 2; do
  virsh -c qemu:///system nwfilter-define "$op/slot-$i.nwfilter.xml" || exit 1
  virsh -c qemu:///system net-define "$op/slot-$i.network.xml" || exit 1
  id=$(python3 -c 'import sys, xml.etree.ElementTree as E; print(E.parse(sys.argv[1]).findtext("uuid"))' "$op/slot-$i.network.xml")
  virsh -c qemu:///system net-autostart "$id" || exit 1
  virsh -c qemu:///system net-start "$id" || exit 1
done
```

2. 在票据过期前安装并启动 Runner。确认单元路径空闲，网关转发已启动。新 Runner 初始没有工作区，注册成功后再登记预备配置。

```sh
install -m 0644 "$op/harniqo-private-runner.service" "$op"/harniqo-model-*.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now harniqo-private-runner.service
journalctl -u harniqo-private-runner.service -n 20 --no-pager
```

3. 核对 operator/registration.json 的 runner_id、槽位数、镜像和 Broker 指纹。以 0600 安全交给控制机管理员。仅在控制机执行以下登记，使用回执对应的绝对文件路径。登记要求 Runner 已取得有效证书。

```sh
node/bin/node deploy/workbench/bootstrap.mjs /etc/harniqo-private runner-vm-preparer "$REGISTRATION_FILE"
```

4. 在执行机启动每个网关，例如 `systemctl enable --now harniqo-model-1.service harniqo-model-2.service`。将 operator/harniqo-private-preparer.service 单独交给预备账号，由该账号安装到自己的 ~/.config/systemd/user/ 下。使用该账号的真实用户会话运行 `systemctl --user daemon-reload` 和 `systemctl --user enable --now harniqo-private-preparer.service`。检查各自 journal、控制机登记与容量，随后按[托管工作区](../workbench/managed-host.md#workspace-vm-placement-migration-034)办理发布和成员准备。

## 故障与退役

预检失败时根据最后一个角色核对账号、组、文件来源、有效期和镜像摘要。不要重写首次安装摘要来绕过检查。票据过期或配置错误且尚未投入使用时，先在控制机撤销旧登记，停止关联单元，核对无活动工作区，隔离保存失败目录与日志，使用新的票据和登记重新准备。已投产的节点保留原目录、身份库和工作区，禁止重新生成密钥后直接复用存量实例。生成的控制器及槽位叶证书有效期 365 天，提前排空并迁移至新登记。网关上游身份单独按 90 天周期轮换。

退役时先停新任务，排空并核对清理回执。停止并禁用预备用户单元、模型网关和 Runner，撤销登记和路由授权。确认无其他引用后按 UUID 停用并取消相应网络及过滤器定义，最后停用转发。备份和清理遵循[私有部署说明](README.md#停用和卸载)。

## 执行机原位升级

排空前，使用**候选版本**的源码目录，以能读取原基础盘的预备账号，按[基础盘校验](../runner/workspace-vm.md)运行 `workspace_vm_base.py verify`，传入当前登记的四个固定值。出现 `guest_runtime_mismatch` 表示基础盘中的 Guest 文件与候选版本不同，即使 Adapter 相同也无法原位切换。保留旧服务、基础盘和恢复点。需要新 Guest 时，先在独立执行机用候选版本构建基础盘，按首次安装流程登记并验收新工作区。原工作区如需保留数据，按[排空后的离线导出流程](../workbench/managed-host.md#export-a-drained-revision)核对版本、备份与目标暂存条件，保留源盘和停止凭据。不得改写清单或登记值。

与[控制面升级计划](../workbench/upgrade.md#切换托管工作区执行机)配套使用。适用于既有登记、基础盘和槽位布局不变的工作区执行机，保留原身份库和磁盘。升级前在同一维护窗口排空任务，停止并禁用预备账号的用户单元、所有模型网关及 Runner，保留原单元文件、账号会话和网关转发。确保没有其他服务管理器会启动旧进程。核对每个工作区的停止证明和物理资源后完成协调备份。禁止重新执行首次登记或 `prepare`。

在控制机进入 `runners` 阶段后，从执行机**当前发行包安装根目录**执行。要求新旧版本均支持此工具，安装根目录为 `/opt` 的直接子目录。票据路径为本节点收到的管理员独占普通文件，`TICKET_SHA256` 取自已批准计划输出，`RUNNER_PACKAGE` 为对应离线包目录。预留一份临时包和独立安装空间。

```sh
python3 -IB deploy/private/runner_cutover.py "$TICKET" "$TICKET_SHA256" "$RUNNER_PACKAGE"
```

工具核对源发行包、平台代次、组织、项目、执行目标、Runner ID、槽位、镜像和 Broker 登记。它在独立目录安装候选包，用原角色核对配置、证书、基础盘以及 SQLite 独占锁、登记身份和未完成的指派。以预备账号在分配锁和各工作区锁内核对原生绑定、停止证明与实际 VM 资源。原有服务必须已停止，单元文件须与已知定义匹配。切换时分别更新系统单元及预备账号的用户单元，复核实际进程的 Node 可执行文件。升级后的 Runner 从发行清单读取构建号，保持原 SQLite 身份与请求记录，不依赖一次性注册票据。

`started` 仅表示本机单元已启动。保留命令返回的目录和版本，后续在新目录管理。控制机晋级时还需验证对应的握手、心跳和可用容量。节点启动失败时保持封存，检查停止状态、单元、凭据、配套包及业务数据，不删除 SQLite、Broker 日志或工作区。中断后重试前先确认所有相关服务均已停止，使用相同票据、摘要与原安装目录。若进入恢复流程，先隔离并停用全部执行节点，再按[完整恢复](recovery.md#隔离旧执行端并绑定恢复卷)办理。
