# 配置 Harniqo 身份服务

平台管理员在服务器上配置 OIDC 身份提供方。每个 Harniqo 部署发布一个 `issuer` 和一个桌面端 `client_id`。桌面测试连接成功后，可在系统浏览器登录并返回桌面查看账号。[开发清单](../planning/BACKLOG.md)

## 选择身份提供方

- **独立部署。** 通过 HTTPS 部署 Keycloak，在管理控制台创建 realm、管理本地用户，并在该 realm 下为 Harniqo 注册桌面 OIDC 客户端。同一个 Keycloak realm 也可以为其他系统分别注册客户端，各自使用自己的客户端 ID 和回调配置。[Keycloak 生产部署](https://www.keycloak.org/server/configuration-production) · [管理控制台](https://www.keycloak.org/docs/latest/server_admin/)
- **接入现有系统。** 在该系统使用的 OIDC 提供方中为 Harniqo 注册独立的公开桌面客户端，取得 HTTPS `issuer` 和注册返回的 `client_id`。身份提供方继续管理账号和登录策略。[原生应用注册规范](https://datatracker.ietf.org/doc/html/rfc8252#section-8.4)

桌面客户端采用公开客户端的授权码流程和 PKCE。在 Keycloak 中将 `Client authentication` 设为 `Off`，启用 `Standard Flow`，并将 PKCE 方法设为 `S256`。Keycloak 的回调注册值是 `http://127.0.0.1/oauth/callback`，桌面每次登录使用独立的回环端口。其他提供方按其原生应用注册规则配置同一路径的动态回环端口。账号凭据由身份提供方管理。[Keycloak 客户端设置](https://www.keycloak.org/docs/latest/server_admin/#_oidc-clients) · [原生应用回环回调](https://www.rfc-editor.org/rfc/rfc8252.html#section-7.3)

## 在控制面发布发现配置

从用户设备和控制面可访问的网络检查提供方的 HTTPS 发现文档。将示例地址替换为提供方给出的 issuer。返回的 `issuer` 应逐字匹配配置值，`authorization_endpoint`、`token_endpoint` 和 `jwks_uri` 应为可访问的 HTTPS 地址。客户端注册信息在身份提供方的管理端核对。[OIDC Discovery 规范](https://openid.net/specs/openid-connect-discovery-1_0.html#ProviderConfig)

```sh
oidc_issuer='https://identity.example.invalid/realms/harniqo'
curl --fail --silent --show-error "${oidc_issuer%/}/.well-known/openid-configuration"
```

将以下字段写入服务器配置文件，例如 `/etc/harniqo/discovery.json`。文件路径由部署者选择，运行控制面的账号需要能够读取该文件。将示例值换成已核对的 issuer 和桌面客户端 ID。

```json
{
  "issuer": "https://identity.example.invalid/realms/harniqo",
  "client_id": "harniqo-desktop",
  "required_scopes": ["openid", "profile"],
  "authorization_code_pkce_required": true
}
```

在控制面的运行环境设置 `HARNIQO_DISCOVERY_FILE` 为该文件的绝对路径。systemd 部署可通过对应服务的 drop-in 设置环境变量，再重启控制面。

```ini
[Service]
Environment=HARNIQO_DISCOVERY_FILE=/etc/harniqo/discovery.json
```

从客户端访问控制面 `GET /v1/auth/discovery`，核对 HTTP 200 和返回的 `issuer`、`client_id`。这个结果验证控制面已发布配置。[控制面启动说明](../../apps/control-plane/README.md)

在桌面填入 HTTP 或 HTTPS 控制面地址，点击「测试连接」。通过 HTTP 连接时，再填入管理员单独提供的 HTTPS issuer 和公开客户端 ID。桌面核对两项后，用 `openid profile` 发起登录。通过受信 HTTPS 控制面连接时，直接使用发布的配置。点击「在浏览器登录」并核对桌面确认框中的身份服务，在浏览器完成登录后返回桌面查看结果。身份服务返回刷新令牌时，客户端会在到期前自动续期。未提供刷新令牌或续期失败时，需要重新登录。

HTTP 入口只发布发现信息。要进入工作台，请另外填写管理员提供的 HTTPS 业务接口地址。地址留空时只能登录账号。点击「退出并补充业务地址」，核对保留的身份信息并填写地址，重新登录后即可选择部署下发指令。旧环境的空业务地址可以补填，连接成功后请另存为新名称。新旧环境的凭据独立，已绑定的地址不可直接改写。使用 HTTPS 入口时，工作台与控制面同源。

若显示「登录服务待配置」，展开「在哪里配置登录服务？」查看服务端设置。[私有部署](../../deploy/private/README.md)的 `site.json` 使用 `identity.mode` 选择 `standalone` 或 `external`。单独运行控制面时按上文配置发现文件。配置后重新测试连接。

系统凭据库可用时，可在登录确认框选择「在此设备记住登录」。默认不勾选。主进程只将续期所需的信息经系统加密落盘，访问令牌只在内存中使用。Linux 仅支持可用的 libsecret 或 KWallet 后端。再次连接同一控制面和业务地址，核对身份服务、客户端 ID 和权限范围后，可以选择继续原账号或换账号。恢复时先申请新令牌，无法恢复时回到浏览器登录。

「退出此客户端」停止本地订阅并移除该登录的保存记录。客户端会向身份服务声明的 HTTPS 撤销端点提交刷新令牌和访问令牌。未提供端点或提交失败时界面会提示仅本地退出。远端浏览器会话仍由身份服务管理。控制面本地验证签名 JWT，身份服务接受撤销请求后已签发的 JWT 仍可能在有效期内通过验签。需要立即停止访问时，请同时禁用控制面身份映射或撤销成员权限，参见[访问控制](../../apps/control-plane/workbench-access/README.md)。[原生应用浏览器登录规范](https://datatracker.ietf.org/doc/html/rfc8252#section-4.1)

在具备 Docker、Chrome 和已打包桌面的开发机上，可以通过真实 Keycloak 和隔离浏览器运行两条连接路径。

```sh
bash deploy/identity/qualify-keycloak.sh bash deploy/identity/qualify-desktop.sh
```

## 启用组织与项目管理

先按既有部署流程创建组织预算、OIDC 身份映射和首个项目，升级到迁移 117。迁移不会挑选所有者。部署管理员核对首位所有者的内部成员 UUID 和登录身份后，在部署目录执行一次以下命令。使用现有迁移凭据目录，参数中不含密码。

```sh
node deploy/workbench/bootstrap.mjs "$PRIVATE_DIR" initialize-team "$ORGANIZATION_ID" "$OWNER_PRINCIPAL_ID" "$ORGANIZATION_NAME"
```

初始化把已有启用身份登记为组织成员，保留项目的直接授权。指定的所有者取得所有项目的管理权。重复初始化会被拒绝。之后的成员变更通过桌面工作台进行，重放原始部署配置不会恢复已撤销的项目授权。成员邀请使用首次初始化时确定的 OIDC issuer 和对方的精确 subject。

1. 登录后打开「Harness 工作台 → 组织、项目与邀请」。被邀请人可以在这里查看自己的 OIDC 身份标识，把标识告知组织管理员。请勿传递访问令牌。
2. 所有者或组织管理员打开「组织成员」，输入对方的身份标识，选择组织角色并确认。只有所有者能授予管理员，或将所有权转给已有成员。转让后原所有者成为管理员。
3. 对方用指定账号登录，进入「我的邀请」接受。邀请七天有效。普通成员加入组织后仍需要项目授权。
4. 在「我的项目」创建项目，运行和并发上限不得超过组织配额。选择「项目成员」，按对方的成员编号勾选角色并邀请。对方接受后可访问获授的资源。新项目还需要单独准备部署和执行资源。
5. 修改已有成员的项目权限，或移出项目、移出组织。移出组织会撤销项目授权，后续身份复查会拒绝旧身份。已受理的云端运行继续执行。按[产品角色矩阵](../product/PRD.md)分别检查本人、其他项目成员和管理员的权限。

此流程使用已配置的 Harniqo 业务接口。HTTP 控制面发现和 HTTPS 业务接口的配置见上文。

### 查看项目任务与代停

应用迁移 118、119 并启用组织管理后，具有项目读取权限的成员可在「任务中心 → 查看全部会话任务」查看同项目的历史任务、指令、事件、执行结果、用量和产物。启用前请核对已有成员授权与历史数据的共享范围。未初始化组织时保留原有个人视图。

打开标有「项目共享」的任务，可查看提交人编号，选择「查看同一会话」按会话编号精确筛选。选择「重置筛选」返回全部任务。已读标记按成员分别保存。读取权限不允许以提交人的身份发送指令、重跑或清理数据。

项目维护者和继承该权限的组织管理员可以在他人未结束的任务中填写代停原因，选择「代停运行」。请求受理后，等待执行端确认，最终以任务状态为准。成员退出项目后仍保留其已提交的任务。代停记录写入受限表 `harniqo.project_stop_audit`，包括实际操作者、提交人、命令、原因和时间。共享事件只标注管理员请求，不公开原因。

#### 代停候选和批量实验

应用迁移 120 后，项目维护者可以停止其他成员的执行。项目角色变更后，重新读取执行进度会更新可用操作。提交和重放命令时服务端会再次检查当前权限。

- 在「对比记录」打开对比，找到要停止的候选。填写原因后选择「代停此候选」。其他候选继续运行。
- 打开正在运行或已暂停的批量实验，填写原因，选择「代停实验」，核对影响范围后选择「确认代停实验」。尚未派发的试验立即取消，已经开始的试验沿用各自的停止流程。执行端确认前，实验可能持续显示取消中。已产生的费用和评分记录保留。

代停权限只适用于取消。原提交人仍使用自己的控制按钮。代停操作在受限表 `harniqo.project_execution_stops` 记录操作者、提交人、目标和原因。实验调度器在原提交人的命令流读取取消操作，命令键对应代停记录编号。每个新请求停止的运行在 `harniqo.project_stop_audit` 中的请求键由该编号和运行编号组成。共享进度与报告不包含代停原因。

#### 查看任务输入附件

应用迁移 121 并配置对象存储后，在「任务中心 → 查看全部会话任务」选择任务，展开「查看输入附件」。文件清单来自提交时绑定的输入快照。可以核对文件名、大小和 SHA-256，选择「预览」或「保存文件」。预览格式和大小限制沿用运行产物的规则，附件不能作为产物对比基准。

此入口按当前项目读取权限授权。未提交的上传、已清理的输入快照、已清理的任务历史和其他项目的文件不可读取。保密任务集的试验附件另需任务集维护权限。读取文件不授予复用上传或以他人身份创建会话分支的权限。

客户端在预览和保存前重新核对快照、文件和摘要。控制面在传输期间复查身份和授权，分段下载也校验完整对象。撤权后无法继续向服务器请求文件。已保存的本地副本由使用者管理。
