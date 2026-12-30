# Harniqo 依赖、来源与分发基线

版本：1.0 · 核验日期：2026-10-29 · 对应任务：M0-06。

Harniqo 自有源码、契约、原创文档和合成测试样本采用根目录 [MIT LICENSE](../../LICENSE)。StateKnot 已明确选择 MIT。引用的规范、第三方代码、工具、运行包、操作系统、模型、数据和标识仍保持各自权利与条款，不能因为它们被 Harniqo 调用或一起安装就改标 MIT。

本文是当前来源清点与依赖准入基线，不是尚未构建的发行物 SBOM。M1 解析完整依赖树，M2 构建运行镜像，M8 分发时仍须按实际版本、包内容和交付方式核对。新增或更换依赖必须更新本清单及相应锁文件；不能拿本次主仓许可核验覆盖未知的未来版本或插件。

M8-01 [Windows MSIX](../operations/DESKTOP-WINDOWS.md)使用现有 Electron 45.2.1，`electron-v45.2.1-win32-x64.zip` 按锁定依赖的 `checksums.json` 校验，SHA-256 为 `7c342aee45d5b4ccafe5dfe9037028796b082735a576e21e2b4e2d8422ebb727`。构建机提供 PowerShell 7 与 Windows SDK 10.0.26100.0 x64 的 MakeAppx 和 SignTool，均不随应用重新分发。包内保留 Electron、Chromium 和应用依赖的许可材料。正式发行需独立核对发布者、证书指纹、签名时间戳及最终 MSIX 摘要。

M8-01 [macOS 安装包](../operations/DESKTOP-MACOS.md)使用现有锁定依赖 `@electron/packager`、`@electron/osx-sign` 2.7.2（BSD-2-Clause）及 Apple 构建机预装的签名、公证和打包工具。Electron 45.2.1 的 `checksums.json` 中，darwin-arm64 与 darwin-x64 ZIP 的 SHA-256 分别为 `a9a1a0a5b64df714957f83467c84823cb34792205922c6f136550b2403605922` 和 `308578d938129666a165f2a3b5c9e0fc866d553e6d53a38ca114bc5209b765f0`。发行构建分别核对下载、最终安装包摘要和签名。应用资源包含 Electron 和 Chromium 许可，Apple 工具不随安装包复制。

M8-01 [Ubuntu 桌面打包](../operations/DESKTOP-UBUNTU.md)使用固定的 Electron 45.2.1 和现有 pnpm 锁文件。Linux x64 的 `electron-v45.2.1-linux-x64.zip` 按锁定 npm 包内 `electron/checksums.json` 校验，SHA-256 为 `616efc1ae4784af1a4f3f0e8774e73e7030e7bd1708da9d09bcf543dfa499beb`。Ubuntu 24.04 构建机预装 Python 3.12、dpkg、apt-utils、GnuPG、AppArmor 和 desktop-file-utils，工具本身不随 deb 复制。系统运行库和 AppArmor 由 deb 的 Depends 声明，详见[生成脚本](../../apps/desktop/scripts/ubuntu-release.py)。正式分发前留存实际系统包清单、许可、源快照、签名指纹、构建与安装包摘要。

