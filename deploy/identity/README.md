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
