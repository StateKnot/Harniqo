# M2-07 S3 对象存储

`loadS3ObjectStore(absolutePath)` 创建真实 S3 协议后端。API 通过 `ObjectStore` 的 `put/get/remove/close` 使用它，SDK 类型不跨模块边界；不使用本地文件冒充生产对象存储。默认私有部署 SeaweedFS 和客户 S3 均须通过相同协议子集的集中验收。

## 部署配置

传入控制面服务账号拥有的绝对路径 JSON 文件。Unix 文件不得向 group/other 开放任何权限（建议 `0600`）；符号链接、目录、超过 64 KiB 的文件和额外字段均拒绝。Windows 部署还须由部署系统限制配置文件 ACL。

Control API 和 Hermes Worker 均须设置 `HARNIQO_ASSETS_FILE`，分别指向本进程可读的私有配置文件，连接同一 endpoint/region/bucket。由部署管理员先依次应用 [009 文件迁移](../workbench-store/009-files.sql)、[010 对象生命周期迁移](../workbench-store/010-object-lifecycle.sql) 和 [011 产物发布认领迁移](../workbench-store/011-artifact-publication-claims.sql)，服务进程不会自动执行迁移。API 在已配置 HTTPS Workbench 时启用文件路由，并在启动时检查上传/产物/对象日志表及独立 claim 列存在；Worker 用该配置加载冻结输入、发布产物和更新目标文件能力。未配置对象存储的 API 返回 `can_upload=false` 且不注册上传/下载路由；未配置的 Worker 不报告文件输入能力。退出或启动失败时关闭本进程的对象存储连接。

```json
{
  "endpoint": "https://s3.example.invalid",
  "region": "us-east-1",
  "bucket": "harniqo-assets",
  "accessKeyId": "REPLACE_WITH_DEPLOYMENT_KEY",
  "secretAccessKey": "REPLACE_WITH_DEPLOYMENT_SECRET"
}
```

只有 `sessionToken` 可选。凭据由受控秘密存储注入此私有配置，不进入 Git、数据库业务记录、renderer 或响应；凭据更新后重建后端实例。配置不依赖 AWS 环境变量、共享 profile、EC2/ECS 元数据或默认凭据链。SDK 包内的凭据 provider 传递依赖不是启用这些凭据来源的授权。

`endpoint` 明确支持 `http://` 和 `https://`，要求纯 origin，无 URL 用户名、密码、路径、查询和 fragment；HTTP 是部署方显式选择。HTTPS 使用正常证书验证，可由部署方配置受信 CA，不关闭验证。请求采用固定 endpoint、region 和 path-style bucket，不跟随 HTTP/region 重定向，不使用 S3 Express、加速或 ARN bucket。

对象身份为平台创建的 `harniqo/<organization UUID>/<project UUID>/<principal UUID>/<object UUID>`。不接受文件名、路径、任意 key 或 renderer 传入的定位信息。每次新上传尝试使用新 object UUID；恢复时只能读回同一次已登记尝试的原key，`If-None-Match: *` 拒绝覆盖既有对象。配置的 bucket 预先建立；API/Worker只需该 bucket 下 `harniqo/` 前缀的 GetObject/PutObject，显式维护使用独立配置及 DeleteObject权限，不需要 ListBucket、管理 bucket 或公开读取权限。

## 完整性和生命周期

- `put` 接收已声明字节数和小写 SHA-256 hex；固定 Content-Length、SHA-256 checksum 和签名 payload hash。流读取时再次核对实际长度/hash，最多接收所声明字节数。SDK 单请求上限 5 GiB；产品上传限额由 Assets API 更严格限制。
- 采用 AWS SDK SigV4 认证；HTTP 和 HTTPS 均签名真实 payload digest，不把原始文件名写入 S3 metadata。
- `get` 返回有背压的字节流。调用方须完整消费、关闭 iterator 或 abort；上传完成发布前必须从此流重新计算真实字节数和 SHA-256，不能只信 ETag/metadata/checksum 回应。
- 一个上传流只发一次请求（`maxAttempts: 1`），不在 SDK 内重试不可重放的输入。成功 PUT 不代表数据库发布成功；Assets在每次PUT前持久登记key及归属，失败或回执不明时保留登记对象，后续读回恢复或由独立维护入口按真实引用对账。超时/断开后不假定对象不存在，也不能复用原key重写。
- 每次请求连接限时 10 秒、socket 空闲限时 30 秒，总生命周期限时 10 分钟（含 GET body 消费及排队）。caller abort、后端 `close()` 和总期限都终止活动请求/响应；每协议最多 32 个 socket，空闲最多 8 个。输入流读取缓冲 64 KiB，完整文件不驻留内存。
- `remove` 用于已获授权的精确对象回收。它不代表产品软删除/保留授权；版本化 bucket 需在 M7 保留与备份设计中处理历史版本。
- provider 返回的错误正文、endpoint、SDK exception/cause 和凭据不向调用方传播，只返回有限的 `ObjectStoreError.code`。

**有界对账与回收已实现为显式维护入口，未自动在生产运行。** [生命周期说明](README.md) 给出独立角色、默认dry-run、scope/batch/time、到期未引用上传墓碑、精确孤儿删除与删除墓碑周期重扫。已被快照引用的输入和所有已发布产物受保护。完整业务保留/销毁政策、旧未登记对象及真实存储故障/容量验收仍待后续交付；不得给bucket设置按年龄无差别删除规则。

## 必要检查与待验范围

`node --test apps/control-plane/workbench-assets/object-store.test.ts` 启动临时 loopback HTTP endpoint，使用合成凭据，独立重算实际请求 SigV4；覆盖二进制/空对象、PUT/GET/DELETE、配置/key 拒绝、长度/hash 失败、错误净化、不跳转不重试及取消/关闭。它验证真实 SDK 的 HTTP 行为，不声称 SeaweedFS、云 S3、TLS 或大文件生产验收已完成。

集中验收须在指定对象服务核对：条件创建与 SHA-256 协议支持、真实 readback 内容、上传后数据库失败/进程退出及孤儿回收、权限/撤权中的传输关闭、配置 CA、实际文件上限、并发和备份恢复。SDK 源码固定 `@aws-sdk/client-s3@3.1188.0`，传递版本和 SRI 在工作区锁；本次新增 26 个锁定包中 AWS/Smithy 的 24 个包声明 Apache-2.0，`bowser@2.15.1` 声明 MIT，`tslib@2.9.1` 声明 0BSD，依据实际安装包元数据核对。发行时按实际包集合携带许可证/NOTICE。

来源：[AWS JavaScript S3 官方示例](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/javascript_s3_code_examples.html)、[固定 SDK 包元数据](https://registry.npmjs.org/@aws-sdk/client-s3/3.1188.0)。
