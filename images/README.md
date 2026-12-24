# Harniqo 镜像目录

M6-05 离线浏览器评分专用基础镜像保存在 `images/vm/base/browser/ubuntu/noble/amd64/<sha256>.qcow2`。按[评分部署](../deploy/runner/grading.md)登记派生镜像与原始镜像的来源和摘要。两类镜像分目录保留。

镜像根目录为工作区根目录下的 `images/`。指定服务器的绝对路径记录在 `.private/development-environment.md`。

```text
images/
  README.md                    本规范，进入 Git
  manifest.example.json        脱敏清单格式，进入 Git
  manifest.local.json          实际镜像、校验值和本机路径，不进入 Git
  containers/                  容器 OCI/Docker 镜像归档
  toolchains/                  固定运行/构建工具链的上游发行归档
  vm/base/                     校验后的只读 VM 基础镜像
  vm/instances/                各工作区/Trial 独立 VM 写入层
```

公开仓库只包含规范、构建配方、锁和脱敏来源记录。指定验收环境已保存并校验 Ubuntu KVM 基础镜像、Hermes 的两工具与四工具组合归档，以及 OpenCode1.19.5 修复前后两份运行包；本轮新增Octop Harness1.0.5归档。镜像二进制位于本目录下的受控子目录；来源证明按各配方保存在归档旁或私有构建报告中，不进入 Git。构建、运行及验收状态分别见 [M0 证据索引](../docs/planning/M0-RESULTS.md)，构建时的 `qualification_passed:false` 不由后续用例覆盖，追加验收报告另行关联 image ID 与 recipe SHA。

Octop Harness实际image ID为`sha256:714e015d1c1281e1c91bd2ae67f39191b99c408eb7523b62a409831e912a73d5`，Docker archive位于`containers/octop/harness/`，496,659,456 bytes，SHA-256为`f5fa07a06006c9f1dca7471bb3135ba22834eb22a7914c1754731b9d2334c470`；93包固定锁与来源见 [配方](../deploy/qualification/octop/README.md)。Octop完整服务另有867,920,384 bytes归档，SHA-256 `1506f719e58af360203a113d51c11a2ccae9709fb62d1400efc1f94812547f70`；OpenClaw官方固定归档674,162,688 bytes，SHA-256 `adab4f92ac77655b55573eb1560eac9d77c99199e09a496d78148bdc91f23804`。三份新增归档均已再次核验并追加到私有清单，合计8项，原5项不改写。两轮NIC资格使用既有Ubuntu base，临时网络/VM写入层已回收，不产生可复用生产基础镜像。

## 命名与来源

- 容器归档：`containers/<component>/<version>/<image-digest>.oci.tar`，登记 registry 引用、不可变 digest、平台、源码提交与归档 SHA-256。使用 Docker archive 时显式标明格式。
- 工具链归档：`toolchains/<component>/<version>/<upstream-filename>`，登记原始HTTPS来源、平台、精确版本、归档大小/SHA、官方manifest来源及实际核验方式；不是VM或容器镜像。发布签名未验证时明确记为`false`，不得以同站点checksum代替签名声明。解包运行目录属于项目`.state/`，不覆盖系统运行时。
- VM 基础镜像：`vm/base/<distribution>/<version>/<architecture>/<sha256>.qcow2`，登记原始发行来源、系统/内核/依赖、构建脚本版本、磁盘格式和校验值。使用 raw 等格式时按真实格式命名。
- 交互工作区写入层：M2-02 的 [workspace-raw16g-q35-v1](../deploy/runner/workspace-vm.md) 使用 `vm/instances/<workspace-id>/active.raw`，按 SHA-256 验证源盘后完整复制，预分配 16 GiB，不引用可变 backing 文件。只读启动盘和作用域清单分别为同目录 `seed.iso` 和 `manifest.json`。其他使用 qcow2 的配置按实际格式登记为 `active.qcow2`，绑定稳定工作区身份，同一获准工作区的连续 Run 可保留状态且仅允许单写者。批量试验写入层：`vm/instances/<trial-id>/<attempt-id>.qcow2`，每个 Trial 独立；Attempt 记录复用、快照或分叉关系，旧执行确认终止后才可继续写。不得跨组织、未授权工作区、不同 Trial 或并行候选复用。清单记录 backing image digest、所属资源和生命周期。
- 移动或导入前验证 SHA-256，加载后另查实际容器 image ID 及可用的 manifest descriptor。Docker image ID 的含义随镜像存储后端而异，不能直接当作 config digest 或已发布 registry digest。归档校验值、镜像存储身份和 registry 内容摘要分别记录，不互相替代。

