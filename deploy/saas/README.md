# SaaS 组织访问管理

M7-02 开发中。每个组织使用独立工作台地址和配置明确绑定的 API 副本组。控制面校验签名、issuer、audience、客户端和精确的用户映射。组织取自受信的服务端配置，禁止从请求域、URL 或 JWT 的自定义组织声明临时选择数据库角色。项目成员权限与模型、存储、执行配额分别检查。

## 开通与停用

1. 由迁移管理员运行[平台初始化](../workbench/README.md)，应用所有迁移，包括 `103-organization-admission.sql`。为组织建立项目、预算及初始维护者映射。未配置 `access.admission` 的私有站点无需登记。SaaS 必须先完成登记再对外发布。每个副本配置 `workbench.json` 的 `access.admission` 为 `"saas"`。组织、平台、epoch、身份服务配置须在同组副本间一致。
2. 下列命令在受控管理节点执行。`PRIVATE` 指向管理员独占的 bootstrap 目录，使用已认证的数据库连接或指向高可用主库的受限本机转发，禁止对外提供管理入口。`ORG` 使用已创建的组织 UUID。以下变更单号和额度仅为示例。每条变更带上已读到的版本和组织内唯一变更单号。失败后先查状态，禁止盲目追加新版本。

```sh
organization() {
  node/bin/node deploy/workbench/bootstrap.mjs "$PRIVATE" organization "$ORG" "$@"
}
organization register 0 OPS-7101 1200 100
organization status
organization activate 1 OPS-7102
organization limits 2 OPS-7103 1500 120
organization suspend 3 OPS-7104
organization resume 4 OPS-7105
```

3. register 先进入 pending。核对项目审批、隔离和可用容量后才能 activate。limits 的最后两项分别是每分钟补充量和瞬时上限。组织在 PostgreSQL 中共用一个令牌桶，跨副本合并计算。首次授权请求扣一次，文件与事件流的持续鉴权不重复扣费。限流返回 HTTP 429 和 `QUOTA_EXCEEDED`。身份不符、未开通或暂停返回 403。更改状态不清除业务记录或篡改已下发的任务。暂停组织仍须单独核对在途任务、队列和资源，按已有停止流程收取回执。
4. 停用后可按新版本恢复。永久退役须按组织完成数据交接、执行资源排空、凭据和路由撤销。仅 pending 或 suspended 可执行 `organization retire CURRENT_REVISION CHANGE_REF`。retired 禁止再次激活。历史表 `harniqo.organization_admission_history` 记录版本、状态、额度、数据库会话账号、时间和变更引用。将变更引用与实际操作员审计关联。平台 API 账号没有策略写入权限。停用与销毁分开执行。

## 回归

使用一次性 PostgreSQL 17 数据库，按[身份测试说明](../../apps/control-plane/workbench-access/README.md)配置 HARNIQO_ACCESS_POSTGRES_URL 后运行认证集成用例。覆盖组织绑定、跨连接竞争、补充、停用、恢复和不可逆退役。该用例不覆盖真实多机容灾、持续负载或在途任务处置。
