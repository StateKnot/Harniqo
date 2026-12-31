# M6-04 批测执行器

主执行器选用 [Harbor 0.30.0](https://pypi.org/project/harbor/0.30.0/)。[AgentCompass 1.1.3](https://github.com/open-compass/AgentCompass) 只用于开发选型，生产依赖只包含 Harbor 及其运行依赖。生产锁的目标是 Linux x86_64、glibc 2.28+、CPython 3.12。选型锁用于 macOS arm64、CPython 3.12。

## 同一任务集的结果

[选型脚本](../../../scripts/qualification/executor_comparison.py) 从桌面端原版 Starter 数据集读取订单汇总、库存筛选、去重三道题。两套库分别走真实 Trial 或 Harness 与 AttemptScheduler，调用同一个确定性文件处理程序。程序只接收文件名和文件内容，预期值留在父进程。两边各答对 3/3，分别模拟一次执行后丢回执，单次调用内均只下发一次。未调用模型，未测服务重启与真实 Harness。

| 比较项 | Harbor | AgentCompass |
| --- | --- | --- |
| 执行单位 | Trial.create 接受平台 Attempt UUID，可直接绕开 Job 调度 | AttemptScheduler 使用独立的序号和检查点，需要额外绑定平台身份 |
| 提示 | instruction.md 仅传固定摘要引用，NativeAgent 从当前调用取原文 | 禁网策略默认追加提示，显式关闭 inject_network_restriction_notice 后保留原文 |
| 回执 | ATIF-v1.8 和 AgentContext.metadata | ACTF_v1.1 和 RunResult.telemetry |

平台已负责预算、并发与重试，选择 Harbor 可以直接沿用平台身份。禁用 Harbor 的内置评分，独立评分归 M6-05。禁止调用 Harbor Job 或开启第二套重试策略。

## 进程边界

[控制面](../../control-plane/workbench-execution/harbor.ts) 复核冻结计划、题目和附件摘要。每次尝试在独立临时目录启动一个 Python 进程，使用标准输入输出的 `harniqo.harbor.v1` 单行 JSON 帧。进程只接触绑定信息、提示、文件元数据与终态输出。它不接收密钥、文件内容、评分答案或数据库凭据，也不执行工作区命令。进程隔离不能替代 Runner 的工作区隔离。

1. `assignment` 携带实验 ID、Trial 序号、Run ID、Attempt ID、输入指纹、Harness 名称和版本。控制面保存实际文件及其平台 ID。
2. `dispatch` 必须匹配绑定、版本与原文 SHA-256。只有父进程可以用当前授权调用原生 Adapter，原始提示、工具参数、文件、审批链路保持不变。
3. `terminal` 来自同一个 Attempt，包含平台终态、原生输出和最后事件序号。`result` 返回的 ATIF 仅投影用户输入和最终输出两个步骤，附带状态、摘要与平台事件引用。工具和审批细节以平台事件流为准。轨迹包含私有正文，不得写入公共日志。
4. 进程异常、超时、错配和丢回执均不再调用 Adapter。持久恢复须通过平台原有 Run 和 Attempt 核对，禁止据此判定原生任务已经退出。批测调度由[控制面](../../control-plane/workbench-execution/trial-dispatch.ts)接入，运行配置见[部署指南](../../../deploy/workbench/README.md#trial-execution)。

## 平台持久化与恢复

[迁移 090](../../control-plane/workbench-store/090-harbor.sql) 在 Trial 绑定 Run 的原事务中预分配首次 Attempt UUID。此时尚未占用原生写租约。只有控制面校验输入与身份、Harbor 请求派发并完成数据库授权后，专用 Worker 和受管 Runner 才可使用这个 ID 接单。两者继续检查自身的就绪状态、权限和预算。普通对话与单任务比较沿用其原来的 Attempt 分配。

每个 API 副本同时最多保留四个评测子进程。30 秒观察租约独立于原生租约。尚未授权的过期任务可重新认领，已授权但未结束的任务只由原生系统恢复。终态回执丢失时，新观察进程只能读取同一个 Attempt 的结果，不能重新放行。088 确认未下发的重试会保留上一条记录为 `superseded`，新 Attempt 重新申请派发。原生 Attempt 创建前取消记为 `no_attempt`。以上两类都不伪造成功轨迹。

记录为 `confirmed` 表示数据库已核对回执，实际结果另看 `receipt.state`。表中保存输入指纹、版本、事件位置和输出摘要，完整原文仍按平台数据生命周期管理。不得通过手动清空签发时间来重放任务。

## 开发检查

从仓库根目录运行。选型虚拟环境只用于本机开发，生产环境必须单独按 `requirements.lock` 安装，使用 `uv pip sync --only-binary :all: --require-hashes` 并执行 `uv pip check`。

```sh
df -k .
base="$PWD/.state/qualification/m604"
mkdir -p "$base/home"
uv venv --python 3.12 "$base/env"
uv pip sync --python "$base/env/bin/python" --only-binary :all: --require-hashes scripts/qualification/evaluation/candidates.lock
uv pip check --python "$base/env/bin/python"
HOME="$base/home" HARBOR_TELEMETRY=0 HF_HUB_OFFLINE=1 DO_NOT_TRACK=1 LITELLM_LOCAL_MODEL_COST_MAP=True \
  PYTHONPATH="$PWD/apps/runner/evaluation" "$base/env/bin/python" -B scripts/qualification/executor_comparison.py
HARNIQO_TEST_HARBOR_PYTHON="$base/env/bin/python" node --test apps/control-plane/workbench-execution/harbor.test.ts
```

未提供 `HARNIQO_TEST_HARBOR_PYTHON` 时会跳过进程交互测试。原生 Harness 联调、跨进程恢复、Linux 运行包与批测容量另行集中验收。

## 独立评分

迁移 091 中的版本 `c346725f-3f64-4444-b3c8-55727dadc009` 固定 [verifier.py](verifier.py) 的 SHA-256。修改程序须新增版本和镜像绑定，保留旧程序以复现旧实验。未固定评分程序的历史计划保持原样。只有使用匹配版本、执行成功且 Harbor 回执已确认的原生 Attempt 才进入评分。

| 类型 | 通过 | 任务失败 | 评分异常 |
| --- | --- | --- | --- |
| `exact_text` | 去掉首尾空白后逐字相同，区分大小写 | 内容不匹配 | 输出摘要错误或夹带文件 |
| `artifact_sha256` | 本次执行发布的同名文件摘要匹配预期 | 缺少文件或文件内容不符合预期 | 实际字节长度或摘要与已发布的元数据不符 |

评分进程以 `python3 -I -B -S verifier.py` 启动。标准输入首行为含换行最多 4 MiB 的 UTF-8 JSON，内容遵循 `RunnerVerificationMaterial`。后面紧接已绑定文件的原始字节（最多 64 MiB），最后关闭写端。禁止传候选工作区、文件路径、凭据或对象存储定位符。标准输出只返回一份 `{result,reason}`。评分器校验程序、规则和输入摘要。通过记 1，任务失败记 0，`verifier_error` 不记分。未得到完整报告时，Runner 须按租约绑定报告 `VERIFIER_UNAVAILABLE`，保留停机证明。

[Runner 接口](../../../packages/contracts/README.md#独立评分接口)只对专用身份开放。开发回归在本机隔离 Python 进程读取合成数据，使用真实数据库和受控签名。禁止通过本机子进程运行生产评分。[专用评分 Supervisor 和镜像准备](../../../deploy/runner/grading.md)已接入。真实 KVM 隔离、停机与回收待集中验收。

## 文档结构评分

在任务集导入页选择「载入 4 项文件与办公文档示例」，按[示例](../../desktop/src/renderer/dataset-documents.json)修改规则。`filename` 指定本次执行已发布的一个输出文件。`checks` 最多 16 项，位置从 1 开始。发布前保留规则原件。实验清单固定规则摘要及[程序](document_verifier.py)版本。实验页按检查顺序显示通过情况，不显示标准答案。所有项通过记 1，任一项失败、文件缺失或结构无效记 0。传输、摘要、资源上限或评分程序异常单列。

销售示例逐行核对表头、区域与金额。幻灯片按段落查找带单位的完整短语，例如「东区 120 元」，空格也参与匹配。旧版示例可能在区域对调时仍然通过。要采用修订规则，请导入并发布新版本。已有实验按原清单评分，跨版本比较时需核对规则摘要。

| 格式 | 检查语义 |
| --- | --- |
| csv | UTF-8，允许 BOM，用逗号分隔。`rows` 包含表头，`cell` 按行列精确匹配。最多 8 MiB、100 万行、每行 16384 列。 |
| xlsx | `sheets` 核对数量，`sheet` 核对名称。`cell` 和 `formula` 使用工作表名和大写 A1 坐标。按底层文本匹配，公式省略开头的等号。忽略公式缓存值，不运行公式。 |
| docx | `paragraph` 在正文直接段落内查找连续文本。`tables` 统计正文直接表格，`table_cell` 按表、行、物理单元格匹配，段落之间用换行符。 |
| pptx | `slides` 统计演示文稿列表页数。`slide_text` 在指定页形状树的单个段落中查找文本。页码按演示顺序确定。 |

Office 使用常见的过渡版 OOXML 命名空间和 UTF-8 XML。只解析所需包内关系，不渲染、不执行宏、不读取外部资源。文件和解压总量各限 64 MiB，至多 2048 个条目，单个读取的 XML 限 12 MiB，累计标签标记限 30 万。评分只覆盖指定结构，不能证明文档完整符合 Office 规范或外观正确。开发检查使用 `python3 -I -B scripts/qualification/test_document_verifier.py -v`。生产按[专用 VM 部署](../../../deploy/runner/grading.md)准备 `documents` 资源。

## 代码测试评分

维护者在「导入并发布任务集」选择「载入 Python 代码测试示例」。替换[公开的示例输入与答案](../../desktop/src/renderer/dataset-code.json)，写清提交文件名和输入输出要求，预览后发布。候选须获准写出文件。仅引用旧版 `version_id` 的代码任务保留为不可执行，须新发带 `cases` 的版本。

- `filename` 对应本次尝试发布的一个 UTF-8 Python 源文件，最多 256 KiB。采用机器可判定的标准输入与标准输出。按 UTF-8 字节完整比较输出，空格、末尾换行均计入。退出码须为 0。全部用例通过记 1，任意用例失败、缺少文件或源码超限记 0。
- [评分程序](code_verifier.py) 在专用无网 Linux VM 中核对版本、规则、输出和产物摘要。每个用例启动新的非 root CPython 3.12 进程，清空继承环境，关闭其他描述符。源码和该用例的输入通过封印的匿名内存文件交付。子进程只返回标准输出，评分进程保留其他输入、预期值和评分密钥。标准错误丢弃。进度仅保存逐项结论。
- 在读取源码之前加载 Linux seccomp 系统调用允许列表，禁止打开文件、创建网络连接、启动其他进程等操作。代码可使用预载的 `math`、`collections`、`itertools`、`heapq`、`functools`、`json`、`re`、`bisect`、`statistics`、`decimal`、`fractions` 和 `string` 等模块。每项虚拟内存上限 128 MiB，CPU 软限制 1 秒、硬限制 2 秒，执行墙钟上限 3 秒，标准输出上限 64 KiB。隔离初始化失败或评分输入完整性错误单列为评分异常。
- 开发检查仅在一次性无网络、无特权、只读的 Linux 容器中运行 `python3 -I -B -S scripts/qualification/test_code_verifier.py -v`，仅需挂载测试文件、评分程序和桌面示例并保留其相对目录。生产使用[独立 VM](../../../deploy/runner/grading.md)，真实停机、无网与跨身份隔离须集中验收。

## 浏览器目标状态评分

在「导入并发布任务集」载入[浏览器预约示例](../../desktop/src/renderer/dataset-browser.json)。维护者提供一个可信的自包含 UTF-8 附件 `page.html`，限 128 KiB。`verifier.page_sha256` 固定该页原始字节。任务说明写明操作目标与动作格式。页面会交给候选，不能包含答案、凭据或真实业务数据。评分条件只放在规则里。下列回复示范将示例中的预约操作交给评分环境重放。

```json
[
  {"op":"fill","id":"topic","value":"周会"},
  {"op":"select","id":"room","value":"south"},
  {"op":"click","id":"remote"},
  {"op":"click","id":"reserve"}
]
```

候选只返回 1 至 32 步 JSON 数组。`id` 为唯一 HTML ID，首字符为英文字母，后续允许字母、数字、下划线、冒号、连字符，共至多 80 字符。`fill` 支持文本框、搜索框、电话、网址和多行文本。`select` 使用单选下拉框的选项值。`click` 向控件中心发出鼠标按下和释放事件。控件须可见、可操作且中心未被遮挡。输入值至多 1024 字符。禁止提交 URL、脚本、选择器、截图或声称成功的状态作为动作。

[评分程序](browser_verifier.py) 通过匿名管道控制固定版本、独立临时配置的 Chromium。只支持无需网络的单页任务，使用内联样式和无属性 `<script>` 标签。禁止外部资源、表单跳转和内联事件属性。页面应在每步后的下一动画帧前完成同步更新。评分在独立脚本环境读取最终状态，预期值留在浏览器外。

| 检查 | 规则 |
| --- | --- |
| `title` | 标题精确匹配 `expected`，不填 `id` |
| `text`、`value` | 可见控件的渲染文字或当前值精确匹配字符串 |
| `checked` | 可见单选框或复选框的勾选状态匹配布尔值 |
| `visible` | 控件有布局区域且可见性与布尔值相符。缺失或 ID 重复时检查失败 |

1 至 16 项全部满足记 1。目标不符记 0，实验页按顺序显示结果。操作无效或无法执行也记 0，单列原因。版本、材料、浏览器启动、读取或通信失败均按评分异常处理。开发时用固定版本的本机无界面测试程序设置 `HARNIQO_TEST_HEADLESS_SHELL`，运行 `python3 -I -B -S scripts/qualification/test_browser_verifier.py -v`。仅使用合成附件。生产的 [browser 专用 VM](../../../deploy/runner/grading.md) 仍须实机验收。

## 模型评审

在桌面任务集面板使用「载入模型评审示例」。发布前将 [示例](../../desktop/src/renderer/dataset-judge.json) 中的 `profile_id` 和 `model` 换成项目[评审配置](../../../deploy/runner/grading.md#评审模型配置)的值。每条 `rubric` 应描述能从候选回复独立判断的一项要求，共 1 至 8 条，不能重复，单条最多 512 字符。评审服务看不到原始附件和客观评分规则。只需要主观评分时，把 `judge` 对象放到 `verifier` 位置并删除 `judge` 字段。

候选回复通过单独的用户消息传入，禁止工具调用。评审模型须支持 JSON 输出，返回 `{"checks":[true,false]}` 形式的逐项判断。专用离线程序核对程序版本、规则、输出摘要与评审回执，拒绝重复键、附加字段和条数不符。所有条目通过记 1，否则记 0。无法判断时报告评分异常。附加意见在实验页单列。模型仍可能误判，应结合客观结果及抽样人审。模型费用尚未纳入预留，有金额上限的实验会阻止未定价的评审。
