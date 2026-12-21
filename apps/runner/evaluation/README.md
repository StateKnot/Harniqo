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
4. 进程异常、超时、错配和丢回执均不再调用 Adapter。持久恢复须通过平台原有 Run 和 Attempt 核对，禁止据此判定原生任务已经退出。此进程接口仍待接入批测调度和持久回执。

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