M7-03 的[离线恢复工具](../../deploy/private/recovery.md)调用运维方独立预置的 [restic 0.18.1](https://github.com/restic/restic/releases/tag/v0.18.1)（[BSD-2-Clause](https://github.com/restic/restic/blob/v0.18.1/LICENSE)）。[发行压缩包摘要](../../deploy/private/restic.sha256)来自官方 SHA256SUMS，分别覆盖 Linux amd64 运行端和 macOS arm64 开发端。安装包只包含调用脚本和校验清单。PostgreSQL 自带的物理备份与验证工具复用控制节点固定镜像。

M1-06 身份发现新增 Fastify 5.12.8 和 Ajv 8.20.0，官方 npm 注册表均登记为 MIT。完整解析版本与发行包完整性值记录在 [pnpm 锁文件](../../pnpm-lock.yaml)。[Fastify 发行](https://github.com/fastify/fastify/releases) · [Ajv 发行](https://github.com/ajv-validator/ajv/releases)

M1-03 桌面登录使用 `oauth4webapi` 3.8.8 校验 OIDC 流程。该包采用 MIT 许可，完整性值记录在 pnpm 锁文件，许可随桌面主进程的第三方许可文件分发。[oauth4webapi 固定发行](https://github.com/panva/oauth4webapi/releases/tag/v3.8.8)

M1-03 联调从 Quay 拉取摘要固定的官方 Keycloak 26.8.2 镜像。镜像由联调机直接取得，脚本和用途见 [Keycloak 联调说明](../../deploy/identity/README.md)。

M3-05 桌面隔离预览使用 [pdfjs-dist 6.5.438](https://www.npmjs.com/package/pdfjs-dist/v/6.5.438)（Apache-2.0）和 [fflate 0.8.4](https://www.npmjs.com/package/fflate/v/0.8.4)（MIT）。2026-12-20 已核对下载包的 package.json 和 LICENSE。完整性值见 [pnpm 锁文件](../../pnpm-lock.yaml)。桌面打包脚本将两份许可证和 PDF.js 署名加入 THIRD-PARTY-LICENSES.txt。仅在隔离的 Chromium 解析窗口加载预览代码。发布前按最终包复核依赖树、第三方声明及发行内容。

M6-05 [浏览器评分](../../apps/runner/evaluation/browser_verifier.py) 固定 Chrome for Testing 的 Headless Shell 156.0.8078.4。开发回归使用本机已有 macOS arm64 测试程序，SHA-256 为 `77d8278b1ac9d0687fad4e817ea83023ede09b1deef36e1864b49ba194ac9634`，不用于 Linux。生产由运维提供单独准入的 Ubuntu amd64 浏览器镜像，按[部署说明](../../deploy/runner/grading.md)核实来源、软件授权、第三方声明、操作系统依赖、运行包与镜像摘要。仓库不分发 Chrome 二进制。Linux 运行包、许可证核对及 SBOM 尚未验收。

M6-05 的 [Python 代码评分](../../apps/runner/evaluation/code_verifier.py) 使用受信 Ubuntu 24.04 基础镜像内 CPython 3.12 及系统 `libseccomp2` 提供的 `libseccomp.so.2`。不引入 pip 包，运行时不下载库。按现有基础镜像 SHA-256 锁定来源。发行前须从实际镜像导出包版本与校验值，核对系统包许可证和分发材料，记录到镜像清单和 SBOM。开发回归用的 Linux ARM64 容器不作为发布依赖。

M6-04 于 2026-12-21 核对以下 PyPI wheel 的 METADATA 与许可文件。两者均为 Apache-2.0，仓库只保存锁文件和自有桥接代码。分发前按实际 Linux 运行包生成 SBOM，复核传递依赖和 LICENSE、NOTICE。

| 组件 | 使用范围 | wheel SHA-256 |
| --- | --- | --- |
| [Harbor 0.30.0](https://pypi.org/project/harbor/0.30.0/) | [Linux 执行器锁](../../apps/runner/evaluation/requirements.lock) | 2c51370f76dd17659e6a27e064362cc584e86b93111109845e6951486635e617 |
| [AgentCompass 1.1.3](https://pypi.org/project/agentcompass/1.1.3/) | [仅开发对照](../../scripts/qualification/evaluation/candidates.lock) | e570421e2863a3f6fa01ec9ba626e700a481177bd54c6705ab8ed244b7d7a6d0 |

## M8-04 桌面发行材料

[生成器](../../apps/desktop/scripts/distribution.mjs)读取主进程、渲染器与预览器三个实际构建结果。按组件名和版本匹配 pnpm 锁定的 npm 归档 SHA-512，汇入包内许可与适用 NOTICE。界面构建包含 Vite 的模块预加载代码，计入 Vite 8.3.5 并保留 LICENSE.md。Electron 按目标平台和架构记录官方归档 SHA-256，原生分发另存 Electron 及 Chromium 原始声明。对应文件见[桌面说明](../../apps/desktop/README.md#distribution-materials)。

清单使用 [CycloneDX 1.6](https://cyclonedx.org/schema/bom-1.6.schema.json)，归档摘要指上游压缩包。实际应用内容另由构建回执中的 app.asar、清单、声明与最终安装包摘要绑定。清单列出打包的 JS 组件和 Electron 原生发行单元。Chromium、Node 及原生随附库内部清单、源码提供义务、逐架构通知与原生签名仍须按最终发行物复核。新增许可、未匹配锁定版本或缺少许可正文会中止构建。

2026-12-26 核对[三端四份内部归档](../operations/m804-native-archives-2026-12-26.json)。Linux x64、Windows x64、macOS x64 和 arm64 使用同一组 142 个构建输入。各包包含 11 个 JavaScript 组件和 Electron 45.2.1 的清单记录。Windows 的 Chromium 声明较其余三包多出 Windows WebAuthn API 头文件与 Multimedia Redirection API 两个标题。发布时保留各架构实际归档的原文，核对其独立摘要。

桌面发行目录包含四份材料。受信回执直接绑定 `NOTICE.txt` 和 `sbom.cdx.json`。清单中 Electron 组件的 `harniqo:license-sha256`、`harniqo:chromium-notice-sha256` 分别绑定 Electron 的 `LICENSE` 和 `LICENSES.chromium.html`。Harniqo 自身的 MIT 正文保留在 NOTICE 和应用内。构建时使用上述四份归档已核对的摘要。调整 Electron 版本或增加平台须先重新核对对应原生归档，并更新生成器中的摘要。不得在更新渠道补用其他平台的文件或改写换行。

原生打包、安装包解包与安装版检查核对实际放置的文件。macOS 从 `Contents/Resources/Electron-*` 取得两份原文，Windows 和 Ubuntu 从应用根目录取得。更新签名和发布回读使用与安装包相邻的四份材料。旧清单没有这两个原生声明摘要，需要从已复核输入重新构建。

## 1. 当前自有交付与第三方材料

| 内容 | 当前来源与处理 | 后续准入要求 |
| --- | --- | --- |
| 设计、PRD、契约和校验器实现 | 由 Harniqo 为本项目编写，按 MIT 发布；不拷贝上游 Harness 实现 | 变更追溯到提交，引用规范保留出处；引入第三方片段时单独登记 |
| 研究笔记 | 对官方资料的归纳和链接，未把整份第三方文档收为 Harniqo 原创源码 | 保留来源与核验日期，不把引用项目的商标/许可归为 Harniqo 所有 |
| 字体、图标、图片、Logo | 当前未从第三方项目复制或内置这些发行资产 | 引入前登记具体资产、作者、许可、修改及归属；系统字体的使用不等于获准重新打包字体文件 |
| 任务数据与示例 | 当前测试应使用本项目生成的合成输入，不包含用户真实会话、私有代码或第三方基准数据 | 每个 Dataset 版本登记数据权利、来源及可否再分发，代码 LICENSE 不能代替数据条款 |
| Harness 源码和二进制 | 当前没有将候选 Harness 的实现 vendor 到 Harniqo；正式集成尚待准入 | 固定实际仓库/版本、运行包及依赖，保存对应 LICENSE/NOTICE 和来源；不能仅复制一个主仓许可文件就认证整个镜像 |
| VM/容器镜像 | 镜像规范已定义，构建和准入证据单独登记；本文不声明已有可发行镜像 | 遵循 [images 规范](../../images/README.md)，按镜像实际组件生成 SBOM、保存归档校验值与所需源码/许可材料 |
| 开发验证包 | M0 契约验证的两个直接包及18个传递包已形成20包完整解析锁，以依赖引用使用，不把实现改标为 MIT | 使用已核验官方 hash 的完整锁；direct pins 仅表达依赖意图，不能替代完整锁或包内容分发核验 |

上述“未内置”是对本轮来源范围的记录，不表示将来无需做分发检查。没有安装/发行的拟用组件在下一节明确标为计划依赖。

## 2. 实际 M0 开发验证依赖

直接依赖定义位于 `scripts/contracts/requirements.txt`，用途是校验本项目 JSON Schema/OpenAPI 与正负样例。它们不代表已部署的生产运行时。

| 包 | 直接版本 | 官方许可与来源 | 当前处理 |
| --- | --- | --- | --- |
| jsonschema | 4.26.0 | MIT；[固定 PyPI 发行页](https://pypi.org/project/jsonschema/4.26.0/) | 保留版本引用；若随工具包分发则纳入第三方许可目录 |
| openapi-spec-validator | 0.9.0 | Apache-2.0；[固定 PyPI 发行页](https://pypi.org/project/openapi-spec-validator/0.9.0/) | 收集该版本许可/NOTICE（如有），核验完整解析图后才可称依赖已完整锁定 |

本轮已根据实际 Python3.12/Linux x86_64 解析环境生成 [完整锁](../../scripts/contracts/requirements.lock) 和 [来源记录](../../scripts/contracts/requirements.lock.provenance.json)：20包、434个官方发行文件 SHA-256，安装限定 wheel。锁中保存多个发行文件的 hash 不代表所有 OS/ABI 都已验收；当前可验证目标只限上述环境。完整安装、hash校验和契约测试结果由执行报告记录。

以下为20个固定发行的官方 PyPI metadata 许可核对；不能据此省略发行时对实际 wheel 内 LICENSE/NOTICE 的检查。

| 固定包 | 许可记录 | 官方固定发行 metadata |
| --- | --- | --- |
| annotated-types 0.8.0 | MIT | [来源](https://pypi.org/pypi/annotated-types/0.8.0/json) |
| attrs 26.1.0 | MIT | [来源](https://pypi.org/pypi/attrs/26.1.0/json) |
| jsonschema 4.26.0 | MIT | [来源](https://pypi.org/pypi/jsonschema/4.26.0/json) |
| jsonschema-path 0.5.0 | Apache-2.0 | [来源](https://pypi.org/pypi/jsonschema-path/0.5.0/json) |
| jsonschema-specifications 2025.9.1 | MIT | [来源](https://pypi.org/pypi/jsonschema-specifications/2025.9.1/json) |
| lazy-object-proxy 1.13.0 | BSD-2-Clause | [来源](https://pypi.org/pypi/lazy-object-proxy/1.13.0/json) |
| openapi-schema-validator 0.9.0 | BSD-3-Clause | [来源](https://pypi.org/pypi/openapi-schema-validator/0.9.0/json) |
| openapi-spec-validator 0.9.0 | Apache-2.0 | [来源](https://pypi.org/pypi/openapi-spec-validator/0.9.0/json) |
| pathable 0.6.0 | Apache-2.0 | [来源](https://pypi.org/pypi/pathable/0.6.0/json) |
| pydantic 2.14.1 | MIT | [来源](https://pypi.org/pypi/pydantic/2.14.1/json) |
| pydantic-core 2.50.1 | MIT | [来源](https://pypi.org/pypi/pydantic_core/2.50.1/json) |
| pydantic-settings 2.16.2 | MIT | [来源](https://pypi.org/pypi/pydantic-settings/2.16.2/json) |
| python-dotenv 1.2.4 | BSD-3-Clause | [来源](https://pypi.org/pypi/python-dotenv/1.2.4/json) |
| PyYAML 6.0.3 | MIT | [来源](https://pypi.org/pypi/PyYAML/6.0.3/json) |
| referencing 0.37.0 | MIT | [来源](https://pypi.org/pypi/referencing/0.37.0/json) |
| rfc3339-validator 0.1.4 | MIT | [来源](https://pypi.org/pypi/rfc3339-validator/0.1.4/json) |
| rpds-py 2026.9.1 | MIT | [来源](https://pypi.org/pypi/rpds-py/2026.9.1/json) |
| six 1.17.0 | MIT | [来源](https://pypi.org/pypi/six/1.17.0/json) |
| typing-extensions 4.16.0 | PSF-2.0 | [来源](https://pypi.org/pypi/typing_extensions/4.16.0/json) |
| typing-inspection 0.4.4 | MIT | [来源](https://pypi.org/pypi/typing-inspection/0.4.4/json) |

bootstrap pip 是隔离安装工具，保留在私有工具缓存并单独记录其版本、来源和校验；不混入这20个业务验证包，也不随当前 Harniqo 交付再分发。锁不包含临时缓存或 `file://` 路径。解释器、安装器和依赖环境分别记录，不能把“排除了 bootstrap”误写为没有使用安装器。

包括 `format` 等 optional extra 在内，新增解析范围必须重新生成锁并清点；凭据、虚拟环境和下载缓存不提交到仓库。

## 3. 已决定架构依赖的准入清单

下表核验主项目官方许可；“基线”指本项目的架构选择，未固定的补丁在 M1 实施时锁定。直接使用、静态/动态链接、独立进程、下载脚本和将二进制/镜像交给用户，是不同的交付形态，实际发行记录必须区分。

| 组件 | 架构基线 / 使用位置 | 已核验许可与原始来源 | 分发处理 |
| --- | --- | --- | --- |
| Electron | 当前受支持稳定 major，当前架构候选 45；桌面发行 | MIT；[LICENSE](https://github.com/electron/electron/blob/main/LICENSE) | 桌面包保存 Electron 及内嵌 Chromium/Node 等完整第三方许可资料，不能只保留顶层 MIT |
| React | 受支持稳定版本，M1 固定；renderer | MIT；[LICENSE](https://github.com/facebook/react/blob/main/LICENSE) | 包含对应版本版权与许可 |
| TypeScript | M1 固定；编译与类型检查 | Apache-2.0；[LICENSE](https://github.com/microsoft/TypeScript/blob/main/LICENSE.txt) | 若发行中包含其代码/工具，保留许可及适用 NOTICE；记录修改 |
| Vite | M1 固定；桌面前端构建 | MIT；[LICENSE](https://github.com/vitejs/vite/blob/main/LICENSE) | 开发依赖也进入构建来源记录；发行物按实际包含内容核对 |
| TanStack Query | M1 固定；客户端服务端缓存 | MIT；[LICENSE](https://github.com/TanStack/query/blob/main/LICENSE) | 包含对应版本版权与许可 |
| Node.js | 24.x 受支持补丁；控制面/Runner | MIT 主许可及内嵌第三方许可；[完整 LICENSE](https://github.com/nodejs/node/blob/main/LICENSE) | 分发 Node 运行包时保留完整许可集合；不能把 Node 内嵌依赖统一写成 MIT |
| Fastify | 5.x；控制面 | MIT；[LICENSE](https://github.com/fastify/fastify/blob/main/LICENSE) | 实际插件单独锁定、核验，不以 Fastify 许可覆盖插件市场 |
| Kysely | M1 固定；SQL 和迁移 | MIT；[LICENSE](https://github.com/kysely-org/kysely/blob/master/LICENSE) | 保留许可；不替代数据库本身许可 |
| node-postgres / pg | M1 固定；数据库驱动 | MIT；[LICENSE](https://github.com/brianc/node-postgres/blob/master/LICENSE) | 保留许可并清点所选包的传递依赖 |
| pg-boss | 12.x；持久队列与事务 Adapter | MIT；[LICENSE](https://github.com/timgit/pg-boss/blob/master/LICENSE) | 固定包及 schema 版本，保留许可 |
| PostgreSQL | 17.x；业务与队列 | PostgreSQL License；[官方许可](https://www.postgresql.org/about/licence/) | 数据库二进制/镜像保留对应版权、许可和扩展清单 |
| SeaweedFS 社区版 | M1/M7 固定；私有 S3 默认实现 | Apache-2.0；[LICENSE](https://github.com/seaweedfs/seaweedfs/blob/master/LICENSE) | 区分社区发行与额外服务，保留许可、适用 NOTICE 及修改记录 |
| Keycloak | M1/M7 固定；私有默认 OIDC | Apache-2.0；[LICENSE](https://github.com/keycloak/keycloak/blob/main/LICENSE.txt) | 二进制/容器及其 Java 运行时按实际内容清点 |
| OpenBao | M1/M7 固定；Secret 服务 | MPL-2.0；[LICENSE](https://github.com/openbao/openbao/blob/main/LICENSE) | 保留 MPL；分发受覆盖代码及修改时提供相应源码取得方式，不能以 Harniqo MIT 替代 |
| QEMU | 按宿主受支持发行固定；VM 进程 | 整体 GPLv2，部分源码和固件另有许可；[官方说明](https://www.qemu.org/docs/master/about/license.html)、[LICENSE](https://github.com/qemu/qemu/blob/master/LICENSE) | 默认通过独立进程/API 使用；若打包再分发，保存实际构建的许可、对应源码/取得方式、固件和构建材料 |
| libvirt | 按宿主受支持发行固定；Resource Broker 调用 | C API 为 LGPL-2.1-or-later，部分非 C 库代码为 GPL-2.0-or-later；[官方 README](https://github.com/libvirt/libvirt/blob/master/README.rst) | 不能把整个 libvirt 发行包简写为一个 LGPL 标签；库、daemon、工具和语言 binding 分项登记 |
| Linux/KVM 与 guest OS | 受支持 Linux；宿主内核和 guest 镜像 | 由实际发行组件各自定义 | 操作系统镜像按包清单清点，不以“Ubuntu/Linux”名称赋予单一许可；固件、内核、用户态分别记录 |
| Python | 3.12+ 的已验证组合，实际 Harness 可自带固定版本 | PSF 及历史/内嵌条款；[完整 CPython LICENSE](https://github.com/python/cpython/blob/main/LICENSE) | 固定实际解释器、构建与包，不能用系统 Python 的许可概括所有 pip 包 |
| SQLite | Runner spool；需包含已修复 WAL 问题的版本 | 核心交付代码 public domain；[官方说明](https://sqlite.org/copyright.html) | Node/Python binding、构建脚本和扩展另外核验；记录实际嵌入 SQLite 版本 |
| OpenTelemetry JS | M1 固定；观测 instrumentation | Apache-2.0；[LICENSE](https://github.com/open-telemetry/opentelemetry-js/blob/main/LICENSE) | Collector、exporter 与插件按实际使用单独清点 |
| Prometheus | M1/M7 固定；指标收集 | Apache-2.0；[LICENSE](https://github.com/prometheus/prometheus/blob/main/LICENSE) | 容器及附带组件按固定发行物保留许可 |

OpenBao 的处理依据其许可原文与 [Mozilla MPL FAQ](https://www.mozilla.org/en-US/MPL/2.0/FAQ/)。不因为组件可以在独立进程运行，就推导它的二进制再分发无需履行原许可；也不因为依赖采用不同许可，就把 Harniqo 自有文件改标成该许可。

## 4. Harness 与复用候选

“许可已识别”和“功能通过生产准入”是不同结果，以下都不表示集成已完成。Harniqo 自己编写原生协议 Adapter；没有决定 fork 或拷贝任何完整产品。

| 候选 | 当前主项目许可 / 官方证据 | 准入与分发结论 |
| --- | --- | --- |
| Hermes Agent | MIT；[LICENSE](https://github.com/NousResearch/hermes-agent/blob/main/LICENSE) | M0-03 首选验证对象；实际运行包、工具和模型条款单独固定 |
| OpenClaw | MIT；[LICENSE](https://github.com/openclaw/openclaw/blob/main/LICENSE) | 正式接入候选；不得沿用原收集表的 Apache-2.0 标注 |
| OpenCode | MIT；[LICENSE](https://github.com/anomalyco/opencode/blob/dev/LICENSE) | 正式接入候选；锁定实际版本、目标模型和运行依赖 |
| Octop 完整服务 | MIT；[LICENSE](https://github.com/TencentCloud/Octop/blob/main/LICENSE) | 单独服务连接对象，不将底层包或外部委派一并计为同一个支持项 |
| Octop Harness | MIT；[LICENSE](https://github.com/TencentCloud/octop-harness/blob/main/LICENSE) | 独立候选；核对 deepagents 等实际依赖与元数据 |
| DeepSeek Harness | MIT；[LICENSE](https://github.com/deepseek-ai/deepseek-harness/blob/main/LICENSE) | 固定开发预览版本验证；不自动进入稳定目录 |
| HarnessRouter CE | Apache-2.0；[LICENSE](https://github.com/HarnessRouter/harnessrouter/blob/main/LICENSE) | 只作适配代码复用评估，尚未拷贝；上游 CLI、Starter Kits 不由 CE 主仓许可统一覆盖 |

AGPL、非商业、附加 SaaS 条件、自定义地区/数据条款、缺失许可或无法追溯来源的组件，不能因出现在研究清单就自动进入默认发行。它们必须另有明确采用决定与履约记录。未纳入的项目继续保留在研究资料中；研究链接不是再分发许可。

模型 API 权限、个人订阅登录、工具 SaaS、浏览器/办公软件及数据许可也分别准入；本项目开源不能代替这些服务的使用授权。首版采用获准的 API 端点与用户/组织自有凭据，不内置共享商业模型账户。

### M0 运行包的增量来源记录

Hermes 固定源码 `a382af23f4c067d23463b5781958684c2cda82bc` 的四工具资格验证组合保留原有74包依赖锁，仅增加本项目工具与只记录 hash 的传输观察代码；按新 image ID 和 recipe SHA 区分旧组合。来源、改动和实际验收见 [配方](../../deploy/qualification/hermes/README.md) 与 [证据索引](../planning/M0-RESULTS.md)。

OpenCode 固定 `1.19.5` / `810c0eba1a7348036f8bdf61e6632d0c36c6876c` 的官方 Linux x64 baseline 二进制；GitHub release SHA-256 和显式选择的同版官方 npm SHA-512 SRI 分别记录，不冒用彼此的归档身份。保留固定源码 MIT LICENSE、package.json 与 bun.lock；同时固定官方 ripgrep15.1.0 musl 二进制及其 MIT/Unlicense/COPYING 文件，避免运行时下载。本轮5个原生用例复用已有修复镜像，没有更换依赖或新增归档。完整输入、解包边界与当前能力限制见 [配方](../../deploy/qualification/opencode/README.md) 和 [候选核验](../../research/m0-harness-candidate-qualification.md)。完整镜像系统包/Bun嵌入依赖 SBOM及正式二进制分发材料仍须按后续门槛验收，真实用例通过不代替分发清点。

Octop Harness固定 `1.0.5` / `76cd38d7b8ffc66c28ba24ad60bbab206a95d3ac`，使用官方Python3.14.10固定基镜像及该commit的上游uv.lock选择93个wheel，共31,330,542 bytes。逐发行物核验官方PyPI metadata、SHA/size；根wheel的216个Python文件与固定源码一致，禁网hash安装/pip check通过。完整锁SHA-256为`f566ec85a38feda0529dd1a9313f5d0289af2aa86207fab81765531e91ed3d71`，材料见 [锁](../../deploy/qualification/octop/harness.requirements.lock)、[官方wheel来源](../../deploy/qualification/octop/harness.wheel-provenance.json) 和 [独立资格记录](../../research/octop-native-qualification.md)。新增Docker归档与原生SDK证据分别登记；顶层MIT不覆盖DeepAgents、MCP、LangGraph、解释器与镜像全部组件，完整SBOM/NOTICE及各实际wheel许可材料仍须发行前核验。

Octop完整服务固定 `1.0.3b1` / `890111b7879665840414ca28ab168b05b0db0921`，其官方uv.lock SHA-256为`c6b4c1a8f96c37351731b7eab79772fccffbc1ae7aadd501df28be954b52c907`，选择201个发行物。纯wheel配方失败后，固定sdist的evdev1.9.3、oss2 2.19.1、crcmod1.7、aliyun-python-sdk-core2.16.0、esdk-obs-python3.26.6已用无网非root builder构建；构建工具setuptools80.9.0、wheel0.45.1、packaging26.2及其官方hash独立登记。服务201包完整镜像及零模型原生HTTP/认证已完成，服务模型资格仍独立记录，不继承Harness的93包锁、镜像或原生资格；本地构建wheel的源码hash、工具链与产出hash需同时保留，见 [sdist构建器](../../scripts/qualification/build_octop_sdists.py)。

Ubuntu 安装版的按需混合实验在临时环境安装 [LangGraph 1.3.6 和依赖](../../deploy/workbench/sdk/langgraph-linux-x64.lock)，限定 CPython 3.12 和 Linux x86_64 的 43 个 wheel 摘要。使用独立的 [Harbor 锁](../../apps/runner/evaluation/requirements.lock) 安装评分依赖。仅在测试主机拉取指定摘要的 OpenClaw、PostgreSQL、Keycloak 镜像。这些临时环境均不打入桌面安装包。生产部署与再分发仍须逐项核验来源、许可证和 SBOM。

OpenClaw2026.10.8固定commit `dc2523e5a5c7a309517fd7fa834add938231d526`的官方slim镜像已按manifest/config及42blob完整核验，两官方registry字节相同；Node24.22.1/Undici8.11.2实际镜像验证及归档/真实用例见[配方](../../deploy/qualification/openclaw/README.md)和E32–34。此为上游官方二进制输入核验，未宣称源码可复现构建或已完成所有系统/传递组件的发行SBOM；正式分发仍需完整许可材料。网络资格新增脚本仅使用Python标准库和既有宿主工具，没有安装新的宿主依赖；固定TLS canary不是正式代理发行物，不增加生产隔离通过声明。

三平台契约CI仅使用官方Actions不可变提交：checkout v7.0.1 `3d3c42e5aac5ba805825da76410c181273ba90b1`、setup-python v7.1.0 `6d4fd22b20465ccc0f7354476588e8df7c9ca0e0`、upload-artifact v7.0.2 `cf430e030ddbb5b0abf93d22962f4752f3646cd9`，从各官方仓库release/tag解析确认；它们是CI执行依赖，不捆入客户端。运行时Python补丁版本、锁hash与安装包清单由各job记录。

## 5. 版本、来源和 NOTICE 的执行规则

1. **新增时登记。** 名称、用途、直接/传递、开发/运行、精确版本、源码 commit/tag、原始来源、许可表达式、实际许可文件、修改情况和是否随发行包交付。
2. **获取时固定。** Node/pnpm 依赖锁、Python 完整解析锁与下载 hash、宿主包版本、镜像 digest、归档 SHA-256 分别保存；`latest` 和未固定 git branch 不是发布版本。首次锁定后重新核对同一固定版本的许可，不能只保留本次浮动主分支 URL。
3. **构建时清点。** 生成包含实际传递依赖和镜像包的 SPDX JSON SBOM，并与源码提交、构建工具、artifact digest 关联。文件/动态包/系统层无法自动识别的内容人工补项。
4. **分发时保留。** MIT/同类组件保留其要求的版权与许可；Apache-2.0 保留许可、适用 NOTICE 和修改标记；MPL/GPL/LGPL 等组件按实际发行方式提供相应许可和源码/取得方式，不用 Harniqo MIT 代替。发行工具生成 `THIRD_PARTY_NOTICES`/许可证目录时必须检查内容，不只是生成一个空文件。
5. **升级时重验。** 支持周期、关键 API、许可证、数据条款、原生能力和镜像依赖一起复核。安全补丁走兼容回归；破坏性变更先更新 ADR、能力与恢复策略。
6. **交付前核对。** 二进制、安装包、镜像、样本、截图、日志与源码各自检查；`.private/`、凭据、私有任务、执行写入层不得进入开源提交或公共发行包。

每个发行组件的最少记录字段为：`name / exact_version / source_commit / source_url / usage_kind / license_expression / license_files / modified / redistributed / artifact_digest / source_availability / verification_report`。没有实际 artifact 的条目填“未构建”，不填写虚构 hash。

## 6. M0-06 验收范围

本轮完成：自有 MIT 范围、当前内容来源、已选择架构依赖与 Harness 候选的主许可核验、实际 M0 验证环境20包完整锁及其官方许可 metadata、分发与版本策略、关键 ADR 的引用关联。来源证据见 [核验笔记](../../research/m0-dependency-verification.md)、上述锁来源记录和 [架构 ADR](../adr/0001-modular-control-plane.md)。

M0-06 的文档交付可以针对**当前基线**验收；它不宣称未来传递依赖、运行包、操作系统镜像或签名发行物已获完整分发认证。M1 依赖解析、M2 镜像与 M8 发行核对是持续门槛，新增未核验组件时必须先补清单，不能引用本次状态跳过。

## 2026-10-30 多 Harness 增量

OpenCode保持1.19.5及原镜像不变，新增只读本地plugin通过固定上游config hook注入`provider.options.fetch`观察器，记录源码SHA及21项实际Bun/3项判据测试；不引入npm依赖、不改变原生Agent loop。Qwen单任务的实际4次请求目标/模型已核验，语义与计数范围见[补证记录](../../research/opencode-model-transport.md)。

DSH固定`dsh-v0.2.2-alpha.2`→`f3803c96974ad4a94195fb97e5c637e9c2a3afe3`。该版PyPI runtime-bin不存在，采用同版官方npm包及完整SRI；本次Harniqo冻结的npm lock有724个解析条目、653个实际安装包，Node24.22.1/npm12.2.1。它不是官方pnpm workspace依赖树，也未声称二进制可复现构建；原上游锁hash、实际组合锁、发行包与镜像SHA分别保留。见[来源与版本](../../deploy/qualification/dsh/runtime-inputs.json)、[组合锁](../../deploy/qualification/dsh/package-lock.json)、[研究与限制](../../research/dsh-native-qualification.md)。DSH顶层MIT不替代其所有传递组件许可，正式分发仍需完整SBOM/NOTICE。

Octop出站ACP在原Harness1.0.5的固定上游锁中补`agent-client-protocol0.10.1`和`psutil7.2.2`，新组合携带原OpenCode二进制/许可证并单独归档，不改核心SDK与完整服务旧归档。外层工具最终文本的原版失败与最小源码修正组合分别登记；修正保留上游MIT/LICENSE、原/新源码与patch SHA，不能把修改后行为写成原版通过。见[来源](../../deploy/qualification/octop/acp-extra-provenance.json)和[分层记录](../../research/octop-acp-qualification.md)。

无模型资格组件CI新增官方`actions/setup-node v7.1.0`固定提交`949feb2413d6458794dcd2491c4babbbce0c15c1`，Node24.22.1；其余Actions沿用上述不可变提交。CI只运行明确选择的标准库/纯Node夹具，不分发或启动真实Harness，不持有模型凭据。

## 2026-10-30 Resource Broker 增量

本地 Resource Broker 使用 Python3.12 标准库、系统 libvirt/virsh 与 QEMU，不新增 pip/npm 依赖或镜像来源。模板基于已有 Canonical 签名验证的 Ubuntu base，raw 写入层及 NoCloud seed 是本次运行资源，不作为新的上游基础发行包。HMAC 指派与续约签名是宿主私有授权格式，issuer key 不进入 Guest、镜像或公开报告。具体源版本、原始失败与准入范围见[本轮记录](../../research/m0-resource-broker-qualification.md)。

2026-10-31固定limited-v2增加Linux cgroup v2实际读回，仍仅Python标准库/libvirt/QEMU，无新增pip/npm依赖。明确核验libvirt10的GetNested及swap direct映射；1GiB Guest使用QEMU记账内存2GiB+额外swap2GiB只是本sealed模板验证值，不是任意Harness通用余量。[结果与primary来源](../../research/m0-host-resource-limits.md)。


## 2026-10-31 受限 HTTPS 上游传输与 Node 工具链

`apps/model-egress/` 是受信宿主调用的 Model Egress 内部 HTTPS transport，仍按 Harniqo 自有 MIT 源码交付。它不开放 Guest listener，不代表执行授权、预算、OpenBao、VM 出网或内核出口策略已实现。最终指定服务器 Node24.22.1 的严格 TypeScript 与14项 Module回归通过，独立 TLS/HTTP 资格入口30个必需门槛通过；真实连接、配置拒绝及可控 resolver/依赖用例分范围登记，模型调用0。[实现](../../apps/model-egress/README.md)、[原生脱敏结果](../operations/egress-transport-native-2026-10-31.json)、[来源与边界](../../research/m0-egress-transport.md)。

完整依赖图固定于[package-lock.json](../../apps/model-egress/package-lock.json)，SHA-256 `ab45312ad661eb8b38b23e8f63b8fd67983f6a5526626838560a99eba366a4b5`。所有4个发行包均来自锁内明确的 `https://registry.npmjs.org/` tarball URL，并保留完整 SHA-512 SRI；运行安装用 `npm ci --ignore-scripts`，不能以直接版本声明代替该完整锁。以下许可表达式与包内许可文件按实际锁定内容分别登记：

| 包 | 精确版本 | 用途 | 许可与已核包内文件 | 锁定 tarball SRI |
| --- | --- | --- | --- | --- |
| ipaddr.js | 2.5.0 | 直接运行依赖 | MIT；包内 `LICENSE` SHA-256 `62568a2d1337b77171ecca9db10579163446de1ba6151678e81f06cdc199971b` | `sha512-aq+t5NAc+cS6rZQQVWC2x98CPqGtKKTMDd4Gaodv0wShnItdKg/51djkGJ1hqH+Oy0ivDftCbSLCQob8zso01w==` |
| typescript | 6.0.3 | 直接开发/typecheck依赖 | Apache-2.0；包内 `LICENSE.txt` SHA-256 `a7d00bfd54525bc694b6e32f64c7ebcf5e6b7ae3657be5cc12767bce74654a47` | `sha512-y2TvuxSZPDyQakkFRPZHKFm+KKVqIisdg9/CZwm9ftvKXLP8NRWj38/ODjNbr43SsoXqNuAisEf1GdCxqWcdBw==` |
| @types/node | 24.19.2 | 直接开发类型依赖 | MIT；包内 `LICENSE` SHA-256 `c2cfccb812fe482101a8f04597dfc5a9991a6b2748266c47ac91b6a5aae15383` | `sha512-93d49wCWJkCyN87MxLpNN6KXPCwFw7bVUg79mGUV1OS40JGWwVCr8n61DXCSqz7CV6/VfPkb7xec7uP2M+QHWQ==` |
| undici-types | 7.24.6 | @types/node 的传递开发类型依赖 | MIT；包内 `LICENSE` SHA-256 `a6db8096b2707bc0102d256917d4d33f298ba36d8c3f25de067a2b5bb379db27` | `sha512-WRNW+sJgj5OBN4/0JpHFqtqzhpbnV0GuB+OozA9gCL7a993SmU+1JBZCzLNxYsbMfIeDL+lTsphD5jN5N+n0zg==` |

TypeScript包还包含`ThirdPartyNoticeText.txt`，分发开发工具时须保留其适用第三方材料；MIT类型包与ipaddr.js各自保留版权/许可。上述包是依赖引用，不把其实现改标为Harniqo MIT，也不表示尚未构建的发行物已完成SBOM/NOTICE验收。

服务器实际工具链来自[Node官方v24.22.1 Linux x64 archive](https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-x64.tar.xz)，32,026,916 bytes，SHA-256 `6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6`，与同站点HTTPS取得的[SHASUMS256.txt](https://nodejs.org/dist/v24.22.1/SHASUMS256.txt)条目一致。解包后实际`node --version`为v24.22.1；最终TLS客户端记录的Node内嵌OpenSSL为3.5.9。取得方式是`official_https_manifest_sha256`，**`release_signature_verified=false`**，没有将HTTPS校验称为独立发布签名核验或源码可复现构建。

Node主项目为MIT，但实际archive的完整`LICENSE`包含所带第三方条款；本次该文件SHA-256为`5888dbb9a1d2b18f2c3e6c5f6af1b39de658372b402a0577b002777f14c62ace`。Node、内嵌OpenSSL等组件不能只按一个顶层MIT标签概括。该archive仅存受控`images/toolchains/node/v24.22.1/`，运行时解包到项目`.state/toolchains/`，未做全局安装，公开仓库不再分发该二进制。私有清单新增1条、原11条保留，当前共12条；镜像/工具链与Module资格分别计量。[工具链脱敏来源](../operations/node-toolchain-2026-10-31.json)、[目录约定](../../images/README.md)。后续若打包Node、ipaddr.js或开发工具，仍需按实际发行包收集完整许可、适用NOTICE与SBOM。


## 2026-10-31 Guest 内存故障资格增量

Guest OOM/外部VM终止资格仅增加Harniqo自有Python标准库源码与测试，使用既有固定Canonical Guest、libvirt/QEMU和Linux内核接口，无新pip/npm包、宿主工具安装或可分发二进制。`ctypes`调用的是该Guest已有libc的`prctl`；不会因使用标准库而把Guest OS组件概括为Harniqo MIT。既有v1/v2生产策略及Broker源码不改；原生证据、此前失败和合成回归按[本轮记录](../../research/m0-guest-memory-failure.md)分别登记。镜像来源、许可和未来发行SBOM门槛保持原要求。

## 2026-10-31 有界 console 增量

[正式 console Module](../../apps/runner/CONSOLE.md)及其资格脚本/测试属于Harniqo自有
Python标准库源码，无新pip/npm依赖或二进制归档。宿主`ctypes`调用既有Linux libc
的`fallocate(FALLOC_FL_KEEP_SIZE)`；文件系统、glibc、内核、QEMU及Guest组件继续
按各自来源/许可管理，未复制其实现或重新标注为MIT。固定v1/v2配置不迁移；Broker
仅增加有限停止原因`console_capacity_exceeded`，其持久终态不能用不认识该原因的
旧二进制直接回退。实例和原始证据仍留受控存储；未来发行仍需实际SBOM/NOTICE。

## 2026-11-01 本地事件 spool 增量

[EventSpool Module](../../apps/runner/event-spool/README.md)无 npm 运行依赖，使用
既有固定 Node24.22.1 的 `node:sqlite`；实际嵌入 SQLite3.53.4、精确 source ID、
compile options 及其摘要须由运行时查询。SQLite 核心的 public-domain 声明不替代
Node archive 的完整 LICENSE。复用上述官方工具链及12项私有镜像/工具链清单，
没有新增基础镜像或全局安装。开发依赖仅为上述已核验的 TypeScript6.0.3、
@types/node24.19.2 与 undici-types7.24.6，各自完整 integrity 固定在本包 lock 中。

资格 worker/操作者和 Python 回归属于 Harniqo 自有源码；SIGKILL、ext4、SQLite
WAL 与 libvirt 的实际行为分别留证。Broker 新增有限停止原因
`event_spool_capacity_exceeded`，恢复此终态须使用认识该原因的版本。独立私有数据
根目录不新增第三方依赖；本地文件长度上限不等同通用文件系统 quota。未来将
Node 或数据库打入桌面/Runner 发行物时，继续按实际产物生成 SBOM、完整许可与
NOTICE，不能由本次源码资格推导发行准入完成。

## 2026-11-01 Host QEMU OOM 资格增量

本轮固定 profile、内核证据收集器与回归均为 Harniqo 自有 Python 标准库源码；
使用既有 libvirt/QEMU、Linux cgroup v2、pidfd 和 systemd 的 journalctl，不新增
pip/npm 包、宿主工具安装或二进制归档。未复制这些项目的实现；既有工具/OS 的
来源、许可和未来发行 SBOM/NOTICE 继续按实际产物管理。

新增有签名配置身份的独立故障 profile，v1/v2 配置摘要和默认值不变。
只通过新域 XML 设置 768MiB/0 swap，并核对实际控制文件；不使用动态 memtune
或修改全局 swap/cgroup。原始 kernel journal、PID/cgroup/boot 身份和签名密钥
只留私有证据，公开仅提供已核验的摘要与有限指标。该 profile 的持久状态须由
认识它的匹配版本恢复，不能静默降级为其他 profile。


## M1-01 客户端工程依赖（2026-11-03）

根 [package.json](../../package.json)、[workspace 定义](../../pnpm-workspace.yaml)、[完整性锁](../../pnpm-lock.yaml) 与 [客户端依赖](../../apps/desktop/package.json) 共同固定本轮可重建输入；原有两个 Node 模块保留其 npm 锁及独立检查。当前产物仅为原生工程内测包，不是正式安装/签名发行。

| 组件 | 固定版本与来源 | 许可与本轮处理 |
| --- | --- | --- |
| Node.js | 24.22.1；[官方固定发行](https://nodejs.org/dist/v24.22.1/) | Node MIT 与所带组件；开发工具链归档按官方 SHA256 核对，Electron 所带 Node 单独按实际运行版本记录 |
| pnpm | 11.5.2；[官方 registry](https://registry.npmjs.org/pnpm/11.5.2) | MIT；复用受 Node24 支持的固定工具，不随 latest 改版本 |
| Electron | 45.2.1；[官方发行](https://github.com/electron/electron/releases/tag/v45.2.1) | MIT，Chromium/其他所带组件另有条款；使用包内 checksums 验证原生归档，保留 Electron/Chromium 上游许可 |
| React / react-dom | 19.3.1；[React](https://registry.npmjs.org/react/19.3.1)、[react-dom](https://registry.npmjs.org/react-dom/19.3.1) | MIT；bundled React/react-dom/scheduler 的实际 LICENSE 一起进入内测包 |
| Vite | 8.3.5；[官方 registry](https://registry.npmjs.org/vite/8.3.5) | MIT；构建工具及渲染端模块预加载代码，保留随包许可 |
| TypeScript | 6.0.3；[官方 registry](https://registry.npmjs.org/typescript/6.0.3) | Apache-2.0；沿用已有两个 Node 模块版本 |
| @electron/packager | 20.3.0；[官方 registry](https://registry.npmjs.org/@electron%2fpackager/20.3.0) | BSD-2-Clause；仅用于当前原生 OS/架构的工程打包 |
| @types/node、@types/react、@types/react-dom | 24.19.2、19.3.0、19.3.0；锁中固定 SRI | MIT；类型/开发依赖，不作为应用授权声明 |
| Kysely | 0.29.8；[上游发行](https://github.com/kysely-org/kysely/releases/tag/v0.29.8) | MIT；首条 Run 存储使用 PostgreSQL 事务 |
| pg、@types/pg | 8.23.1、8.23.1；[pg](https://registry.npmjs.org/pg/8.23.1)、[类型](https://registry.npmjs.org/@types%2fpg/8.23.1) | MIT；控制面 PostgreSQL 驱动和类型，精确版本及传递依赖写入工作区锁 |
| pg-boss | 12.38.2，schema 46；[上游发行](https://github.com/timgit/pg-boss/releases/tag/12.38.2) | MIT；Run、预算预留和任务通过官方 Kysely Adapter 同事务受理 |
| jose | 6.2.16；[上游发行记录](https://github.com/panva/jose/blob/main/CHANGELOG.md) | MIT；用户 API 访问令牌校验和有界 JWKS 读取 |
| semver、@types/semver | 7.8.5、7.7.1；[semver](https://registry.npmjs.org/semver/7.8.5)、[类型](https://registry.npmjs.org/@types%2fsemver/7.7.1) | ISC、MIT；以 SemVer 判断握手最低版本 |

workspace 默认严格引擎、peer 与 store 完整性，安装脚本权限限定精确 Electron 版本；Electron45 的原生安装使用官方 `install-electron` 显式入口，不关闭 TLS/校验或沙箱。完整原生归档同时保留 Harniqo 根 MIT 与实际第三方 notices。M8 仍按最终发行包内容完成 SBOM/NOTICE 与分发核验；本记录不把所有传递依赖或未来插件一概改标 MIT。


## M2-07 S3 服务端依赖（2026-12-10）

[Control API/Worker 依赖](../../apps/control-plane/package.json) 新增精确运行依赖 `@aws-sdk/client-s3@3.1188.0`，用于已认证、流式的对象 PUT/GET/DELETE；不引入桌面 renderer 的依赖或 SDK 类型。安装复用 Node24.22.1/pnpm11.5.2，使用 `--ignore-scripts`，本次未改变 workspace 的安装脚本许可或新增基础镜像。

本次锁新增 26 个包（直接 SDK 1 个、传递包 25 个），精确版本、依赖关系和全部 SHA-512 SRI 以 [pnpm-lock.yaml](../../pnpm-lock.yaml) 的 `packages`/`snapshots` 为准。包来源为 `.npmrc` 固定的 `https://registry.npmjs.org/`；下表链接指向对应精确版本的官方 registry metadata，分发 tarball 与 SRI 的上游字段为 `dist.tarball`/`dist.integrity`。许可表达式核对自本次实际安装包的 `package.json`，没有把顶层 SDK 的许可套用于全部传递依赖。

直接 SDK 的锁定 tarball SRI 为 `sha512-2apHZPRwVkIP6akXzalCs0aJZ1WvFHrbukEyDw8atFdEQQEiuf5z3Il+bFB3wv3ccOG45xmVowzJk5+yJ6vvaw==`；其余 25 项完整 SRI 保留在同一锁中，不以版本号或网页链接替代完整性锁定。

| 包及固定来源 | 精确版本 | 包元数据声明的许可 |
| --- | --- | --- |
| [@aws-sdk/checksums](https://registry.npmjs.org/@aws-sdk/checksums/3.1002.9) | 3.1002.9 | Apache-2.0 |
| [@aws-sdk/client-s3](https://registry.npmjs.org/@aws-sdk/client-s3/3.1188.0) | 3.1188.0 | Apache-2.0 |
| [@aws-sdk/core](https://registry.npmjs.org/@aws-sdk/core/3.981.4) | 3.981.4 | Apache-2.0 |
| [@aws-sdk/credential-provider-env](https://registry.npmjs.org/@aws-sdk/credential-provider-env/3.972.88) | 3.972.88 | Apache-2.0 |
| [@aws-sdk/credential-provider-http](https://registry.npmjs.org/@aws-sdk/credential-provider-http/3.972.91) | 3.972.91 | Apache-2.0 |
| [@aws-sdk/credential-provider-ini](https://registry.npmjs.org/@aws-sdk/credential-provider-ini/3.973.35) | 3.973.35 | Apache-2.0 |
| [@aws-sdk/credential-provider-login](https://registry.npmjs.org/@aws-sdk/credential-provider-login/3.972.96) | 3.972.96 | Apache-2.0 |
| [@aws-sdk/credential-provider-node](https://registry.npmjs.org/@aws-sdk/credential-provider-node/3.972.102) | 3.972.102 | Apache-2.0 |
| [@aws-sdk/credential-provider-process](https://registry.npmjs.org/@aws-sdk/credential-provider-process/3.972.88) | 3.972.88 | Apache-2.0 |
| [@aws-sdk/credential-provider-sso](https://registry.npmjs.org/@aws-sdk/credential-provider-sso/3.973.32) | 3.973.32 | Apache-2.0 |
| [@aws-sdk/credential-provider-web-identity](https://registry.npmjs.org/@aws-sdk/credential-provider-web-identity/3.972.94) | 3.972.94 | Apache-2.0 |
| [@aws-sdk/middleware-sdk-s3](https://registry.npmjs.org/@aws-sdk/middleware-sdk-s3/3.972.94) | 3.972.94 | Apache-2.0 |
| [@aws-sdk/nested-clients](https://registry.npmjs.org/@aws-sdk/nested-clients/3.998.7) | 3.998.7 | Apache-2.0 |
| [@aws-sdk/signature-v4-multi-region](https://registry.npmjs.org/@aws-sdk/signature-v4-multi-region/3.996.53) | 3.996.53 | Apache-2.0 |
| [@aws-sdk/token-providers](https://registry.npmjs.org/@aws-sdk/token-providers/3.1188.0) | 3.1188.0 | Apache-2.0 |
| [@aws-sdk/types](https://registry.npmjs.org/@aws-sdk/types/3.975.2) | 3.975.2 | Apache-2.0 |
| [@aws-sdk/xml-builder](https://registry.npmjs.org/@aws-sdk/xml-builder/3.972.45) | 3.972.45 | Apache-2.0 |
| [@aws/lambda-invoke-store](https://registry.npmjs.org/@aws/lambda-invoke-store/0.3.0) | 0.3.0 | Apache-2.0 |
| [@smithy/core](https://registry.npmjs.org/@smithy/core/3.42.0) | 3.42.0 | Apache-2.0 |
| [@smithy/credential-provider-imds](https://registry.npmjs.org/@smithy/credential-provider-imds/4.6.0) | 4.6.0 | Apache-2.0 |
| [@smithy/fetch-http-handler](https://registry.npmjs.org/@smithy/fetch-http-handler/5.8.1) | 5.8.1 | Apache-2.0 |
| [@smithy/node-http-handler](https://registry.npmjs.org/@smithy/node-http-handler/4.14.2) | 4.14.2 | Apache-2.0 |
| [@smithy/signature-v4](https://registry.npmjs.org/@smithy/signature-v4/5.7.6) | 5.7.6 | Apache-2.0 |
| [@smithy/types](https://registry.npmjs.org/@smithy/types/4.21.0) | 4.21.0 | Apache-2.0 |
| [bowser](https://registry.npmjs.org/bowser/2.15.1) | 2.15.1 | MIT |
| [tslib](https://registry.npmjs.org/tslib/2.9.1) | 2.9.1 | 0BSD |

合计 24 个 AWS/Smithy 包声明 Apache-2.0、`bowser` 声明 MIT、`tslib` 声明 0BSD。SDK 携带 credential-provider 等传递包，不代表平台启用了环境变量、共享 profile、实例元数据或默认凭据链；生产实现只接受部署私有配置中的显式凭据。此登记不代表逐文件 NOTICE、实际发行 SBOM、供应链发布签名或 SeaweedFS/S3 生产兼容验收已通过。M8 仍须按实际发行内容收集完整第三方许可和适用 NOTICE；存储部署、协议子集和当前限制见 [对象存储说明](../../apps/control-plane/workbench-assets/OBJECT-STORAGE.md)。

### M2-02 离线工作区运行时

在 Ubuntu 24.04 amd64 上使用 docker-ce 与 docker-ce-cli `5:29.9.0-1~ubuntu.24.04~noble`、containerd.io `2.4.1-2~ubuntu.24.04~noble`。本地导出程序按[固定清单](../../scripts/deploy/workspace_engine.py)逐个校验版本与文件摘要，包含 Docker、containerd、runc、docker-init 等可执行文件。[工具链归档](../../images/README.md#m2-02-工作区基础盘)限内部构建，未验证上游发行签名。基础盘使用已核对 Canonical 签名的 Noble 输入和固定 Node v24.22.1 归档。对外分发前须核对完整的系统包、动态库、容器内容和第三方许可，补齐发行签名、通知、源码提供义务与 SBOM。

## Managed VM offline transfer

M4-06 的受管 VM 离线迁移使用 Linux 宿主的 [Ubuntu Noble python3-guestfs](https://packages.ubuntu.com/en/noble/python3-guestfs) 和配套 libguestfs。参考包版本为 `1:1.52.0-5ubuntu3`，按 [Python 绑定](https://libguestfs.org/guestfs-python.3.html)和[离线磁盘 API](https://libguestfs.org/guestfs.3.html#guestfs_mount_loop) 接入。只在执行离线导出或恢复时加载，不打入客户端或工作区基础盘。集中验收前须核对目标宿主签名包索引、实际版本、包摘要、appliance 内核、许可及 SBOM，记录可用的安全更新与差异。未做目标机实装核验。

## M7-01 私有安装包

2026-12-28 核对原有镜像的 Linux amd64 清单。PostgreSQL、Keycloak、Nginx 在 [bundle.py](../../deploy/private/bundle.py) 中分别保留上游索引（`IMAGES`）、平台清单（`AMD64_MANIFESTS`）和配置摘要（`CONFIGS`）。SeaweedFS 与 OpenBao 的固定来源已经指向单平台清单。依赖版本、许可与发行审核要求不变。更新镜像时须逐项核对这三类标识，并重新检查离线导入结果。

[离线构建器](../../deploy/private/bundle.py) 只打包固定 Git 提交的服务源码、Node 24.22.1 Linux x64 及其 LICENSE、pnpm 11.5.2 按完整性锁安装的生产依赖。控制包另含 [Harbor 0.30.0 的 CPython 3.12 wheel 锁](../../apps/runner/evaluation/requirements.lock)、PostgreSQL 17.11、[SeaweedFS 4.58](https://github.com/seaweedfs/seaweedfs/releases/tag/4.58)（Docker Hub chrislusf/seaweedfs）与 [OpenBao 2.7.4](https://github.com/openbao/openbao/releases/tag/v2.7.4)（Docker Hub openbao/openbao）。独立身份包另含 Keycloak 26.8.2 与 Nginx 1.30.4。其余三个镜像来自 Docker Hub 的官方 postgres、nginx 仓库与 quay.io/keycloak/keycloak。源 digest 和 linux/amd64 config 摘要均在构建器固定。每个归档的实际文件摘要随 release.json 私有交付。客户自用包不发布至公共 GitHub。公开分发前仍需核查操作系统层、Java、具体 wheel 与 npm 组件许可、NOTICE、SBOM 及签名。

## M8-04 离线交付材料

用[离线清单工具](../../deploy/private/README.md#离线交付材料)处理实际交付目录。2026-12-22 开发检查复用 `564d33e8` 已留存的两份 Linux 包及对应的独立清单摘要。两份报告均包含 99 个 npm 名称与版本组合和 Node。独立控制包另含 115 个 wheel 和 5 个容器归档。Runner 与控制包的共有组件不累加。清单按交付归档计数，容器层、原生扩展内部和外置虚机基础盘需另行清点。

| 类别 | 既有输入的复核结果 |
| --- | --- |
| npm | pg-types 和 pgpass 从 README 提取许可段。缺正文的有 @aws-sdk/credential-provider-http 3.972.91、@aws-sdk/credential-provider-login 3.972.96、@aws-sdk/nested-clients 3.998.7、abstract-logging 2.0.1 |
| wheel | fastmcp-slim 4.2.10 和 tokenizers 0.23.3 缺正文。exceptiongroup、fastuuid、harbor-framework-client、jinja2、markdown-it-py、mdurl、pathspec、tiktoken、tokenizers 的许可元数据须人工核实。两类问题有重叠 |
| 容器 | PostgreSQL、SeaweedFS、OpenBao、Keycloak、Nginx 的来源、平台配置摘要和实际归档哈希已关联。每个镜像仍需按实际系统包、Java 或原生组件核实许可、NOTICE 及适用源码材料 |

上述事实仅针对该历史版本。正式构建必须用对应提交、实际安装包、离线归档和经审批来源重新生成。仅有 SPDX 标识、复用另一发行版声明或 JSON 格式验证成功均不足以关闭未决项。

### 同版材料补录与镜像分层

[补录索引](../../deploy/private/notices/index.json)仅匹配明确的 purl、版本和 npm 锁中 SHA-512 或实际 wheel SHA-256。npm 完整性指上游包，包内安装文件另受交付归档摘要约束。索引记录原始声明地址与正文 SHA-256。更新时对照注册表归档、标签中各子包版本、wheel 原文和元数据，逐个重新核对。发生声明冲突或正文变更时停止生成。未匹配的依赖沿用自身材料及缺项判定。

上述 6 个正文缺项分别从 AWS SDK v3.1188.0 仓库根许可、abstract-logging 对应提交的 Readme 所链接的作者许可页、FastMCP v4.2.10 根许可和 PyPI tokenizers 0.23.3 源码包中的 tokenizers/LICENSE 补录。作者页面按访问年份显示，保留 2026 年快照，发行前应复核历史归属。其余元数据按对应版本的分类、原始声明和附带文本记录，复合或附加声明仍随 NOTICE 保留。

[镜像清点](../../deploy/private/image_materials.py)对该历史控制包识别 45 层、1,399 条包记录，其中 792 条缺少可收录许可名。需逐镜像对照发行方源包、构建输入、原生库和通知，复核再分发条件。运行包的缺项减少不构成发行批准。
