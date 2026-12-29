<p align="center">
  <a href="https://stateknot.github.io/Harniqo/">
    <img src="docs/assets/harniqo.svg" width="100%" alt="Harniqo 将同一份订单任务分给 Hermes、OpenClaw 和 OpenCode，三份结果均通过独立评分">
  </a>
</p>

<p align="center"><strong>一个桌面工作台，连接你的云端 Agent，比较它们完成同一任务的表现。</strong></p>
<p align="center">
  <a href="https://stateknot.github.io/Harniqo/"><strong>官网</strong></a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#一次真实实验">实跑结果</a> ·
  <a href="#自托管">自托管</a> ·
  <a href="docs/planning/ROADMAP.md">路线图</a> ·
  <a href="README.en.md">English</a>
</p>

Harniqo 是面向 macOS、Windows 和 Linux 的开源客户端。你在桌面上选部署、发指令，Agent 在自己的服务器上执行。负责调用模型、使用工具和保存会话的运行环境，叫作 **Harness**。

**工程预览** · `main` 已实测连接平台、选择 Hermes 并收发指令。下文展示的多 Harness 工作台来自 [预览分支（PR #10）](https://github.com/StateKnot/Harniqo/pull/10)，尚未合入 `main`。[查看主分支安装记录](docs/operations/m206-installed-hermes-2026-11-25.json)。

## 接入你的 Harness

预览分支内置 **Hermes、OpenClaw、OpenCode 和 Octop** 四种原生驱动。管理员在服务端注册新插件后，桌面端刷新部署列表即可选择。[插件指南](https://github.com/StateKnot/Harniqo/blob/m2/session-history/deploy/workbench/plugins.md) 提供 13 份 HTTP 模板和 13 份进程模板，覆盖 Dify、Pi、OAO、DeepSeek Harness、tRPC-Agent 等。插件当前支持单轮文本任务。Pi 已用真实 CLI 和受控模型响应验证，其余模板待逐项联调。

[浏览接入目录](https://stateknot.github.io/Harniqo/#directory) · [体验工作台](https://stateknot.github.io/Harniqo/#tour)

## 一次真实实验

哪怕答案一样，完成任务的过程也可能不同。我们在安装版里选了三个 Harness，给它们同一份 [orders.txt](https://github.com/StateKnot/Harniqo/blob/aa550b03d14a7c095989c9d8788f2efc7364ff08/examples/evaluation/comparison/orders.txt) 和一条指令。

> 只统计已付款订单，按地区汇总金额。只回复一行，格式为 `East=整数,West=整数`。

| Harness | 实际回复 | 独立评分 | 模型请求 | 总 Token |
| :--- | :--- | :---: | ---: | ---: |
| Hermes | `East=55,West=60` | 通过 | 3 | 9,734 |
| OpenClaw | `East=55,West=60` | 通过 | 4 | 15,439 |
| OpenCode | `East=55,West=60` | 通过 | 3 | 13,369 |

评分器在隔离环境中逐字核对答案。东区的两笔付款是 47 和 8，退款 17 不计入。西区是 31 和 29。三份答案都算对了。

[查看实验记录](https://github.com/StateKnot/Harniqo/blob/aa550b03d14a7c095989c9d8788f2efc7364ff08/docs/operations/m607-installed-save-2026-12-29.json) · 每种 Harness 仅运行一次，参数配置有差异。用量仅描述本次实验，不能据此判断性能排名或实际费用。

## 快速开始

以下命令使用多 Harness 预览分支。只体验主分支的 Hermes 对话，可按[主分支工作台指南](deploy/workbench/README.md)配置。

```sh
git clone --branch m2/session-history https://github.com/StateKnot/Harniqo.git
cd Harniqo
```

准备 [Node.js 24.22.1](.node-version) 和 [pnpm 11.5.2](package.json)，在仓库根目录运行。

```sh
pnpm install --frozen-lockfile --ignore-scripts
node scripts/qualification/comparison-cases.mjs check
```

看到 `file`、`code`、`approval` 和 `offline inputs only`，说明[文件、代码、审批三类样例](https://github.com/StateKnot/Harniqo/blob/aa550b03d14a7c095989c9d8788f2efc7364ff08/examples/evaluation/comparison/README.md)通过了本地检查。这一步无需账号或模型密钥，也不会下发任务。

### 发出第一条指令

已有 Harniqo 站点和部署权限时，继续在同一目录启动桌面端。只有源码的用户可以先看[自托管](#自托管)。

```sh
pnpm --filter @harniqo/desktop exec install-electron
pnpm build:desktop
pnpm --filter @harniqo/desktop start
```

1. 在 **平台连接** 输入 Harniqo 控制面地址，点击 **测试连接**。这里填写站点地址，模型 API 地址由服务端配置。
2. 点击 **在浏览器登录**，返回工作台，选择 **工作台项目** 和 **Harness 部署**。
3. 在 **文本指令** 输入 `只回复 READY`，点击 **下发指令**。在任务详情查看执行状态和回复。部署支持原生会话时，点 **继续对话** 追问。

> [!TIP]
> **登录后看不到工作台？** 使用 HTTP 发现站点时，登录前还需填写管理员提供的 HTTPS 身份服务地址、公开客户端 ID 和 HTTPS 业务接口地址。缺少业务接口地址时只能登录。使用 HTTPS 发现时，工作台默认使用同一地址。

### 在工作台里继续

| 你想做什么 | 从哪里开始 |
| --- | --- |
| 追踪执行，批准工具调用，取回文件 | 打开 **任务与审批**，选中对应运行 |
| 把同一份输入交给不同部署 | 在 **对比与评测** 中发起单任务对比 |
| 批量跑任务集，复核失败项 | 在 **对比与评测** 中打开 **批量评测**，查看评分、轨迹和可导出的报告 |
| 管理版本、工作区和团队权限 | 打开 **部署与管理**，按项目权限操作 |

## 自托管

**桌面客户端** 负责交互，**控制面** 管理账号、部署和任务，**Linux 执行节点** 运行 Harness。客户端启动后不会自动创建云端服务。

- **搭建站点** · 选择[团队私有部署](https://github.com/StateKnot/Harniqo/blob/aa550b03d14a7c095989c9d8788f2efc7364ff08/deploy/private/README.md)或[多租户部署](https://github.com/StateKnot/Harniqo/blob/aa550b03d14a7c095989c9d8788f2efc7364ff08/deploy/saas/README.md)。可自建身份服务，也可接入外部 OIDC。
- **接入执行节点** · 按[执行节点指南](https://github.com/StateKnot/Harniqo/blob/aa550b03d14a7c095989c9d8788f2efc7364ff08/deploy/private/execution.md)和[工作台配置](https://github.com/StateKnot/Harniqo/blob/aa550b03d14a7c095989c9d8788f2efc7364ff08/deploy/workbench/README.md)设置项目、成员、预算与部署。
- **选择 Harness** · [Hermes](https://github.com/StateKnot/Harniqo/blob/aa550b03d14a7c095989c9d8788f2efc7364ff08/deploy/workbench/managed-host.md) · [OpenClaw](https://github.com/StateKnot/Harniqo/blob/aa550b03d14a7c095989c9d8788f2efc7364ff08/deploy/workbench/openclaw.md) · [OpenCode](https://github.com/StateKnot/Harniqo/blob/aa550b03d14a7c095989c9d8788f2efc7364ff08/deploy/workbench/opencode.md) · [Octop](https://github.com/StateKnot/Harniqo/blob/aa550b03d14a7c095989c9d8788f2efc7364ff08/deploy/workbench/octop.md)。各版本支持的工具与会话能力见[支持矩阵](https://github.com/StateKnot/Harniqo/blob/aa550b03d14a7c095989c9d8788f2efc7364ff08/RELEASE_NOTES.md)。

## 参与开发

[桌面构建与排错](https://github.com/StateKnot/Harniqo/blob/aa550b03d14a7c095989c9d8788f2efc7364ff08/apps/desktop/README.md) · [产品设计](docs/product/PRD.md) · [技术架构](docs/architecture/ARCHITECTURE.md) · [接口契约](packages/contracts/README.md) · [贡献指南](https://github.com/StateKnot/Harniqo/blob/aa550b03d14a7c095989c9d8788f2efc7364ff08/CONTRIBUTING.md) · [安全报告](https://github.com/StateKnot/Harniqo/blob/aa550b03d14a7c095989c9d8788f2efc7364ff08/SECURITY.md)

Harniqo 采用 [MIT 许可](LICENSE)。[第三方依赖](https://github.com/StateKnot/Harniqo/blob/aa550b03d14a7c095989c9d8788f2efc7364ff08/THIRD_PARTY_NOTICES.md)和各 Harness 保留各自的许可。