2026-12-24 的 [Hermes 工作区候选](../docs/operations/m202-hermes-pair-2026-12-24.json)使用同一上游提交重新构建，归档 SHA-256 为 `7fed9a9acefee172bd185c3c78a4df6590591a594876ce572d19d325178b1c97`，只读工作区盘 SHA-256 为 `1d967fe1866a9c04b4513e2e58c352c72ea65f7b37872f2a9ae45d2999be3bd2`。旧镜像缺少工作区文件工具协议，保留原始记录。选择新盘时用独立回执核对盘和容器，不按上游版本推定兼容性。

## 存储与权限

镜像二进制、工作区状态和真实清单由 `.gitignore` 排除；源码、Dockerfile、镜像构建脚本和脱敏清单应进入 Git。Docker daemon 的内部数据目录遵循服务配置，本目录保存可归档/重新加载的镜像文件；不擅自迁移系统 Docker 数据。

基础镜像不得写入密钥、会话或业务文件。执行写入层可能含敏感数据，须限权访问和按保留策略销毁。该目录不得通过静态 Web 服务公开；Agent 无权访问其他镜像或实例路径。镜像发布到 registry 时仍保留本地已验收版本归档和清单。

构建前检查实际可用空间，记录预计体积和配额。回收前核对真实路径、活动 VM/容器、引用关系、发布回退和备份保留；有活跃引用的基础镜像与写入层不得删除。回收后用 `df` 记录实际可用空间变化，不能把 `du` 总量当成释放量。

2026-10-30新增主要资格输入：DSH0.2.2-alpha.2（845,569,536 bytes）、Octop原版ACP（580,660,736 bytes）、独立修正ACP（580,673,024 bytes），完整SHA与来源见各[DSH](../deploy/qualification/dsh/README.md)/[ACP](../deploy/qualification/octop/acp-README.md)记录。三份归档重新核验后追加私有清单，合计11项，原8项不改写。其他失败构建候选保留其原构建报告，不能默认计为已通过组合。


