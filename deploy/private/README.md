# 小型私有部署

M7-01 开发中的安装入口。适用于客户边界内的单控制节点、独立受控 Linux 执行节点和独立评分身份。各节点使用 Ubuntu 24.04 x86_64。控制节点提供 PostgreSQL 17、数据库队列、API、Harbor 批测调度、Runner mTLS API、可选 HTTP 发现和可选独立 Keycloak。数据保留在客户环境。此拓扑存在单节点故障窗口。

当前需要客户部署符合[对象存储接口](../../apps/control-plane/workbench-assets/object-store.ts)的私有 S3 服务、Secret 服务和批准的执行环境。SeaweedFS、OpenBao 的本地初始化和执行槽位自动交付尚未纳入本包。准备资源时保留运行时、VM、评分镜像及其相应许可和来源。管理端按[工作台说明](../workbench/README.md)审批部署配置，服务凭据交由对应账号保管。禁止将生产凭据写入源码、发行包或排障日志。

## 组装和传递

1. 在干净的受信任提交上安装 Git、CPython 3.12、pip 24、Docker Engine、Compose 和 pnpm 11.5.2。按[镜像规范](../../images/README.md)放置已核验的 Linux Node 24.22.1 官方归档。准备机使用固定 npm 仓库、PyPI、Docker Hub 和 quay.io。控制与执行包必须取自同一提交。
2. 在仓库根目录执行以下命令，`PNPM` 指向 pnpm 包的 `bin/pnpm.mjs`。使用企业 OIDC 时把 `standalone` 改成 `external`。已有本地镜像、pnpm 缓存及匹配的 wheel 目录时，控制包可追加 `--offline --wheels /absolute/wheels`，执行包可追加 `--offline`。

```sh
python3 -B deploy/private/bundle.py build --pnpm "$PNPM" --identity standalone
python3 -B deploy/private/bundle.py build-runner --pnpm "$PNPM"
```

3. 两个目录位于 `images/private/<commit>-<mode>`。分别复制到目标节点的管理员专用目录。通过独立可信渠道传递输出的清单和安装器 SHA-256。只接受本组织已审核来源，哈希本身不能证明发布者。镜像与第三方软件只供客户边界内自用，公开再分发前另行核对许可证、NOTICE 和签发要求。
4. 每台目标机预置 CPython 3.12、OpenSSL 3、systemd 及操作系统依赖。控制机另需 Python venv、pip 24、Docker Engine 和系统级 Compose 插件。执行机按[宿主要求](../runner/workspace-vm.md)预装 KVM、libvirt 和配套工具。安装不需要 npm、pip 索引、镜像仓库或官方控制面连通性。建议在断外网的干净节点执行下列步骤。以管理员身份进入各自包目录，使用独立渠道收到的两个摘要。

```sh
printf '%s  bundle.py\n' "$INSTALLER_SHA256" | sha256sum -c - &&
python3 -I -B bundle.py verify "$PWD" "$MANIFEST_SHA256" &&
python3 -I -B bundle.py install "$PWD" "$MANIFEST_SHA256" /opt/harniqo
```

安装目标须不存在。安装器先核对文件集合、来源和逐文件摘要。控制节点从本地 wheel 安装 Harbor，检查锁、依赖和运行时导入，再导入镜像。执行节点仅安装代码和独立 Node 运行时。成功后才会写入 `/opt/harniqo/release.json`。失败时保留输出，将未激活目录隔离后重试，禁止覆盖已有运行实例。

## 初始化控制节点

创建 `0700` 的输入目录，由 root 持有。下列文件均为 root 持有的 `0600` 普通文件，禁止链接。站点首次初始化后请备份整个 `/etc/harniqo-private`、凭据来源、数据库及对象，迁移时沿用原站点身份。

| 文件 | 输入要求 |
| --- | --- |
| `site.json` | 从[示例](site.example.json)复制。将 host 改成证书覆盖且各节点均能解析的主机名，bind 指定获准的 IPv4 接口。httpPort 设为 null 可关闭 HTTP。设置实际预算。外部模式用[企业 OIDC 示例](external.example.json)替换 identity，subject 必须为初始维护者真实 sub。 |
| `api.pem`、`api.key` | 控制面服务端完整 TLS 链和对应未加密私钥 |
| `runner.pem`、`runner.key` | 同一站点域名的独立 Runner API 服务端 TLS 链和私钥 |
| `runner-issuer.pem`、`runner-issuer.key` | 专用于 Runner 客户端签发的 CA 与私钥，按[Runner API](../workbench/runner-api.md)准备 |
| `broker.key` | 与隔离资源 Broker 配对的 32 字节二进制密钥，禁止十六进制字符串或换行 |
| `trust.pem` | 认可的私有 CA 证书束，覆盖身份和 S3 等服务 |
| `identity.pem`、`identity.key` | 仅独立模式，身份服务 TLS 链与私钥 |
| `assets.json` | 私有 S3 的 endpoint、region、bucket、accessKeyId、secretAccessKey 及可选 sessionToken。只允许 HTTPS 或本机回环 HTTP。预建私有桶并为站点专用身份授权 Harniqo 对象前缀。 |

