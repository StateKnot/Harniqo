# SaaS 组织访问管理

M7-02 已提供[服务部署与扩缩容工具](fleet.md)，多机负载、故障切换和隔离待集中验收。每个组织使用独立工作台地址和配置明确绑定的 API 副本组。控制面校验签名、issuer、audience、客户端和精确的用户映射。组织取自受信的服务端配置，禁止从请求域、URL 或 JWT 的自定义组织声明临时选择数据库角色。项目成员权限与模型、存储、执行配额分别检查。

## 开通与停用

1. 由迁移管理员运行[平台初始化](../workbench/README.md)，应用所有迁移，包括 `103-organization-admission.sql` 和 `104-saas-site.sql`。为组织建立项目、预算及初始维护者映射。未配置 `access.admission` 的私有站点无需登记。SaaS 必须先完成登记再对外发布。每个副本配置 `workbench.json` 的 `access.admission` 为 `"saas"`。组织、平台、epoch、身份服务配置须在同组副本间一致。
2. 下列命令在受控管理节点执行。`PRIVATE` 指向管理员独占的 bootstrap 目录，使用已认证的数据库连接或指向高可用主库的受限本机转发，禁止对外提供管理入口。`ORG` 使用已创建的组织 UUID。以下变更单号和额度仅为示例。每条变更带上已读到的版本和组织内唯一变更单号。失败后先查状态，禁止盲目追加新版本。

```sh
organization() {
  node/bin/node deploy/workbench/bootstrap.mjs "$PRIVATE" organization "$ORG" "$@"
}
organization register 0 OPS-7101 1200 100
organization status
organization bind "$PLATFORM_ID" "$PLATFORM_EPOCH"
organization activate 1 OPS-7102
organization limits 2 OPS-7103 1500 120
organization suspend 3 OPS-7104
organization resume 4 OPS-7105
```

3. register 先进入 pending。在首个组织激活前，使用 workbench.json 的 platform.platform_id 和 platform.platform_epoch 执行 bind。SaaS 使用每组织独立的数据库和角色凭据。bind 只用于空闲的新站点，在数据库内对身份、成员、预算、登记、比较和批测队列添加组织约束。遇到别的组织会整体回滚。相同参数可重试，已绑定后不允许直接更换平台或代次。绑定前停止所有旧进程，禁止把已混用多个组织的库直接用于此拓扑。核对项目审批、隔离和可用容量后才能 activate。limits 的最后两项分别是每分钟补充量和瞬时上限。组织在 PostgreSQL 中共用一个令牌桶，跨副本合并计算。首次授权请求扣一次，文件与事件流的持续鉴权不重复扣费。限流返回 HTTP 429 和 `QUOTA_EXCEEDED`。身份不符、未开通或暂停返回 403。更改状态不清除业务记录或篡改已下发的任务。暂停组织仍须单独核对在途任务、队列和资源，按已有停止流程收取回执。
4. 停用后可按新版本恢复。永久退役须按组织完成数据交接、执行资源排空、凭据和路由撤销。仅 pending 或 suspended 可执行 `organization retire CURRENT_REVISION CHANGE_REF`。retired 禁止再次激活。历史表 `harniqo.organization_admission_history` 记录版本、状态、额度、数据库会话账号、时间和变更引用。将变更引用与实际操作员审计关联。平台 API 账号没有策略写入权限。停用与销毁分开执行。

## 独立调度进程

SaaS 工作台 API 只接收指令，比较和批测的持久队列由独立的 `apps/control-plane/main-dispatch.ts` 进程消费。每个 Worker 使用本站的 `HARNIQO_DISCOVERY_FILE`、`HARNIQO_WORKBENCH_FILE`、`HARNIQO_WORKBENCH_DATABASE_URL_FILE`、`HARNIQO_ASSETS_FILE` 和独立的 `HARNIQO_HARBOR_PYTHON`、`HARNIQO_HARBOR_SCRATCH`。数据库账号沿用现有的 harniqo_control 执行权限。不给调度进程发放 API TLS 私钥、Runner 签发密钥、Broker 密钥和管理员凭据。API 不设置 Harbor 变量。私有站点保持原有内嵌调度模式。旧连接器的 main-worker.ts 不承担此调度职责。

每个 Worker 完成数据库、队列及 Harbor 启动检查后每 4 秒刷新一次进程记录，15 秒过期。没有有效记录时 API 拒绝新比较、启动或恢复实验。查询、暂停和停止仍使用原有权限。进程在线不代表每个任务可执行，模型、预算、容量和具体绑定继续单独检查。缩容先确认替代进程上线，再向待排空的 Worker 发送 SIGTERM。已下发的 Run 和确认记录仍由原 Runner 与数据库核对，禁止手工清空任务或重放原生指令。