2026-10-31新增Node.js v24.22.1 Linux x64工具链archive：`toolchains/node/v24.22.1/node-v24.22.1-linux-x64.tar.xz`，32,026,916 bytes，SHA-256 `6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6`，旁车保留官方HTTPS manifest与provenance。已核同站点[SHASUMS256.txt](https://nodejs.org/dist/v24.22.1/SHASUMS256.txt)；`release_signature_verified=false`，未宣称发布签名、源码可复现构建或完整二进制分发SBOM通过。实际完整`LICENSE` SHA-256为`5888dbb9a1d2b18f2c3e6c5f6af1b39de658372b402a0577b002777f14c62ace`，不能用Node顶层MIT覆盖所带组件。

该项类型为`runtime-toolchain-archive`；新增后私有清单共12条，原11条保持不变。实际解释器在项目`.state/toolchains/node-v24.22.1-linux-x64`，不是全局安装。上游归档校验与最终transport资格分开：Node24.22.1严格typecheck/14项Module回归及30门槛TLS/HTTP资格已通过，后者仍不代表完整生产Egress、Guest VM模型链路或执行权限/预算/内核策略通过。归档与运行时元数据见[工具链来源](../docs/operations/node-toolchain-2026-10-31.json)，流式/拒绝/清理证据见[传输结果](../docs/operations/egress-transport-native-2026-10-31.json)。二进制、测试CA/私钥及原始报告继续留受控存储，不进入Git。


2026-10-31 Guest内存故障资格复用同一已核Canonical base与固定v2，不新增可复用镜像或工具链归档，私有manifest仍为12项。三组FAILED及最终通过组各自使用`vm/instances/`下独立8GiB raw/seed；均按本组宿主停止/日志归档证据精确回收，原始失败报告与旧未知派发材料保留。Guest临时监督脚本与log只写各自Guest/run，未写入只读base或其他实例；不能把已回收运行写层登记成生产基础镜像。[实际范围与结果](../research/m0-guest-memory-failure.md)。

2026-10-31有界console资格复用同一Canonical base与固定v2，私有manifest仍12项。两份8GiB raw/seed位于`vm/instances/`本组目录，宿主停止/归档核对后精确回收；不新增基础镜像或工具链。console位于私有运行目录，原始归档留私有报告，源/归档各有独立容量预留；不混入`images/`镜像清单或声称通用文件系统quota通过。[本轮结果](../research/m0-bounded-console.md)。

2026-11-01本地critical-event spool容量资格继续复用同一已核Canonical base、固定v2及既有Node.js v24.22.1工具链归档，不新增基础镜像或工具链，私有manifest仍为12项。执行入口和前置检查见[Resource Broker操作说明](../scripts/qualification/RESOURCE-BROKER.md)。本组双VM的27项宿主门槛/22项Guest检查实际通过，VM层已精确回收，SQLite原件保留；[真实结果](../docs/operations/event-spool-kvm-2026-11-01.json)及[M0证据索引](../docs/planning/M0-RESULTS.md)单独记录，不能扩大为完整M0-05通过。

该模式的VM raw/seed仍必须位于`images/vm/instances/`。SQLite运行数据通过必填`--spool-data-root`显式指定到具有安全祖先的独立私有目录，不属于镜像归档，也不计入镜像manifest；报告、配置、源码快照和最终数据库文件大小/SHA清单留在私有报告。数据根和本轮/A/B目录要求当前操作者拥有的0700、实际数据库文件0600；不对0775共享工作区执行chmod以绕过安全检查，不改动基础镜像。SQLite预检现在先于两份各8GiB raw盘的分配；退出后保留真实SQLite存储及其清单，不能因VM写层已回收便推断数据库也已清理。实际`SQLITE_FULL`和SQLite文件上限不代表宿主通用文件系统quota已启用。

本轮早期FAILED组已分配的两份各8GiB raw盘及对应seed继续保留，原始失败报告不覆盖；此前保留的80GiB诊断写层也不在本轮自动清理范围。后续若恢复该失败组，必须另存精确身份、实际停止、ACL及回收证据，不能把待恢复材料描述为已回收。新组的成功或清理不得覆盖这些旧失败记录。

2026-11-01 Host QEMU memcg OOM资格仍复用同一已核Canonical只读base，不新增基础镜像、
容器或工具链归档，私有manifest保持12项、原条目不改写。A显式使用独立故障profile
`sealed-raw8g-q35-host-oom-v1`（宿主768MiB/0 swap），B保持原limited-v2；两Guest仍为1GiB，
原v1/v2配置hash与默认值不变。Guest本轮文件写入只涉及各自raw层，不修改base；两份8GiB raw/seed
仍在`images/vm/instances/`，内核journal原件、内存计数时间线、源码快照和停止凭据留私有报告，
不属于可复用镜像或manifest项。

本组实际24项宿主门槛/22项Guest检查通过、执行和清理错误0，精确确认原QEMU自然absence、
持久停止及归档后已回收本组VM层。见[脱敏结果](../docs/operations/host-qemu-oom-kvm-2026-11-01.json)
和[执行边界](../scripts/qualification/RESOURCE-BROKER.md#显式-host-qemu-memcg-oom-与自然停止恢复资格)。
既有失败层和80GiB诊断材料保留；本轮成功不代表默认v2 Host OOM、全宿主内存耗尽、通用
文件系统quota、生产专用UID、完整Egress或M0-05已完成。

2026-11-01 Supervisor/Broker本地IPC资格仅使用Python标准库、UNIX socket与私有metadata，不启动VM或构建镜像，现有12项manifest不变。原有镜像及诊断层继续按既有策略保存；原始IPC报告与运行socket不登记为镜像归档，见[执行证据](../research/m0-broker-local-ipc.md)。

2026-11-01 Broker独立服务/真实VM经IPC资格复用同一Canonical只读base和limited-v2，
manifest保持12项，无新增基础镜像或工具链归档。两固定UUID共实际启动3次，A新签epoch
重启后真实IPC撤销；26必需宿主门槛+1console、首轮22Guest通过。本组raw/seed仍位于
images/vm/instances，确认停止与完整归档后精确回收；原始配置、签名journal、三份console
及离线部署包留私有metadata，不计镜像条目。旧96GiB诊断层不在本轮清理范围。
见[真实结果](../docs/operations/broker-service-kvm-2026-11-01.json)与
[生产部署门槛](../deploy/runner/README.md)，不代表专用UID/有效ACL或完整M0-05完成。

2026-11-02专用身份/跨UID资格未启动VM，未下载或构建镜像。新raw/seed身份canary位于
images/idq-<本轮标识>，raw是8GiB稀疏、不可启动的资格文件，保留诊断；不登记为可复用镜像，
12项manifest不变。私有key/state与恢复审计按服务身份策略存储，不进入Git或镜像归档。
[实际身份上下文证据](../docs/operations/broker-identities-native-2026-11-02.json)与此前真实VM
资格分别计量，旧96GiB诊断层未纳入本轮清理。

## M2-02 工作区基础盘

[构建与校验](../deploy/runner/workspace-vm.md)使用 `toolchains/docker/29.9.0/docker-29.9.0.tgz`。本次从已授权的 Ubuntu Noble 软件包导出 8 个程序，95,766,077 字节，SHA-256 为 `5138b7e357af35feee3b0eefe898fc3d5ef42700def31f40449e1aa1c17bed99`。软件包版本、逐文件摘要和来源保存在同目录的 `.tgz.provenance.json`。此归档仅供内部构建使用。

成功封盘后才将工具链与基础盘加入私有总清单，保留旧条目。只读盘位于 `vm/base/harniqo/noble/amd64/<sha256>.raw`，同名 `.provenance.json` 保存输入、构建脚本、实际模块、内核、包清单及安装回执的版本或摘要。独立保管构建回执，创建工作区时核对盘、清单、镜像与适配器。真实启动和隔离结果单独登记。

M7-01 的[基础镜像资源包](../deploy/private/README.md#离线传递执行和评分基础镜像)在 `images/private/` 下单独保存。仅允许选择封存的工作区 raw 和来源清单、已签名的普通评分基础镜像，以及指定的浏览器评分基础镜像和来源记录。活动盘和凭据不参与传递。

M7-01 的站点离线包存入 `images/private/<commit>-<mode>/`。上游镜像清单和 Linux amd64 配置摘要固定在[构建器](../deploy/private/bundle.py)，生成的 release.json 逐项记录实际归档摘要。站点凭据、数据库和 VM 写入层单独保管。详见[安装流程](../deploy/private/README.md)。

## M8-04 离线镜像清点

仅用于生成分发清单，不进入产品。Linux amd64 使用 [Syft 1.58.0](https://github.com/anchore/syft/releases/tag/v1.58.0) 的 [tar.gz](https://github.com/anchore/syft/releases/download/v1.58.0/syft_1.58.0_linux_amd64.tar.gz)，按[上游摘要](https://github.com/anchore/syft/releases/download/v1.58.0/syft_1.58.0_checksums.txt)核对归档 SHA-256 `8bf6b1b9f1cd0b9eaca595f8f4b45f5d2815850a5b0f78d31fac0023772d24e8`，仅取 `syft`，程序 SHA-256 `13015b73402eaea5fb8eb3d681b8f7e687a1eb430d9a29e98cdb53c5d47affbc`。缓存留在私有构建目录。上游签名和工具准入仍需发行复核。[操作说明](../deploy/private/README.md#离线交付材料)
