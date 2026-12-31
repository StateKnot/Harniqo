# 小型私有部署

[备份与离线恢复](recovery.md)覆盖维护窗口采集、[在线定时快照](recovery.md#在线定时快照)、加密异地发布和隔离还原。事先[独立保存清理清单](recovery.md#恢复前核对已清理数据)，恢复时先预演并核对清理覆盖证明。

M7-01 开发中的安装入口。适用于客户边界内的单控制节点、独立受控 Linux 执行节点和独立评分身份。各节点使用 Ubuntu 24.04 x86_64。控制节点提供 PostgreSQL 17、数据库队列、API、Harbor 批测调度、Runner mTLS API、可选 HTTP 发现和可选独立 Keycloak。数据保留在客户环境。此拓扑存在单节点故障窗口。

默认在控制节点部署 SeaweedFS 和 OpenBao，两项都可独立关闭。客户仍需准备批准的执行环境。OpenBao 覆盖本机 MCP 成员授权、服务型 MCP 凭据和宿主模型网关的按需授权。独立网关可经受限 SSH 转发访问控制节点。基础镜像可单独离线传递，执行槽位按[宿主配置](execution.md)生成。准备资源时保留运行时、VM、评分镜像及其相应许可和来源。管理端按[工作台说明](../workbench/README.md)审批部署配置，服务凭据交由对应账号保管。禁止将生产凭据写入源码、发行包或排障日志。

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

[执行运维与文件巡检](../operations/README.md)使用独立的系统身份，面板只展示汇总数据。

### 断网组装前准备控制节点镜像

在联网准备机上按当前提交拉取 Linux amd64 清单。以下命令准备自有身份所需的五个镜像。外部 OIDC 只需 `postgres`、`seaweed`、`bao`。

```sh
python3 -B - <<'PY'
import subprocess
from deploy.private.bundle import IMAGES, platform_ref
for name in IMAGES:
    subprocess.run(["docker", "image", "pull", "--platform=linux/amd64", platform_ref(name)], check=True)
PY
```

断网组装须使用已预热的镜像库。构建器核对仓库来源以及导出包内唯一的 amd64 配置摘要。导入后 Docker 可能只保留单平台清单或配置 ID。安装、启动和恢复共用同一组固定摘要，旧版按上游索引拉取的 Linux amd64 镜像仍可核对。

### 断网组装前准备 pnpm 缓存

目标节点只需要已核验的发布包。以下步骤仅供需要在断网环境**组装**发布包的维护者使用。

pnpm 11.5.2 将依赖内容和锁文件策略核验结果分开保存。只复制 store 时，即使带 `--offline`，缺少核验记录也可能触发对 npm 仓库的元数据请求。在可信的联网准备机上，用相同的 Linux 架构、Node 24.22.1、pnpm 版本、提交和策略执行以下命令。`PNPM` 为绝对路径。临时目录仅展开部署源码，不会改动现有工作区的依赖。

```sh
set -eu
umask 077
df -h .
test "$(node --version)" = v24.22.1
test "$(node "$PNPM" --version)" = 11.5.2
python3 -B - "$PNPM" <<'PY'
import os, pathlib, subprocess, sys, tarfile, tempfile
from deploy.private.bundle import SOURCES
pnpm = pathlib.Path(sys.argv[1]).resolve(strict=True)
with tempfile.TemporaryDirectory() as temp:
    archive = pathlib.Path(temp) / "source.tar"
    subprocess.run(["git", "archive", "--output", archive, "HEAD", "--", *SOURCES], check=True)
    with tarfile.open(archive) as source:
        source.extractall(temp, filter="data")
    subprocess.run(["node", pnpm, "install", "--frozen-lockfile", "--prod", "--ignore-scripts",
                    "--config.prefer-symlinked-executables=true", "--package-import-method=copy"], cwd=temp, check=True,
                   env=dict(os.environ, CI="true", npm_config_manage_package_manager_versions="false"))
PY
```

使用相同账号和缓存目录切换到断网环境。默认 Linux 路径为 `~/.local/share/pnpm/store` 及 `~/.cache/pnpm/lockfile-verified.jsonl`。如需跨机传递，使用专用准备账号的缓存，校验来源和传输摘要，勿混入其他项目或凭据。断网由构建环境保证。按上文追加离线参数，缺少依赖或策略核验失败时，构建会停止并给出 pnpm 错误码或退出码。检查提交、策略及两处缓存后重新准备，保留完整的依赖校验。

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
| `assets.json` | 仅在移除 site.json 的 objects 时提供。客户私有 S3 的 endpoint、region、bucket、accessKeyId、secretAccessKey 及可选 sessionToken。只允许 HTTPS 或本机回环 HTTP。预建私有桶并为站点专用身份授权 Harniqo 对象前缀。 |

仅将必要端口开放给许可来源。示例的 10050 只提供无凭据 HTTP 发现，10051 为 HTTPS 工作台，10055 为独立身份入口，10068 只面向执行节点。数据库 10052 仅绑定回环。Docker 发布端口还需宿主转发规则约束来源。命令不会修改防火墙。

```sh
cd /opt/harniqo
python3 -B deploy/private/control.py init --input /root/harniqo-input
python3 -B deploy/private/control.py check
python3 -B deploy/private/control.py services
```

### 首次启用本机数据服务

示例中 `objects` 在 IPv4 回环 10090 提供 S3，`openbao` 在 localhost 的 IPv4 和 IPv6 回环 10091 提供 TLS。仅使用专用、信任本机管理员且禁用交换或加密交换的控制机。要求 Docker 支持双栈回环发布。各容器使用独立网络和命名卷。运维备份覆盖 `harniqo-private-data` 的两个卷、OpenBao 的一致性快照和站点目录，三者必须匹配。不得复制拆散的挂载文件到公共目录。容器仅挂入独立只读文件，宿主依靠上级目录的 0700 限制访问。

- `services` 使用已校验镜像，等待 SeaweedFS 选出主节点，创建专用桶，再用限定桶的应用身份写入、读取和删除随机对象。引导身份只用于建桶。移除 `objects` 可使用客户 [S3 接口](../../apps/control-plane/workbench-assets/object-store.ts)。
- 启用 OpenBao 时，首次运行 `services` 应报告 `initialized=false`、`sealed=true`。下面的 `/mnt/custody` 必须是已挂载的加密离线介质，挂载点归 root 且权限 0700，子目录 `harniqo` 须不存在。初始化一次，分开保管五份密钥和引导令牌。初始操作应由授权保管人共同完成。切勿把凭据值写到命令行或服务环境。初始化中断先保全该介质和卷，检查 `recovery.json` 及服务状态。已初始化的库禁止重建。
- 不使用本机 OpenBao 时移除 `openbao` 并跳过全部 `bao-` 操作。该模式未启用本机 MCP 成员授权和服务型 MCP 凭据绑定。

```sh
python3 -B deploy/private/control.py bao-init --input /mnt/custody/harniqo
python3 -B deploy/private/control.py bao-unseal --input /mnt/custody/harniqo/share-1
python3 -B deploy/private/control.py bao-unseal --input /mnt/custody/harniqo/share-2
python3 -B deploy/private/control.py bao-unseal --input /mnt/custody/harniqo/share-3
python3 -B deploy/private/control.py bao-provision --input /mnt/custody/harniqo/admin
```

`bao-provision` 初始化专用 KV v2 挂载，启用 CAS 并保留单版本。已有不同配置的挂载会拒绝接管。API 的 `openbao.json` 可在初始组织和项目内创建、读写成员授权。`gateway-openbao.json` 仅允许读和更新，单独交给同控制机的宿主网关作为其私有 `openbao.json`。禁止将回环令牌复制给其他节点。按[授权投影要求](../workbench/README.md)把无令牌的 `<secret_ref>.<version>.json` 放到 `/etc/harniqo-private/mcp/`，仅 root 可读写。更新投影后执行 `up` 并重启 `harniqo-private-api.service`，保留仍有待清理记录的旧版本。

服务令牌不可续期。按命令输出的实际 TTL 提前使用获批管理凭据再次执行 `bao-provision`，安全替换网关副本并重启 API 和网关，确认新凭据生效后撤销旧令牌。换发不自动注销旧令牌。引导完成后按客户密钥治理流程撤销初始 root 令牌并移除离线介质。应提前建立管理员恢复流程。自动生成的本机 TLS 证书有效期 365 天，须在到期前停机更换 `bao.pem` 和 `bao.key`（DNS SAN 为 localhost），保留权限，重启数据服务、解封、重新投放两份信任配置。每次 OpenBao 容器重建或主机重启后执行 `services`，按 `sealed` 状态由三名保管人分别解封，已初始化的站点跳过 `bao-init`。

### 启动控制面

```sh
python3 -B deploy/private/control.py up
python3 -B deploy/private/control.py diagnose
```

- `init` 校验站点参数、证书和凭据，生成独立平台、组织、项目和数据库角色。独立模式首次导入初始维护者，临时密码写入 `/etc/harniqo-private/first-login.password`。单独安全交付给维护者，首次登录修改。Keycloak 首次导入后以数据库为准，重启不重置密码。管理员恢复见[独立身份服务](../identity/standalone/README.md)，这里的 Compose 项目名为 `harniqo-private-identity`。
- `check` 检查本地文件、镜像身份及 Compose 配置。`up` 禁止镜像拉取和构建，检查身份提供方元数据和公钥，向 S3 创建、读取并删除随机的 32 字节探针，应用同版本迁移及空项目授权。首次赋予初始维护者部署管理权限。API、Runner API、HTTP 发现用不同动态账号和 systemd 凭据运行。安装期不会创建可接单的虚假 Harness。
- 外部 OIDC 需支持系统浏览器 PKCE S256 和桌面回环重定向。按[身份接口](../../docs/operations/IDENTITY.md)配置公开客户端、业务 audience、令牌类型与用户映射。
- `diagnose` 显示 Compose 和服务状态，核验发现接口与 OIDC。不会发送对话或读取客户对象。配置错误按阶段排查。`runner_tls` 同时检查签发 CA 和 Broker 密钥。`s3_round_trip` 需核对权限、证书、校验和与条件写。进一步排查可在本机用 `journalctl -u harniqo-private-api -u harniqo-private-runner` 查看，日志留在受控环境。服务状态不证明执行和评分链路已就绪。

### 独立站点首次登录

用客户端连接本站控制面，按提示在浏览器登录。账号为 `site.json` 的 `identity.username`，使用单独交付的初始密码。新站点会要求设置个人密码，也可能要求补全姓名和邮箱。完成这些步骤才会返回客户端。首次进入的项目尚未配置 Harness，可先在评测页预览并发布示例任务集，再按[工作台说明](../workbench/README.md)配置部署。外部 OIDC 由接入方管理账号。

**升级已有独立站点时请核对初始维护者。** 旧版生成的 `realm.json` 可能只有 `temporary: true`，缺少 `requiredActions` 中的 `UPDATE_PASSWORD`。在本项目固定的身份镜像中，单靠前者不能保证首登改密。首次导入前，应核对导入文件中初始维护者的必需操作。若站点已导入，重新启动或替换导入文件不会更新数据库内的账号。由站点身份管理员核实改密记录，无法确认时为该账号安排密码重置并结束旧会话。保留现有用户 ID、其他必需操作和数据库卷，不要重新初始化站点。

### 授权模型网关

宿主网关可直接使用控制机回环地址，也可以使用下文的跨机链路。先完成 `bao-provision` 和项目模型配置审批。以下操作只在站点控制机执行。使用获批的操作员令牌文件。导入需要读取专用 KV 配置及创建目标密钥的权限，签发另需读取该密钥的元数据、配置对应 ACL 和创建受限孤立令牌的权限。分开保管这些权限和网关授权。禁止把操作员令牌交给网关。

1. 在受保护介质上准备 `route.json`，只含三个字符串字段。`endpointRef`、`secretRef` 分别为已批准的 endpoint_ref 和新 secret_ref 的小写 UUID，`providerBase` 为对应的 HTTPS 模型地址，以 `/v1` 结尾。`import.json` 复制这三个字段并增加 `key`，值为模型 API Key。两份文件和操作员令牌文件均为 root 所有的 0600 普通文件，放在站点目录之外。
2. 在 `/opt/harniqo` 执行 `model-import`。长期运行的网关随后使用下节的证书绑定，临时网关才需要下面的 `model-grant`。导入以 CAS 0 写入本站组织和项目下的新引用，同一引用不允许覆盖。确认写入后按客户流程移除明文导入文件。换模型密钥需重新审批新引用。

```sh
python3 -B deploy/private/control.py model-import --input /mnt/custody/import.json --admin-file /mnt/custody/import-operator
python3 -B deploy/private/control.py model-grant --input /mnt/custody/route.json --admin-file /mnt/custody/grant-operator
```

3. `model-grant` 在 `/etc/harniqo-private` 生成 `<endpointRef>.<secretRef>.grant.json`。它包含单条 KV 路径的只读令牌和信任证书，须当作敏感凭据保管。将其安全投放到对应网关账号独占的目录，以 0600 保存。该网关路由用 `providerGrantFile` 指向其绝对路径，与原 `providerTokenFile` 二选一。连接检查和实际转发都会核对端点、引用、地址和 KV 第一版，访问被拒时停止调用。只向模型供应商发送模型凭据，禁止将上述文件交给客户桌面端、Runner 进程或虚机。
4. 授权有效期至多一小时，以命令输出为准。提前使用 `model-grant` 换发，原子替换网关读取的文件，按站点流程撤销旧授权。此手动模式无自动续期。一个授权文件不适用于其他服务或其他项目。执行机没有同一受信回环路径时，不要复制该文件或对外发布密钥端口。

### 跨机连接和按需签发

受信任的宿主模型网关与 Runner Supervisor 使用不同的账号。下列命令均在 `/opt/harniqo` 执行，路径按实际站点替换。仅将模型网关的数据库角色文件 `model_gateway.database-url` 交给宿主网关账号。不能把该文件或证书私钥给 Runner、虚机、客户端或转发账号。

**建立受限连接**。同机网关跳过本步骤。异机时，控制机为 SSH 专用非特权账号启用公钥认证，限制来源、禁止登录会话、隧道设备、远程转发、Unix socket 转发和代理转发。可在 SSH 服务端定向使用以下限制，先由管理员检查有效配置。示例内两个目标端口来自本站 site.json。若网关已有合规的数据库链路，移除 10052 转发。

```text
Match User harniqo_link
    AuthenticationMethods publickey
    AllowTcpForwarding local
    PermitOpen 127.0.0.1:10091 127.0.0.1:10052
    AllowStreamLocalForwarding no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTunnel no
    PermitTTY no
    MaxSessions 0
Match all
```

在独立执行机上，将专用 SSH 私钥和通过独立渠道核验的控制机 SSH 主机密钥记录放到 `/etc/harniqo-link/link.key` 和 `/etc/harniqo-link/known_hosts`，分别以 root 0600 保存，父目录 0700。用实际 IP 与 SSH 端口替换示例。非默认 SSH 端口在 known_hosts 中用 `[IP]:端口`。SSH 服务使用已有管理入口。只在专用执行机上使用该链路，保证转发端口没有其他监听者。

```sh
python3 -B deploy/private/gateway.py link --host 192.0.2.10 --ssh-port 22 \
  --account harniqo_link --bao-port 10091 --database-port 10052 \
  > /etc/systemd/system/harniqo-private-link.service
systemd-analyze verify /etc/systemd/system/harniqo-private-link.service
systemctl daemon-reload
systemctl enable --now harniqo-private-link.service
```

该单元只在独立机 IPv4 回环转发所选端口，校验 SSH 主机密钥并在连接中断后重连。控制机不公开数据库或 OpenBao 端口。网关启动应排在该单元之后。退役先排空并停止网关，再停用转发单元和撤销专用公钥。

**绑定证书**。网关账号在自己独占的 0700 目录下执行以下命令，新目录必须不存在。将 `gateway.pem` 公钥证书安全送到控制机，独立核对命令输出的 SHA-256 指纹。私钥 `gateway.key` 保留在生成它的账号和节点上。

```sh
python3 -B deploy/private/gateway.py identity /var/lib/harniqo-model/client-a
```

控制机以 root 0600 保存收到的公钥证书。导入模型后按项目、端点、密钥引用和证书登记绑定。操作员需有查询和初始化本站专用 `harniqo-gateway` 证书认证挂载、管理角色和模型读取策略、检查 KV 元数据及配置的权限。用已建立的认证挂载时无需初始化权限。

```sh
python3 -B deploy/private/control.py model-bind --input /mnt/custody/route.json \
  --certificate /mnt/custody/gateway.pem --admin-file /mnt/custody/bind-operator
```

将 `/etc/harniqo-private/` 下命令输出的 `*.binding.json` 经认证通道投放到网关的 `client-a` 目录，文件和同目录下的密钥对均归网关账号所有，权限 0600。只指定路由的 `providerGrantFile` 为这个绑定的绝对路径，并使用与导入时完全一致的 `endpointRef`、`secretRef` 和 `providerBase`。绑定仅含公开信息，不含密钥或授权令牌。首次接入和更新后检查客户端的模型连通性。

网关在每次读取前使用 [OpenBao 客户端证书认证](https://openbao.org/docs/auth/cert/)，新授权只能读取一次指定 KV 路径，最长 60 秒。过期或拒绝时停止本次调用。证书有效期 90 天，轮换时用新目录生成新证书，完成绑定和路由切换后用原命令参数执行 `model-unbind` 撤销旧绑定。撤销后旧证书不能换取新授权，已签发的未消费授权最晚 60 秒失效。服务器 TLS 证书变更后须重新投放带新信任证书的绑定。每次轮换还要独立管理 SSH 身份、数据库凭据和模型供应商密钥。

## 离线传递执行和评分基础镜像

执行包中的脚本和 Node 运行时与大型镜像分开交付，便于按站点审批镜像和目标角色。两端使用同一源码版本，镜像命令由各自专用的 Linux 非 root 账号运行。预装 Python 3.12、qemu-img、gpgv 和 Ubuntu cloud image keyring，确认复制后仍有 50 GiB 可用空间。只在受保护的绝对物理目录中操作，传递时保留文件权限。

在构建机按[工作区构建](../runner/workspace-vm.md)准备独立工作区基础镜像，使用其磁盘和来源清单的两个审批摘要。普通评分需要签名的 Noble 镜像和同目录对应的 SHA256SUMS、SHA256SUMS.gpg。浏览器评分另需[浏览器基础镜像及 sources](../runner/grading.md)。按实际部署角色分包，以下分别展示工作区与普通评分。有浏览器评分时在评分命令后追加 `--browser "$BROWSER_SHA"`。目录 `$IMAGES/private` 需由当前镜像管理员持有。

```sh
umask 077
df -k "$IMAGES"
mkdir -p "$IMAGES/private"
python3 -I -B deploy/private/resources.py export --images-root "$IMAGES" \
  --workspace "$BASE_SHA" --manifest "$MANIFEST_SHA" --folder "$IMAGES/private/workspace-v1"
python3 -I -B deploy/private/resources.py export --images-root "$IMAGES" \
  --grading --folder "$IMAGES/private/grading-v1"
```

将输出目录传到指定节点，将该目录下 `resources.json` 的 SHA-256 通过独立可信渠道发给安装方。禁止传输整个 `images` 目录。目标机先安装并核验 Runner 包，再由工作区或评分镜像账号在 `/opt/harniqo` 运行安装命令。`NEW_IMAGES` 必须是以 `images` 结尾的全新目录，父目录预先创建并限制为镜像账号独占。`MEDIA` 为本次单独传递的资源包目录。每个镜像账号使用独立根目录，同一账号需要多种基础镜像时在导出阶段合并所需选项。

```sh
df -k "$(dirname "$NEW_IMAGES")"
python3 -I -B deploy/private/resources.py install --folder "$MEDIA" \
  --sha256 "$RESOURCES_SHA" --images-root "$NEW_IMAGES"
```

安装器限定文件集合，校验每个文件和已批准的来源。普通评分验证 Canonical 签名。工作区检查封存回执、实际磁盘摘要及安装版 Guest 源码。浏览器检查来源记录和独立 qcow2 格式，仍需独立审核派生镜像。检查通过后在新目录落地只读基础镜像和 `manifest.local.json`，不合并已有目录或活动写入层。清单的 `qualification_passed` 保持 false。启动前仍需按相应部署说明准备宿主目录遍历权限、运行身份、限制策略及资源授权。

## 接入独立执行节点

托管 VM 使用[私有执行节点首次配置](execution.md)，从同一份配置生成预备服务、Runner、模型网关、网络定义和控制机登记文件。以下为其他部署形态和评分的入口。

在控制节点用 `/opt/harniqo/node/bin/node deploy/workbench/bootstrap.mjs /etc/harniqo-private` 作为管理命令前缀。按[运行目录](../workbench/runtime-catalog.md)、[托管宿主](../workbench/managed-host.md)和[Runner 注册](../workbench/runner-api.md)办理版本登记、项目配置审批、宿主登记、票据与路由。平台 ID 与 epoch 从 `workbench.json` 读取，组织与项目从 `profile.json` 读取。安全发送单次票据和必要信任链。禁止传输数据库管理员凭据、签发密钥或整个站点目录。

在受信任构建机用与发布包相同的 Git 提交生成[VM 基础镜像](../runner/workspace-vm.md)，目标机使用已验证的离线基础镜像、配置摘要及独立写入层。以规定身份安装资源 Broker。按[执行监督进程](../runner/supervisor.md)提供配置和业务连接器。按[评分部署](../runner/grading.md)生成评分专用 socket 单元与配置，评分进程和执行进程分别注册。首次注册前分别在对应账号下执行预检。

```sh
cd /opt/harniqo
node/bin/node apps/runner/supervisor/service.mjs /etc/harniqo-runner/config.json --check-install execution
node/bin/node apps/runner/supervisor/service.mjs /etc/harniqo-grading/config.json --check-install grading
```

预检读取配置和单次票据格式，不使用票据联网注册，也不创建身份库。执行服务使用[现有单元](../runner/supervisor.service)，评分服务使用与实际槽位配对的生成单元。仅对客户已批准的模型、工具、私有对象及身份服务配置必要访问。审批、部署发布、实际对话、任务集导入与实验仍须在真实安装版集中验收。

## 停用和卸载

先停止新任务，确认运行、评分、写入和用量完成核对。按注册说明撤销待退役 Runner，停止相应监督进程及其专属 socket，保留恢复所需的本地状态和资源台账。完成备份后在控制节点执行 `python3 -B /opt/harniqo/deploy/private/control.py down`。它停用本站点的 systemd 单元并执行 Compose down，不删除数据库卷、对象、镜像、站点凭据或客户依赖。恢复使用原包和原站点执行 `services`，完成所需解封后执行 `up`。彻底退役时独立完成密钥撤销、备份留存与数据销毁审批，核对无其他服务引用后再移走安装目录。

## 离线交付材料

在受控 Linux 构建机使用已核准源码中的脚本。对每个 standalone、external 或 runner 版本分别执行。用发布记录中独立留存的 release.json 摘要，报告写到发行目录之外的全新私有目录。

```sh
umask 077
python3 -I -B deploy/private/materials.py "$BUNDLE_DIR" "$MANIFEST_SHA256" "$NEW_REPORT_DIR"
```

程序先按构建器的固定来源和文件清单验证整个离线包，随后只读归档，不导入包内程序。它核对 runtime.tar.gz 中的锁文件，提取生产 npm 包、Node 与 wheel 材料，按镜像归档列出注册表摘要、平台配置摘要和归档 SHA-256。对照 [M8-04 分发清点](../../docs/compliance/DEPENDENCIES.md#m8-04-离线交付材料)处理未决项。

- `sbom.cdx.json` 使用 CycloneDX 1.6，记录发行清单摘要和构建提交。npm 关联锁中的上游归档完整性值，wheel 核对名称、版本和实际文件摘要。
- `NOTICE.txt` 汇集实际找到的项目许可、第三方正文和声明。缺失材料需要从相同版本的上游来源独立补证。
- `review.json` 记录未识别许可、缺正文和待检查的镜像。脚本成功只表示文件已生成。`approved_for_distribution` 固定为 false，发行审批独立核对镜像层、随附原生库、修改记录、源码与适用通知、实际归档和签名。未经复核的原始材料保留在私有目录。

离线运行包的 Node、npm 和 wheel 组件下还列出常规文件中识别到的 ELF 程序及常见原生库。按组件内相对路径和 SHA-256 核对，内容相同且路径相同的同版依赖副本合并。工具按流读取，不运行包内代码。未能归属的原生文件会中止生成。核对 `review.json` 中的 `native_files` 与 `inspect-native-dependencies`，逐个复核静态链接内容、上游声明和源码提供义务。该计数不包含符号链接、硬链接别名和容器镜像内的文件。

控制包分发复核还应在 Linux amd64 将 `--syft /absolute/path/to/syft` 追加到上面的命令。先按[工具摘要](../../images/README.md#m8-04-离线镜像清点)核对归档和程序。在禁外网的独立目录运行。只读本地 Docker 归档，关闭更新与远端补录，原始报告仅在临时目录处理。检查镜像配置 SHA-256 和有序层标识，组件必须落到声明的层内。任一镜像失败则本次无完整报告。未提供工具时仅列归档，保留层检查待办。

`review.json` 按镜像列出层、类别计数、缺少可直接收录的许可元数据数量及工具摘要。SBOM 通过依赖关系将各组件关联到镜像，层按配置内的 diff ID 记录，包含历史层。相同包跨镜像可重复，不能据此推断运行时可见性。工具未检出的静态库、内嵌组件和手工复制的文件仍需按对应构建材料复核。

## 轮换和撤销项目模型凭据

1. 为新密钥分配新的 `secretRef`，按本文的 `model-import`、`model-bind` 流程导入并绑定，保留旧路由直到完成切换。给目标部署批准包含新引用的新配置组合。桌面端只管理引用，不接收供应商密钥。
2. 项目管理员打开「部署运行配置」，在「已批准的配置组合」选择新引用，核对端点、工具权限和预算，保存草稿并测试连接。发布、完成版本切换并确认执行绑定。对需要保留的其他部署重复此步骤。
3. 在「查看发布历史」中选择「查看历史凭据」。也可从当前发布、草稿或所选组合查看。检查整个项目受影响的部署、可用组合和模板数量。确认永久撤销后，引用它的配置和模板一并停用。此操作可能中断活动任务，已发给供应商的请求无法收回。
4. 按原绑定参数执行 `model-unbind`，清理旧路由并在供应商侧作废旧密钥。其他项目使用相同供应商密钥时，先协调它们的轮换。项目撤销不会删除 OpenBao 记录或替其他项目作废授权。

旧配置快照仍可查阅。重新同步模板、恢复旧草稿或重试操作不能恢复已撤销的项目引用。绑定变动导致确认失效时，刷新后重新核对影响范围。

## 服务型 MCP 凭据

先升级到迁移 123 和配套的安装工具与网关。服务型 MCP 的旧明文文件需要先迁移。安装工具和每台网关分别持有自己的证书，成员 OAuth 仍使用独立的授权流程。

1. 在站点目录之外的受保护介质上准备 [MCP 路由文件](../workbench/README.md#register-a-remote-mcp-service-for-one-project) `mcp-route.json`。复制一份并仅在副本中增加 `token` 字段，命名为 `mcp-import.json`。导入材料和操作员凭据均使用 0600，归控制机 root 所有。迁移现有安装时保留路由字段、地址顺序和证书换行，确保清单中的路由摘要不变。
2. 初始化专用 KV 后导入。导入账号需要检查挂载配置并在对应路径创建记录。每个组织、项目、端点、凭据引用、版本对应一条独立的 `secret/data/harniqo/mcp-services/` 记录。只接受首次写入，轮换用新版本。导入成功后按保管流程处理原始材料。

```sh
python3 -B deploy/private/control.py mcp-import --input /mnt/custody/mcp-import.json --admin-file /mnt/custody/import-operator
```

3. 在安装账号和各网关账号自己的受保护目录下分别运行 `python3 -B deploy/private/gateway.py identity /absolute/path/to/mcp` 生成身份。目标目录必须尚未创建。向控制机交付各自的公开证书并核对指纹，私钥留在原节点。为每个证书分别在控制机执行绑定命令，绑定账号权限与模型证书绑定流程一致，策略仅覆盖这个 MCP 版本的单条 KV 路径。

```sh
python3 -B deploy/private/control.py mcp-bind --input /mnt/custody/mcp-route.json --certificate /mnt/custody/gateway.pem --admin-file /mnt/custody/bind-operator
```

4. 从 `/etc/harniqo-private/` 取命令输出的 `*.binding.json`，分别投放给匹配证书的持有者。保存成 `<secret_ref>.<secret_version>.json`，与 `gateway.pem` 和 `gateway.key` 同目录。目录权限 0700，文件权限 0600。独立节点使用上文的回环转发访问同一个 OpenBao。不得把这些文件交给客户端、虚机或 Runner。将安装工具的文件路径填入 `credential_file`，执行工具检查、安装和配置发布。每次操作按授权取用，绑定缺失、证书不符、路由变化、KV 不可用时停止调用。
5. 更换凭据时先完成[新安装切换和旧版本撤销](../workbench/README.md#rotate-one-project-mcp-credential-version)。对旧版本的每个证书用原路由、原证书执行下列命令，阻止签发新授权。已签发的单次授权最长 60 秒。最后在供应商侧作废旧凭据。仅轮换证书时沿用原路由和版本，先更新绑定文件再解绑旧证书。

```sh
python3 -B deploy/private/control.py mcp-unbind --input /mnt/custody/mcp-route.json --certificate /mnt/custody/gateway.pem --admin-file /mnt/custody/bind-operator
```

### 监控与运维日志

API 的 [存活与就绪检查](../../apps/control-plane/README.md#api-存活就绪和基础指标)通过本机私有套接字提供。配置负载均衡时，使用就绪检查判断是否接收新流量。存活检查只用于判断进程能否响应。升级预览期间仍按原流程执行指定成员的只读探测。

在使用 systemd 255 的 Linux 节点，可将 Harniqo 的 API 和后台执行服务放入独立日志命名空间。模板按天或文件大小轮转，持久化日志预算 512 MiB，易失日志预算 64 MiB，最长保留目标 30 天。空间压力可以使归档日志提前淘汰。轮转及清理按文件进行，不能保证逐条到期删除。业务审计记录、备份和远端采集副本各自执行保留策略。

在首次启动前或已排空的维护窗口，由管理员在发行目录下执行。以下命令只为本机私有 API 装配模板。若目标文件已存在，先核对站点策略，不覆盖已有配置。

```sh
set -eu
unit=harniqo-private-api.service
policy=/etc/systemd/journald@harniqo.conf.d/60-retention.conf
binding=/etc/systemd/system/$unit.d/60-harniqo-journal.conf
test ! -e "$policy" && test ! -L "$policy" || exit 1
test ! -e "$binding" && test ! -L "$binding" || exit 1
install -D -m 0644 deploy/private/systemd/journald@harniqo.conf "$policy"
install -D -m 0644 deploy/private/systemd/harniqo-journal.conf "$binding"
systemctl daemon-reload
```

对同机其他 Harniqo 系统服务只装配各自的 `60-harniqo-journal.conf`。独立 Worker 主机还需要该机的命名空间策略。服务下次启动时加载绑定，已有日志仍由原命名空间管理。若命名空间的日志进程已在运行，在计划维护时重新加载对应日志配置并核对结果。不要改动全局 journald 策略。使用以下命令核实归属与用量。

```sh
systemctl show harniqo-private-api.service -p LogNamespace
journalctl --namespace=harniqo --disk-usage
journalctl --namespace=harniqo -u harniqo-private-api.service --since '30 minutes ago' -o cat
```

只授权运维人员读取诊断记录。若接入集中采集，按组织限制查询与导出，并单独设置保存期限。[从请求编号定位后台执行](../../apps/control-plane/README.md#从请求编号定位后台执行)中的查询示例在启用独立命名空间后需要加 `--namespace=harniqo`。
