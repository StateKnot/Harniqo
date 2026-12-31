<p align="center">
  <a href="https://stateknot.github.io/Harniqo/?lang=en">
    <img src="docs/assets/harniqo.svg" width="100%" alt="Harniqo sends one orders task to Hermes, OpenClaw and OpenCode. All three answers pass independent grading.">
  </a>
</p>

<p align="center"><strong>Run agents on your own servers. Compare their work from one desktop.</strong></p>
<p align="center">
  <a href="https://stateknot.github.io/Harniqo/?lang=en"><strong>Website</strong></a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#one-task-three-runs">Example run</a> ·
  <a href="#self-hosting">Self-hosting</a> ·
  <a href="docs/planning/ROADMAP.md">Roadmap</a> ·
  <a href="README.md">简体中文</a>
</p>

Harniqo is an open-source desktop client for macOS, Windows and Linux. Choose a deployment, send a task and follow the run from your desktop. The **harness** runs on your infrastructure, where it calls models, uses tools and manages sessions.

**Developer preview** · This branch includes the multi-harness workbench, comparisons and batch evaluations. Build from source and check the [release notes](RELEASE_NOTES.md). All harness combinations are still in preview.

## Connect a harness

The preview branch includes native drivers for **Hermes, OpenClaw, OpenCode and Octop**. Operators can register additional services without rebuilding the desktop. The [plugin guide](deploy/workbench/plugins.md) covers 13 HTTP templates and 13 process templates, including Dify, Pi, OAO, DeepSeek Harness and tRPC-Agent. These are single-turn text integrations. An installed macOS build sent instructions and displayed replies from [24 real upstreams in isolated deployments](docs/operations/m401-installed-plugins-2026-12-30.json). Tencent agent-harness and OAO remain pending.

[Browse integrations](https://stateknot.github.io/Harniqo/?lang=en#directory) · [Explore the desktop](https://stateknot.github.io/Harniqo/?lang=en#tour)

## Connect a harness

The preview branch includes native drivers for **Hermes, OpenClaw, OpenCode and Octop**. Operators can register additional services without rebuilding the desktop. The [plugin guide](https://github.com/StateKnot/Harniqo/blob/m2/session-history/deploy/workbench/plugins.md) covers 13 HTTP templates and 13 process templates, including Dify, Pi, OAO, DeepSeek Harness and tRPC-Agent. These are single-turn text integrations. Pi was checked with a real CLI and a controlled model response. The other templates still need upstream verification.

[Browse integrations](https://stateknot.github.io/Harniqo/?lang=en#directory) · [Explore the desktop](https://stateknot.github.io/Harniqo/?lang=en#tour)

## One task, three runs

Three agents can return the same answer and take different paths to get there. We gave three harnesses the same [orders.txt](examples/evaluation/comparison/orders.txt) in the installed desktop app. Here’s the task, translated from Chinese.

> Sum paid orders by region. Return a single line in the form `East=integer,West=integer`.

| Harness | Actual reply | Independent grade | Model requests | Total tokens |
| :--- | :--- | :---: | ---: | ---: |
| Hermes | `East=55,West=60` | Pass | 3 | 9,734 |
| OpenClaw | `East=55,West=60` | Pass | 4 | 15,439 |
| OpenCode | `East=55,West=60` | Pass | 3 | 13,369 |

An isolated grader checked each reply for an exact match. East includes 47 and 8, excluding a refund of 17. West includes 31 and 29. All three got it right.

[Inspect the run record](docs/operations/m607-installed-save-2026-12-29.json) · Each harness ran once and the configurations differed. These figures describe that experiment only. They cannot establish a ranking or a bill.

## Quick start

Skip cloning if you have this branch checked out. For a source archive, [restore the workspace](scripts/release/README.md) first.

```sh
git clone --branch m2/session-history https://github.com/StateKnot/Harniqo.git
cd Harniqo
```

Use [Node.js 24.22.1](.node-version) and [pnpm 11.5.2](package.json). From the repository root, run the offline check.

```sh
pnpm install --frozen-lockfile --ignore-scripts
node scripts/qualification/comparison-cases.mjs check
```

Look for `file`, `code`, `approval` and `offline inputs only`. This validates the [three sample inputs](examples/evaluation/comparison/README.md) without an account, API key or running service. It sends no tasks.

### Send your first instruction

You need access to a Harniqo site and a deployment. If you’re starting from scratch, see [self-hosting](#self-hosting). From the same checkout, launch the desktop app.

```sh
pnpm --filter @harniqo/desktop exec install-electron
pnpm build:desktop
pnpm --filter @harniqo/desktop start
```

1. Enter your Harniqo control plane URL under **平台连接** and test the connection. The server manages the model API endpoint.
2. Select **在浏览器登录** to sign in with your browser. Return to the desktop and select a project and a harness deployment.
3. Enter `Reply only with READY` and select **下发指令**. Check the run status and reply. Choose **继续对话** to follow up if the deployment supports native session resume.

> [!TIP]
> **Signed in but missing the workbench?** With HTTP discovery, enter the HTTPS identity issuer, public client ID and HTTPS workbench API URL from your administrator before signing in. Omitting the API URL gives you identity access only. With HTTPS discovery the workbench uses the same origin.

### Explore the workbench

| Goal | Desktop entry |
| --- | --- |
| Follow runs, review tool requests and retrieve files | Open **任务与审批** and select a run |
| Give several deployments the same input | Start a comparison in **对比与评测** |
| Run a dataset and investigate failures | Choose **批量评测** under **对比与评测** for grades, traces and reports |
| Manage versions, workspaces and team permissions | Open **部署与管理** with the appropriate permissions |

## Self-hosting

The desktop handles interaction. The control plane manages identities, deployments and tasks. Linux runners execute the harnesses. Launching the desktop alone does not provision a site.

- **Set up a site** · Choose a [private deployment](deploy/private/README.md) or [multi-tenant deployment](deploy/saas/README.md). Host your own identity service or connect an external OIDC provider.
- **Connect a runner** · Follow the [runner guide](deploy/private/execution.md) and [workbench setup](deploy/workbench/README.md) to configure projects, members, budgets and deployments.
- **Choose a harness** · [Hermes](deploy/workbench/managed-host.md) · [OpenClaw](deploy/workbench/openclaw.md) · [OpenCode](deploy/workbench/opencode.md) · [Octop](deploy/workbench/octop.md). Check the [support matrix](RELEASE_NOTES.md) for version-specific capabilities.

## Contribute

[Desktop build and troubleshooting](apps/desktop/README.md) · [Product](docs/product/PRD.md) · [Architecture](docs/architecture/ARCHITECTURE.md) · [API contracts](packages/contracts/README.md) · [Contributing](CONTRIBUTING.md) · [Security reports](SECURITY.md)

Harniqo is [MIT licensed](LICENSE). [Third-party dependencies](THIRD_PARTY_NOTICES.md) and harnesses retain their own licenses.
