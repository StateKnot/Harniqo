# M8-04 权限与发行复核

按[验收目录](../../docs/planning/ACCEPTANCE.md)在独立私有站与 SaaS 各执行一次。开发回归用合成数据。集中验收使用候选安装包、实际身份、原生连接和受管 VM。两种环境的结果分开记录。任一必选项未执行或只有模拟结果时保持待验。

## 开发回归

使用冻结锁和仓库 Node 版本。[运行矩阵](../../.github/workflows/runtime-matrix.yml)给出了全新 PostgreSQL 17、Harbor 依赖、测试环境变量和执行命令。工作台测试会建角色和表，只能用独占的空测试库，清除实机联调变量后运行。其他测试按各自所需系统运行。

~~~sh
unset HARNIQO_LIVE_HERMES_CREDENTIAL_DIRECTORY HARNIQO_LIVE_HERMES_IMAGE
node --test apps/control-plane/workbench-routes.integration.ts
node --test --test-concurrency=1 apps/control-plane/workbench-connector/index.test.ts apps/runner/hermes-connector/{index,files,files-lifecycle,terminal-recovery}.test.ts
node --test --test-concurrency=1 apps/desktop/tests/{security,files,workbench-files,oidc,diagnostic}.test.ts
node --test --test-concurrency=1 apps/model-egress/transport.test.ts deploy/workbench/managed-vm.test.mjs
~~~

[工作台回归](../../apps/control-plane/workbench-routes.integration.ts)复用一笔真实入库的 Run。分别变更成员、组织路径、项目路径，保留正确的业务 ID 和请求结构。覆盖历史、提交、提交查询、详情、事件页、流、用量、已读、停止、审批、产物列表与内容。拒绝响应只含固定错误与独立请求号，不带文件名、位置或缓存标记。随后核对原成员的队列、预算、未读、审批和文件内容。空列表和越权拒绝须同时有合法成员正例。

## 集中执行

创建组织 A、B，各含项目一、二。使用独立成员、只读成员、项目管理员、审批者与两台执行工作区。在测试数据中给每个项目的对话、文件、实验和密钥引用设置不同的随机标记。保留合成内容和 ID 到私有记录。先由合法成员成功完成动作并保留原始状态，再换成员、项目或组织重做，最后由原成员复读状态。若正例失败、状态无法核对或仅观察到超时，记录未通过。

| 条件 | 操作与判据 |
| --- | --- |
| AC-02、03、27 | 依次检查上面的 12 类请求，以及搜索、签名下载与续传、实验详情与导出、评分复核、Secret 引用的读取与变更。相同 UUID 分属不同组织时也需独立授权。错误与空列表不出现他方标记，写入无副作用。以实际非 owner、非超级用户且 NOBYPASSRLS 的运行角色复用同一连接处理 A 后的 B 请求。无上下文拒绝，跨归属复合外键拒绝。退出及撤权后按原时限检查订阅和传输。 |
| AC-07、10、14、15、30 | 在原生服务与托管模式分别对照部署授权、连接身份和实际执行者。使用已撤销的测试节点、过期登记、不同成员授权与不兼容版本，均不得接任务。更改审批参数、Attempt 或撤权后旧决定无效。对照控制面、原生事件、宿主停止证据和审计。失联或旧写者未核清时禁止新写者，外部服务保持运行。按[分站演练](dual-site-drill.md)记录故障与恢复。 |
| AC-11 | 用专用样本覆盖普通文本、外链与主动内容文档、越界路径、符号链接、异常名称及超限文件。验证合法下载摘要、拒绝项无越界落盘、隔离预览无脚本、无外部请求、无桌面权限或令牌访问。取消选择、切换项目和退出后旧句柄失效。 |
| AC-12、13 | 按[VM 网络基线](../../scripts/qualification/KVM-NETWORK.md)准备受控的允许与拒绝目标，另核对实际工作区和评分环境的挂载、身份、网络策略与审计。正常模型调用成功，宿主 socket、管理网、其他租户、其他工作区的文件与记忆、凭据和评分器均隔离。只使用专设测试资源。限制 A 的资源并核对 B 可继续工作，终止后核对回收。只跑基线不能证明选择性出网。 |
| AC-26 | 对同一提交生成[桌面与离线材料](../../docs/compliance/DEPENDENCIES.md)，核对制品签名、归档、组件、原文和源码提供材料。检查源码包、安装包、公开证据与诊断预览，禁止真实凭据、私有地址、用户输入与代码外泄。诊断不得自动发送。缺项、未处理重大问题或材料与最终构建不一致时停止发行。 |

每一行拆到操作级，按[记录格式](../../docs/planning/ACCEPTANCE.md)保存版本、实际角色、预期、观察结果、拒绝与成功对照、前后状态、证据摘要及整改复验。原始材料仅私有留存，公开索引只列脱敏结论和摘要。