仅将必要端口开放给许可来源。示例的 10050 只提供无凭据 HTTP 发现，10051 为 HTTPS 工作台，10055 为独立身份入口，10068 只面向执行节点。数据库 10052 仅绑定回环。Docker 发布端口还需宿主转发规则约束来源。命令不会修改防火墙。

```sh
cd /opt/harniqo
python3 -B deploy/private/control.py init --input /root/harniqo-input
python3 -B deploy/private/control.py check
python3 -B deploy/private/control.py up
python3 -B deploy/private/control.py diagnose
```

- `init` 校验站点参数、证书和凭据，生成独立平台、组织、项目和数据库角色。独立模式首次导入初始维护者，临时密码写入 `/etc/harniqo-private/first-login.password`。单独安全交付给维护者，首次登录修改。Keycloak 首次导入后以数据库为准，重启不重置密码。管理员恢复见[独立身份服务](../identity/standalone/README.md)，这里的 Compose 项目名为 `harniqo-private-identity`。
- `check` 检查本地文件、镜像身份及 Compose 配置。`up` 禁止镜像拉取和构建，检查身份提供方元数据和公钥，向 S3 创建、读取并删除随机的 32 字节探针，应用同版本迁移及空项目授权。首次赋予初始维护者部署管理权限。API、Runner API、HTTP 发现用不同动态账号和 systemd 凭据运行。安装期不会创建可接单的虚假 Harness。
- 外部 OIDC 需支持系统浏览器 PKCE S256 和桌面回环重定向。按[身份接口](../../docs/operations/IDENTITY.md)配置公开客户端、业务 audience、令牌类型与用户映射。
- `diagnose` 显示 Compose 和服务状态，核验发现接口与 OIDC。不会发送对话或读取客户对象。配置错误按阶段排查。`runner_tls` 同时检查签发 CA 和 Broker 密钥。`s3_round_trip` 需核对权限、证书、校验和与条件写。进一步排查可在本机用 `journalctl -u harniqo-private-api -u harniqo-private-runner` 查看，日志留在受控环境。服务状态不证明执行和评分链路已就绪。

## 接入独立执行节点

在控制节点用 `/opt/harniqo/node/bin/node deploy/workbench/bootstrap.mjs /etc/harniqo-private` 作为管理命令前缀。按[运行目录](../workbench/runtime-catalog.md)、[托管宿主](../workbench/managed-host.md)和[Runner 注册](../workbench/runner-api.md)办理版本登记、项目配置审批、宿主登记、票据与路由。平台 ID 与 epoch 从 `workbench.json` 读取，组织与项目从 `profile.json` 读取。安全发送单次票据和必要信任链。禁止传输数据库管理员凭据、签发密钥或整个站点目录。

在受信任构建机用与发布包相同的 Git 提交生成[VM 基础镜像](../runner/workspace-vm.md)，目标机使用已验证的离线基础镜像、配置摘要及独立写入层。以规定身份安装资源 Broker。按[执行监督进程](../runner/supervisor.md)提供配置和业务连接器。按[评分部署](../runner/grading.md)生成评分专用 socket 单元与配置，评分进程和执行进程分别注册。首次注册前分别在对应账号下执行预检。

```sh
cd /opt/harniqo
node/bin/node apps/runner/supervisor/service.mjs /etc/harniqo-runner/config.json --check-install execution
node/bin/node apps/runner/supervisor/service.mjs /etc/harniqo-grading/config.json --check-install grading
```

预检读取配置和单次票据格式，不使用票据联网注册，也不创建身份库。执行服务使用[现有单元](../runner/supervisor.service)，评分服务使用与实际槽位配对的生成单元。仅对客户已批准的模型、工具、私有对象及身份服务配置必要访问。审批、部署发布、实际对话、任务集导入与实验仍须在真实安装版集中验收。

## 停用和卸载

先停止新任务，确认运行、评分、写入和用量完成核对。按注册说明撤销待退役 Runner，停止相应监督进程及其专属 socket，保留恢复所需的本地状态和资源台账。完成备份后在控制节点执行 `python3 -B /opt/harniqo/deploy/private/control.py down`。它停用本站点的 systemd 单元并执行 Compose down，不删除数据库卷、对象、镜像、站点凭据或客户依赖。恢复使用原包和原站点执行 `up`。彻底退役时独立完成密钥撤销、备份留存与数据销毁审批，核对无其他服务引用后再移走安装目录。