## 回归

使用一次性 PostgreSQL 17 数据库，按[身份测试说明](../../apps/control-plane/workbench-access/README.md)配置 HARNIQO_ACCESS_POSTGRES_URL 后运行认证集成用例。覆盖组织绑定、跨连接竞争、补充、停用、恢复和不可逆退役。该用例不覆盖真实多机容灾、持续负载或在途任务处置。

## 多组织入口

为每个组织分配一个独立域名、一个内部 TLS 服务名和至少两个分属不同故障域的 API 后端。各 API 的 workbench.json 只绑定相应组织。由运营方核实主机与故障域、TLS 证书和数据库身份，禁止公网绕过入口直接访问 API。将同一配置部署到至少两台分属不同故障域的入口，前端使用保留来源地址和 SNI 的四层分流。入口只接收桌面流量，Runner mTLS、Worker、数据库和执行机均不在该转发范围内。

从[样例](edge.example.json)准备 edge.json。address 使用 API 私有 IPv4，port 为各自 TLS 监听端口。故障域按真实基础设施填写。按组织 UUID 在每台入口的 /etc/harniqo-edge 下建立独立子目录。放入该域名的 edge.pem 完整链、edge.key 私钥和仅信任该组织内部 API 的 api-ca.pem。目录与私钥分别由管理员设为 0700、0600。禁止共享跨组织通配私钥。Nginx 主进程按需读取文件，工作进程以 nginx 用户运行。

生成独立 nginx.conf。在每个入口复用[安装包](../private/bundle.py)锁定的 nginx 镜像，证书和配置目录只读挂载到 /etc/harniqo-edge。例中命令使用准备好的只读镜像，不拉取外网资源。

```sh
set -eu
umask 077
edge=/etc/harniqo-edge
image=nginx@sha256:dc5069ad14f19660b141b21236140b91656bf89bbc3e2417c70ae650cd66104c
python3 -I -B deploy/saas/edge.py "$edge/edge.json" > "$edge/candidate.conf"
docker run --rm --pull=never --network none --entrypoint nginx \
  --mount "type=bind,src=$edge,dst=$edge,readonly" "$image" -t -c "$edge/candidate.conf"
mv "$edge/candidate.conf" "$edge/nginx.conf"
```

初次启动将已核准的入口地址和两个端口分别发布到同号容器端口，使用 `nginx -c /etc/harniqo-edge/nginx.conf -g 'daemon off;'`。更新先保留上一份已验证配置，每次只处理一个入口。对正在运行的主进程发送 HUP 后核对证书、组织路由和事件订阅，异常时恢复原文件并重新加载。扩容先配置同一组织、平台和 epoch 的后端，通过后加入 replicas。缩容先从各入口移除该副本并排空旧连接。

- HTTP 只开放 GET /v1/auth/discovery。入口丢弃请求头和正文后，通过验证证书的 HTTPS 请求上游。工作台通过 HTTPS 访问，关闭文件和事件流代理缓冲。未登记 SNI、域名错配和不受信的上游证书均不提供工作台内容。
- 每个入口按组织和真实源 IP 各设一层每秒速率与并发连接限制，HTTP 与 HTTPS 共享计数。瞬时额外突发量为对应的一秒速率。运营时结合 NAT、SSE 长连、入口数量与故障余量调参。入口超限在认证前直接返回 429，应用层额度由所有副本共用 PostgreSQL 记录。两层独立计量。
- 入口不接收客户端声称的转发来源作为限流依据。网络层另行限制未完成握手和报文洪泛。请求体上限 64 MiB，应用按路由施加更小的限制。保留足够的文件描述符、连接和内存余量，按[容量基线](../../docs/operations/ACCEPTANCE-BASELINE.md)进行实际负载和单故障域失效验收。

使用已安装的 Harbor 解释器和本机已有的 PostgreSQL 17 镜像摘要，运行独立 Worker 检查。脚本使用一次性内存数据库和临时凭据，默认仅绑定 127.0.0.1:10096。它应用完整迁移集，核对站点与身份边界，启动两个独立 Worker 后依次停掉，检查 API 能否识别过期或仍在线的 Worker。测试不调用外部模型或实际评分任务。

```sh
python3 -I -B deploy/saas/test_dispatch.py --python "$HARBOR_PYTHON" --image "$PG_IMAGE"
```
