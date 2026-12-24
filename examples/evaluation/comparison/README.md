# 单任务对比的三类输入

这些任务与附件由本项目编写，按仓库 MIT 许可分发。只把 `tasks.json` 中的 `prompt` 和指定附件交给候选，成功条件保留在评分侧。固定 UTF-8、LF、原文件名和附件顺序。请勿在客户端或控制面执行模型生成的代码。

在仓库根目录用项目固定的 Node 版本运行。以下命令都只读本地文件，不连接控制面或调用模型。

```sh
node scripts/qualification/comparison-cases.mjs check
node scripts/qualification/comparison-cases.mjs preview "$snapshot" "$root1" "$root2" "$root3"
node scripts/qualification/comparison-cases.mjs match file "$private/comparison.json" "$private/report.json"
```

`check` 检查附件字节和三份草稿的契约。`preview` 使用单独上传 orders.txt 得到的输入快照 ID 和三个部署的个人根会话 ID，生成对应 `POST /comparisons/preview` 的请求体，供核对桌面端发送的内容。代码和审批任务均不带附件。

## 集中验收 M5-06

1. 在三端安装版的「单任务对比」选择同项目的三个不同正式 Harness，选择完整配置组合，并发设为 3。逐项使用原始指令，文件任务添加 orders.txt，审批任务勾选审批要求并核实候选写入策略。保留差异、预算和版本信息，预检阻止时记录不兼容项。不得用预览集成补足正式候选。
2. 分别保存并启动。记录每个候选的会话、独立工作区、运行和尝试身份，检查没有继承其他结果或记忆。按成功条件核对回复、下载产物及其字节。代码在隔离评分环境检查。审批至少覆盖允许和拒绝，核对实际动作、审批绑定和拒绝后的产物缺失。
3. AC-17 另建故障对比，一项失败、一项取消，核对剩余结果。重新打开并核对原始事件、产物和费用，选择候选，填写适用范围和理由。维护者发布并升级项目预设。原快照重跑后核对原记录、来源、新 ID 与新增费用。
4. 从「复用、重跑与导出」保存 JSON 摘要。授权的原始 Comparison 响应和实际导出均只放入私有证据目录。分别以 `file`、`code`、`approval` 调用 `match`，核对任务输入、快照、配置与导出身份。脚本不能证明物理隔离、模型实际执行、审批执行、评分正确性、费用或界面一致性。这些仍须逐项核对。

单任务和批测的执行单元使用 `execution-manifest.ts`，包含获准的快照身份、文件清单、指令、平台代次、空初始记忆、候选与预算版本。上层在准入前分配独立会话，并为同一次逻辑执行保留稳定请求键。实验还需单独固定任务集、评分、重复序号和 Trial 身份。不要把单次 Run 当作实验或把重试计为额外 Trial。
