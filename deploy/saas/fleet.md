# SaaS 服务部署与扩缩容

已有站点按[组织分批升级与故障交接](rollout.md)切换版本。

适用 Ubuntu 24.04 amd64、systemd 255、cgroup v2 和可用的 cgroup BPF 网络过滤。控制面与执行机安装[同一提交的 Linux 发行物](../private/README.md#组装和传递)，统一路径 /opt/harniqo。控制节点和调度节点安装含 Harbor 的控制包，执行节点安装 Runner 包。SaaS 不启动私有版的单机 Compose、API 和内嵌调度。TLS 入口、四层负载均衡、高可用 PostgreSQL 17、S3、身份和 Secret 服务由运营方部署并提供独立验收证据。

## 1. 准备清单

每个组织使用独立的数据库实例或隔离集群、管理角色、对象存储桶与访问策略、身份受众、密钥授权、执行身份和工作区。数据库角色名固定，应避免在共享角色命名空间内复用跨组织登录。入口可承载多个组织。每个组织分别配置工作台地址、API 内部证书名和 Runner 证书名。桌面入口只将该组织请求发给对应的 API。Runner 入口是专用内网四层透传，保留双向 TLS，使用已登记的入口来源地址，不在代理上解密客户证书。

从 [fleet.example.json](fleet.example.json) 建立真实清单。示例只说明一个组织的结构，示例域名和 TEST-NET-1 地址必须替换，容量均为假设值。增加组织时添加独立 sites 项，不能复用其他组织的主机或地址。操作员将每台机器的 name 与真实物理资产绑定，failureDomain 按会一起失效的区域填写，同宿主多个进程不能登记为多台机器。

| 字段 | 规划口径 |
| --- | --- |
| edges、controls、workers、execution | 公共入口、组织 API 与 Runner API、独立调度进程、专用执行节点。一个物理资产只记一次。 |
| subscriptions | 组织目标与每个控制节点独立测得的 SSE 上限。当前每个 API 进程最多 128 个订阅，每名使用者最多 16 个。 |
| minimumSlots、slots | 故障后仍需保留的交互、实验、评分及弹性容量和每台主机的实际配置。四项不重叠。弹性容量计入工作区总数，在线分类、预算和授权仍受项目与资源池配置约束。 |
| cpu、memoryMiB、diskGiB | 两个数字分别为物理总量和分配给 Harniqo 前的实测可用量。每个槽位按 2 vCPU、宿主 5120 MiB 和 diskPerSlotGiB 预留。磁盘填真实预分配、种子和增长开销，至少 16 GiB。保留至少 25% 物理资源及 50 GiB 磁盘底线。 |
| dependencies | PostgreSQL、对象、身份、Secret、桌面入口和 Runner 入口。addresses 为服务实际访问或转发来源 IPv4 地址。capacityPercent 按故障域填写可承载本组织目标负载的百分比。只统计可独立提供服务且完成故障切换验证的容量，不能将只读副本直接视作可用写入容量。 |
| dns、modelIPs | 批准的解析器和上游模型服务地址。域名证书校验和网关的逐条路由授权仍然生效。不得使用通配网段。 |

```sh
umask 077
python3 -I -B deploy/saas/fleet.py "$INVENTORY"
```

工具计算正常状态及依次移除任意一个故障域的结果，检查每个组织独立目标、六项外部依赖余量和整个部署的订阅与槽位下限。它不会探测真实主机、证明故障切换或改变调度。正式容量测试仍须覆盖[基线](../../docs/operations/ACCEPTANCE-BASELINE.md)的至少 10 个组织、每组织 2 个项目、100 个活跃订阅、20 事件/秒和 8 个混合 VM 槽位。任务公平、存量 VM 对账和实际资源回收分别验证。

## 2. 部署控制面

在专用管理机为各组织独立完成[初始化、登记和绑定](README.md#开通与停用)，先保留 pending。迁移管理员通过已认证的本机转发访问各自 PostgreSQL 主库，禁止直接对外暴露管理员服务。把站点的公开工作台配置放在 `$INPUTS/<组织 UUID>/workbench.json`。文件格式与[安装器生成的配置](../private/control.py)相同，组织及平台 ID、epoch 和发行版本必须与登记一致。使用独立身份服务或外部 OIDC 时均需核对 issuer、jwksUri、audience 及 desktopClientId。共用 issuer 时，为每个组织分配不同的 API audience，并在身份服务上限制每个访问令牌的目标组织。工具在仅生成控制面和完整部署时都会拒绝重复的 issuer 与 audience 组合。

```sh
python3 -I -B deploy/saas/fleet.py "$INVENTORY" --inputs "$INPUTS" --output "$STAGE" --controls-only
```

输出为新的绝对物理目录。根目录保留 capacity.json 供审核。将 nginx.conf 交给[入口管理员](README.md#多组织入口)，按该流程检查并逐台部署。控制和调度节点只接收 `<组织 UUID>/<主机名>` 中自己的单元及配置。每个角色的文件放入 `/etc/harniqo-saas/<角色>/`，父目录由 root 持有，目录 0700、普通文件 0600、禁止链接。敏感文件通过独立密钥系统在目标主机投放。单元使用 LoadCredential，不把凭据写入环境变量或命令行。

| 角色目录 | 工具提供 | 需要另外投放 |
| --- | --- | --- |
| api | workbench.json、discovery.json | control.database-url、trust.pem、assets.json、覆盖 apiName 的 api.pem 和 api.key |
| dispatch | workbench.json、discovery.json | control.database-url、trust.pem、assets.json。无监听端口，不持有入口或 Runner 签发私钥。 |
| runner | workbench.json、broker.keys | runner_api.database-url、trust.pem、assets.json、覆盖 runnerName 的 runner.pem 和 runner.key、runner-issuer.pem 和 runner-issuer.key、清单列出的独立 32 字节 Broker 密钥 |

每个执行或评分 Broker 分配不同二进制密钥，所有 Runner API 副本配备相应的 `execution.<主机名>.key` 和 `grading.<主机名>.key`。数据库文件只含对应角色的 PostgreSQL URL。跨机连接使用 sslmode=verify-full 及可读的签发 CA，或使用经认证且只在本机回环监听的专用转发。assets.json 使用本站 S3 的 HTTPS 配置，凭据仅允许本组织专用桶。trust.pem 为本组织的验证链。按访问需要将受控转发的回环地址填入对应依赖列表，避免把共享回环地址用于不相干的角色。

按主机选取已审查的单元，使用 systemd-analyze verify 校验，安装到 /etc/systemd/system 后执行 daemon-reload。先起 harniqo-saas-runner.service，再起 harniqo-saas-dispatch.service，最后起 harniqo-saas-api.service。确认两端 Worker 自检、站点绑定和入口后端健康。运行时 service 必须能读取本角色文件，其他服务文件必须不可见。仅允许入口节点访问工作台 TLS 端口，Runner API 仅允许对应的内网负载均衡来源。主机和云防火墙都要按源与端口限制。不要将 Worker、数据库或密钥服务开放到公网。

## 3. 执行边界

每台工作区宿主的输入文件 `<主机名>.json` 使用[执行机计划](../private/execution.md#工作区容量预留)。将 `slotReservations` 中的 `interactive` 和 `trial` 分别填为清单中该宿主的同名值。例如示例站点每台宿主应配置 `"slotReservations": {"interactive": 2, "trial": 1}` 和 7 个工作区网络，余下 4 个为弹性位置，另设 1 个独立评分位置。控制面按登记值执行分配。生成部署和升级计划时核对清单和执行机计划，签发切换票据及恢复接单前核对实际登记。实际压力下的延迟与公平性另见[容量验收](../../scripts/qualification/capacity/README.md)。

使用管理节点上对应组织的 bootstrap 目录，按[通用登记命令](../workbench/runner-api.md#operator-enrollment-and-revocation)运行 `runner-enroll`。按[执行节点说明](../private/execution.md#首次登记)中的原始票据流程填写七项身份与地址字段，使用 `enrollment.token`。SaaS 单独部署控制组件，`runner-enroll-private` 依赖私有版控制机的安装目录。为每台工作区宿主登记独立执行目标与 Runner，槽位数为 interactive、trial 和 flex 之和，证书入口为 `https://<runnerName>:<runnerPort>`。评分另按[独立评分说明](../runner/grading.md)登记，与执行身份和密钥分开。预备账号独占 user manager，须使用专门的非登录服务身份。将各非纯评分节点的非秘密 plan.json 存为 `$INPUTS/<组织 UUID>/<主机名>.json`。票据、模型密钥和数据库凭据不进入该目录。在启用新节点前生成完整配置。

完整部署和升级都要在各组织输入目录加入 `grading.json`，仅生成控制面时可省略。键为有评分槽位的主机名，值为对应评分 Runner 的小写标准 UUID。每台评分主机登记一次，禁止与任何组织的工作区或其他评分主机共用 Runner。使用管理员持有的绝对物理目录，主机计划和评分清单为 0600 普通文件，不能用链接。示例仅表示格式，需替换为实际回执。

```json
{
  "execution-west": "9fd5a22b-b014-47fc-8658-5a2d56270ab7",
  "execution-east": "341ee559-b092-443a-bcd7-42a8753c1841"
}
```

核对登记与实际主机、容量一致后执行下列命令。清单检查仅覆盖声明值。

```sh
python3 -I -B deploy/saas/fleet.py "$INVENTORY" --inputs "$INPUTS" --output "$RELEASE"
```

核对两次生成的控制文件一致。将各节点专用的 *.service.d/50-network.conf 安装到对应的 /etc/systemd/system/ 服务目录下。将 preparer-manager.conf 单独放入专用账号的 `user@<实际 UID>.service.d/`，在首次启动用户管理器前生效。执行 daemon-reload，逐项检查 cgroup BPF 实际附着和拒绝流量。若内核未强制执行或主机未落实等价 ACL，保持节点未准入。不得给普通登录用户安装该限制。

| 身份 | 允许的网络范围 |
| --- | --- |
| 预备与资源 Broker | 回环的专用数据库转发及本地 Unix socket |
| 执行 Supervisor | Runner 入口、解析器和本机已登记的工作区来宾 |
| 评分 Supervisor | Runner 入口与解析器，评分 VM 不挂网卡 |
| 每个模型网关 | 仅对应来宾、回环转发、批准的解析器、模型及明确启用的工具服务 |

网络地址过滤按进程生效，不能替代虚机的独立 /30、libvirt 过滤器、端口策略和应用授权。禁用未授权转发、NAT、宿主元数据访问和跨租户网络。客户模型地址变动时先核准新地址、更新策略和验证证书，再移除旧地址。只有在检查通过后才能激活组织和发布目标。

有成员 MCP 授权时在 site 增加 mcp 对象。gatewayIPs 是执行端工具和授权端点地址，consentIPs 是控制端授权服务地址，projections 仅列 `<secret UUID>.<版本>.json` 文件名。将不含令牌的授权投影与最小权限 openbao.json 放入 api 目录。执行计划增加绝对 mcpDirectory，指向网关账号独占、末级名为 mcp 的授权目录。网关使用单独的 OpenBao 授权和[已批准的工具绑定](../workbench/README.md)。不得在 API 和网关间混用令牌。

服务型 MCP 使用[按版本绑定的 OpenBao 凭据](../private/README.md#服务型-mcp-凭据)。把工具地址加入 gatewayIPs，在网关账号的 mcpDirectory 放置绑定文件和该节点独有的 gateway.pem、gateway.key。安装检查使用另一套证书。两端各自经本机受限转发访问 OpenBao，地址为 https://localhost 加站点选定端口（10000 至 10100，排除 10023）。服务绑定文件和私钥均不放入 API 目录或 projections 清单。迁移旧路由后移除网关明文令牌。

## 4. 扩缩容

先在清单加入新主机，重新计算所有故障域。先配置凭据、入口来源和 Broker 验证清单，再加入 API 后端、启用 Worker 或发布新执行目标。新增 Worker 会参与现有持久队列，不需要复制任务。缩容时先对移除后的清单重算余量。按入口、控制、调度、执行分批排空，确认凭据轮换、订阅重连和停止回执。清理完成前保留旧 Broker 验证密钥和原平台代次。失联中的 VM 继续占用资源，不能因备用主机上线而在新主机上强制恢复同一写入会话。

[执行运维与文件巡检](../operations/README.md)按独立控制数据库和存储桶配置。管理机与租户访问入口隔离。
