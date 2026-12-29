# Keycloak 本机联调

`qualify-keycloak.sh` 使用 Docker 启动固定镜像的临时 Keycloak，仅在 `https://127.0.0.1:10055` 提供服务。需要 Docker、OpenSSL、curl 和 jq。第一次运行会从 Quay 拉取镜像。测试 CA、证书和随机密码保存在本机临时目录，子命令退出后清理容器和目录。[Keycloak 容器说明](https://www.keycloak.org/server/containers)

```sh
bash deploy/identity/qualify-keycloak.sh bash -c '
  curl --noproxy "*" --fail --silent --show-error --cacert "$HARNIQO_TEST_CA" \
    "$HARNIQO_TEST_ISSUER/.well-known/openid-configuration" | jq -r .issuer
'
```

子命令可通过 `HARNIQO_TEST_DISCOVERY_FILE` 获取 Harniqo 控制面需要发布的身份元数据，通过 `HARNIQO_TEST_CA` 为该进程建立 TLS 信任。测试账号名为 `HARNIQO_TEST_USERNAME`，密码保存在 `HARNIQO_TEST_PASSWORD_FILE` 指向的文件。回环服务器证书和私钥分别由 `HARNIQO_TEST_CERT` 和 `HARNIQO_TEST_KEY_FILE` 提供。

公开客户端 `harniqo-desktop` 要求 PKCE S256。Keycloak 将带临时端口的本机回调与注册的 `http://127.0.0.1/oauth/callback` 匹配。[Keycloak 回调 URI 说明](https://www.keycloak.org/securing-apps/oidc-layers#_redirect_uris) · [26.8.2 回调校验实现](https://github.com/keycloak/keycloak/blob/26.8.2/services/src/main/java/org/keycloak/protocol/oidc/utils/RedirectUtils.java#L119-L123)

## 桌面续期、退出与工作台撤权

在仓库根目录安装锁定依赖后，使用 Node 24、Docker 和本机 Chrome 或 Chromium 执行 `bash deploy/identity/qualify-session.sh`。可用 `HARNIQO_TEST_CHROME` 指定浏览器路径。回环端口 10055、10058、10083 分别供临时身份服务、桌面回调和空白 PostgreSQL 使用。测试结束后自动回收容器和临时凭据。

测试复用独立部署的 realm 和工作台 audience，在临时实例中注入随机密码和 10 秒访问令牌，启用刷新令牌轮换。首次登录验证续期后仍映射到同一成员，禁用该映射时新准入和权限复查都拒绝访问。退出后再次续期应返回 `invalid_grant`。第二次登录恢复映射，单独从身份服务撤销续期权限，检查桌面在下一次续期时结束会话，后续目录读取不发出网络请求。最后检查旧令牌过期且经过时钟容差后被拒绝。

此用例调用桌面主进程模块和控制面鉴权函数。三端安装版、系统凭据存储、外部身份服务和传输中撤权另行验收。身份服务接受撤销后，已签发的访问令牌可能在过期前继续通过本地验签。立即停止业务访问需[撤销平台授权](../../docs/operations/IDENTITY.md)。

## 外部 OIDC 和控制面撤权

在同一环境下执行 `bash deploy/identity/qualify-session.sh --external`。另需 Python 3、Git 和空闲回环端口 10056、10057。这条命令会启动临时身份服务，在独立的公司身份域注册与默认值不同的公开客户端和 API 受众。私有安装器按 `identity.mode=external` 生成配置并通过正式引导程序创建项目和初始权限。测试全程使用临时目录和空白数据库。

用例核对 HTTP 和 HTTPS 发现信息，身份服务和工作台业务请求使用 HTTPS。桌面主进程登录并轮换凭据后，读取项目、部署目录，提交一条指令，查回执，重复提交并订阅运行事件。`--external` 会在第一条已受理事件送达后主动断流，检查桌面从游标 1 续读，确认没有新事件时也能凭完整心跳恢复在线。随后禁用平台身份映射，检查原访问令牌仍在有效期时，目录、回执、新命令、同键重放和重新订阅均被拒绝，活动流在 5 秒内关闭。再次登录后另验身份服务撤销和令牌自然过期。

身份提供方使用独立启动的 Keycloak。测试目标由临时数据库中的专用配置提供，仅验证指令受理、去重和事件传输。脚本不启动 Worker，不访问模型。目标设备的已安装客户端、实际用户的身份提供方、文件下载与续传、Harness 执行仍按各自用例验收。

### 安装版版本协商（M1-06）

使用当前干净提交构建的内部安装包和一次性外部身份环境。在平台允许当前客户端登录并读取会话后，测试站点将桌面最低版本提高到 `0.1.10`。客户端版本须低于该门槛。实际提交时应重新握手，显示最低版本和重新登录提示，并保留输入框中的草稿。服务端检查版本拒绝、元数据读取和业务表计数，不能产生提交、回执查询、队列作业或预算预留。

```sh
bash deploy/identity/qualify-session.sh --installed-version "/absolute/path/to/Harniqo.app/Contents/MacOS/Harniqo"
```

### 安装版任务集复用与项目切换（M6-01 / M6-07）

使用上面的临时外部身份站点和干净提交的安装包。脚本在空项目中发布项目可见的 v1 和保密的 v2，重新载入原示例后从预览打开 v1。核对界面、读取回执和数据库版本链，要求只有两次发布，实验、运行和预算预留均为零。

打开 v1 后，临时站点在第一次读取实验列表时撤销原项目授权，并在同一事务中给测试账号授予另一空项目的只读权。原请求须返回 403，客户端清除已打开的任务集和实验编辑器。通过「刷新并选择工作台项目」显式选择剩余项目，核对只读标识、无个人部署和空实验列表。服务端须只观察到原项目 403、只读项目 200 两次实验列表读取。这个用例不需要 Worker 或模型。保存面板打开时的撤权仍用独立的 `orders-reassign` 验收。

```sh
bash deploy/identity/qualify-session.sh --installed-dataset "/absolute/path/to/Harniqo.app/Contents/MacOS/Harniqo"
```

### 安装版实验矩阵和固定重跑（M6-02 / AC-18 部分）

使用与当前提交对应的工程安装包，运行独立的临时站点。

```sh
bash deploy/identity/qualify-session.sh --installed-matrix "/absolute/path/to/Harniqo.app/Contents/MacOS/Harniqo"
```

安装版通过外部身份登录，发布 Starter 20 v1，选择 Hermes、OpenClaw 和 OpenCode 三个预览候选，每题重复三次。正式基线应逐项显示发布阶段不匹配并禁用保存。切换到探索实验后，保存清单并从原清单创建固定重跑。三次预检各核对六页。脚本比对预检摘要、界面返回的两个实验 ID 和数据库中的清单，独立计算每份清单的 180 组坐标，并检查没有产生执行命令、队列任务或预算预留。

这里使用预览目录测试数据。OpenClaw 和 OpenCode 的兼容性检查读取 `deploy/workbench/runtime-support.json` 锁定的镜像摘要。测试不启动镜像，不接模型，也不产生评分。正式基线和故障实验须在获准的真实执行环境分别验收。

### 安装版跨重启找回提交（M1-06 / AC-04）

按上面的外部身份环境准备，使用与当前干净提交一致、已核验来源的内部安装包。将参数换成安装版可执行文件的绝对路径。

```sh
bash deploy/identity/qualify-session.sh --installed-receipt "/absolute/path/to/Harniqo.app/Contents/MacOS/Harniqo"
```

脚本用同一临时配置目录启动两次客户端。首次提交后，临时站点在事务提交后断开响应。再次登录时从工作台查询上次提交，核对原键、任务编号、指令原文、受理状态和数据库计数。两行 JSON 给出各阶段累计值。成功时总提交和回执查询各一次，任务和预算预留各一条。

把参数换为 `--installed-lookup` 可单独验证原窗口的“仅查询回执”。这次只启动一次应用，断开提交响应后，临时站点在首次查询鉴权后模拟一次组织限流。窗口必须显示限流原因并锁定原文，第二次点击查询后恢复相同任务并清空草稿。服务器核对两次查询使用同一提交编号，只有一次提交、一个任务和一笔预算预留。两种模式使用各自的临时数据库。

本用例的业务请求由 Node 校验临时 CA，仅允许回环 HTTPS 站点，不写入系统信任。仅核对受理和恢复，未启动执行端。

### 外部身份撤权时保存文件（M2-07 / AC-31）

执行 `bash deploy/identity/qualify-session.sh --external-files`。在外部登录环境上另需 Docker Compose、回环端口 10089、10090 和已缓存的私有部署 SeaweedFS 镜像。若镜像在本机另有仓库名，可用 `HARNIQO_TEST_SEAWEED_REPOSITORY` 指定仓库名，仍按 `deploy/private/bundle.py` 固定摘要启动。仅创建本次临时项目，结束后删除该项目的容器、网络和卷。

主进程选择文件后修改原件，提交指令，按已受理 Run 的输入快照保存并逐字节比对。第二次保存时回环代理暂停真实存储的 GET，在本地暂存文件已有内容后禁用外部账号映射。核对活动流关闭、带版本条件的自动续传与完整重读均被拒绝、原有目标文件保持不变且没有暂存残留。计时从发起数据库撤权开始，收敛前已在途的字节可能继续到达。此项使用临时授权目标和文件选择回调，不启动 Worker 或模型，不覆盖安装版窗口和远端隔离。
