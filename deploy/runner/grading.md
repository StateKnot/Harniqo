# M6-05 专用评分 VM

开发实现，生产隔离和容量尚待集中验收。依赖现有 [Broker 服务](../../apps/runner/resource_broker/SERVICE.md)、[独立服务账号](IDENTITIES.md)、[Runner 注册](supervisor.md)及 [Ubuntu 受信基础镜像](../../scripts/qualification/README.md)。使用同一固定发行目录下的 Node 24、Ubuntu 24.04 系统 Python、qemu-img、cloud-localds 与 ACL 工具。部署前检查 `df -k`。每个资源独占 8 GiB 预分配 raw 磁盘，转换时还需要基础镜像副本空间。不要在开发机上启动生产评分。

## 1. 配置一次性资源组

在独立于候选的 Broker 配置中指定专用 issuer 和独立 journal key。Broker 与 Supervisor 使用不同服务账号。按上述服务文档准备可信配置、IPC 目录和最小授权。仅允许一个专用 Supervisor peer，给每个资源分配项目所属的 organization UUID、唯一 workspace UUID 和 `ensure,observe,revoke`。同一组只服务一个组织和一个项目。设置 `lease.max_seconds=130`、`max_clock_skew_seconds=5`。平台票据固定最长 120 秒，Supervisor 提前 10 秒结束评分等待并请求停机。除非平台确认收到了停机证明，超时后仍占用资源。

- `images_root` 指向项目 `images/vm/instances/<独立批次>`，`channel_root` 指向无空格的独立短目录。两者由 Broker 拥有，QEMU 获得必要的遍历权限。普通评分基础镜像位于项目 `images/vm/base/ubuntu/noble/amd64/<source_base_sha256>.qcow2`。`browser` 读取下述专用目录。使用已校验签名和来源的固定摘要。
- 模板固定 `resource_profile=sealed-raw8g-q35-limited-v2`，无 network。`disk` 和 `seed` 分别为 `<images_root>/<resource_id>/active.raw` 和同目录 `seed.iso`。`channel` 和 `console` 指向 `channel_root` 直属、唯一且尚未占用的 Unix 套接字路径。每个模板使用自己的 UUID、template_id 和 libvirt 名称。
- Supervisor 与 Broker 必须能访问各自所需的固定目录。Runner 在 `/opt/harniqo` 下运行，无需读取镜像和 Broker 私钥。平台 Runner API 通过 `HARNIQO_VM_BROKER_KEYS_FILE` 选择与 Broker 匹配的签发密钥。普通客户端沿用工作台的 HTTP 或 HTTPS 地址。

### 离线启动与旧资源更新

评分 VM 只使用回环接口 `lo` 和 virtio 通道。Ubuntu 24.04 的空网络配置会让 `systemd-networkd-wait-online` 等待不存在的网卡，评分程序可能在租约截止前无法启动。制备工具在 NoCloud 启动盘中明确配置了 `lo`，无需给 VM 添加网卡。

更新工具不会修改已封存的启动盘。先停止向旧批次派发，核对已派发任务的停机证明，再按下文用新 UUID、密钥和磁盘制备、注册下一批资源。先用一条已知答案确认收到评分和停机证明，再启动批测。若记录持续为 `pending`，先查对应版本的评分槽注册和 Supervisor 领取记录。若已领取却返回 `VERIFIER_UNAVAILABLE`，再核对来宾启动及通道日志。

### 浏览器批次的离线基础镜像

仅 [浏览器目标状态任务](../../apps/runner/evaluation/README.md#浏览器目标状态评分) 需要此批次。使用独立 Ubuntu 24.04 amd64 基础镜像，保留 cloud-init、Python 3.12 和既有无网 virtio 通道。固定 `/opt/harniqo-browser/chrome-headless-shell` 为 Chrome for Testing Headless Shell 156.0.8078.4。二进制、同版资源、运行库、字体和所需沙箱配置必须已在镜像内。以非 root 用户运行并启用浏览器沙箱，不能通过关闭沙箱或放开网络修复启动失败。

以下为离线生成方式。先由镜像维护者核对原始 Ubuntu 签名和存档来源，准备经过批准的 Linux 运行包 `OVERLAY`（tar 内按根目录存放上述组件、所需动态库和策略，不含密钥、浏览器用户目录及评分材料）。`BASE` 是已准入的 Ubuntu qcow2，`BASE_SHA` 和 `OVERLAY_SHA` 来自独立准入记录。使用装有 libguestfs 的专用构建机。先核对可用空间，暂存目录仅当前账号可写。以下在项目根目录运行，镜像不在构建时联网。

```sh
set -eu
umask 077
df -k images
dir=images/vm/base/browser/ubuntu/noble/amd64
mkdir -p "$dir"
work=$(mktemp -d "$dir/.build.XXXXXXXX")
cp "$BASE" "$work/source.qcow2"
cp "$OVERLAY" "$work/runtime.tar"
printf '%s  %s\n' "$BASE_SHA" "$work/source.qcow2" "$OVERLAY_SHA" "$work/runtime.tar" | sha256sum -c -
qemu-img convert -f qcow2 -O qcow2 "$work/source.qcow2" "$work/base.qcow2"
virt-customize --no-network -a "$work/base.qcow2" --tar-in "$work/runtime.tar:/"
qemu-img check -f qcow2 "$work/base.qcow2"
sha=$(sha256sum "$work/base.qcow2" | cut -d ' ' -f1)
printf 'base=%s\noverlay=%s\nimage=%s\n' "$BASE_SHA" "$OVERLAY_SHA" "$sha" > "$work/receipt"
ln "$work/base.qcow2" "$dir/$sha.qcow2"
ln "$work/receipt" "$dir/$sha.sources"
```

核对镜像无 backing file、虚拟容量不超过 8 GiB，镜像内容和摘要登记进私有清单。核验后清理本次 `work` 暂存副本。由 Broker 账号持有只读镜像，固定新模板的 `source_base_sha256` 为派生镜像摘要。新批次使用下文 `build` 命令并追加 `--profile browser`。程序、基础镜像或规则更换后分开保留版本与证据。集中验收先在该镜像验证合成预约用例、无网、浏览器沙箱、资源限制、停机与恢复，确认后才向业务分配。

## 2. 准备和登记

以专用 Broker 账号运行准备命令。`OUT` 是该账号独占的绝对目录（0700）。`CATALOG` 及 `CATALOG_SHA` 须通过已有的不可变服务配置校验。先生成服务定义。

```sh
python3 -I -B scripts/deploy/grading_slot.py units \
  --catalog "$CATALOG" --sha256 "$CATALOG_SHA" --output "$OUT"
```

由管理员检查和安装生成的 systemd 单元，先启动本批次的 `harniqo-grade-*.socket` 和 `harniqo-console-*.socket`。每个 socket 由 Broker 拥有，仅向 libvirt-qemu 增加指定访问权限。保持这些单元运行，套接字的 inode 将进入签名配置。暂不启动 Supervisor。

```sh
python3 -I -B scripts/deploy/grading_slot.py build \
  --catalog "$CATALOG" --sha256 "$CATALOG_SHA" --output "$OUT" \
  --resource-id "$RESOURCE" --project-id "$PROJECT" --platform-epoch "$EPOCH"
```

文本与文件摘要使用默认 `--profile builtin`。为 CSV、Excel、Word、PowerPoint 准备独立批次，在上述 `build` 命令中增加 `--profile documents`。该选项将迁移 094 固定的 [评分程序](../../apps/runner/evaluation/document_verifier.py) 写入磁盘种子，自动把对应版本和摘要写入资源登记文件。各类资源不能互代。实验执行结束后如果仍显示等待评分，核对项目、版本和未使用的一次性资源余量。

为 [Python 单文件测试](../../apps/runner/evaluation/README.md#代码测试评分)使用单独的 `build --profile code` 批次。复用固定的 Ubuntu 24.04 无网基础镜像，须有系统 CPython 3.12、`libseccomp.so.2`，内核支持 seccomp 过滤和 memfd 封印。迁移 095 登记程序版本。每个新基础镜像在集中验收环境先跑合成用例，核对内核限制、启动异常、超时、停机和回收。程序不安装软件，隔离初始化失败会报告评分异常。禁止用宿主机或候选工作区代跑。

为[模型评审](../../apps/runner/evaluation/README.md#模型评审)使用独立的 `build --profile judge` 批次。迁移 097 固定专用程序。附加评审与客观评分各消耗一个槽位。离线 VM 不安装模型客户端，不接触供应商密钥。

逐个准备模板。脚本拒绝覆盖已存在的实例目录。仅向对应 Supervisor 私密交付 `<resource_id>.key` 和 `.slot.json`。把密钥放到 `/etc/harniqo-grading/<resource_id>.key`，所有者为 Supervisor，模式 0600。评分程序和每台机器的独立通道密钥写入只读 seed。禁止上传 seed、密钥和原始评分输入。

确认所有模板已就绪后按 Broker 说明首次初始化全新资源组，启动独立的 serve 和 watch。先准备好 Supervisor 配置与私有状态目录。最后使用 [runner-enroll](../workbench/runner-api.md) 登记独立 Runner，记录返回的 ID，首次注册要在五分钟内完成。评分 Supervisor 必须使用自己的票据和持久状态。

仅向控制面交付 `.route.json`。以迁移角色使用已配置的 Broker 密钥清单登记。相同绑定可重放，不能替换工作区、程序摘要或跨项目重用。

```sh
node deploy/workbench/bootstrap.mjs "$PRIVATE_DIRECTORY" runner-vm-grading "$ROUTE_FILE" "$RUNNER"
```

Supervisor 的 `/etc/harniqo-grading/config.json` 使用 [Supervisor 配置](supervisor.md)中的平台、组织、项目、执行目标、证书、票据和构建字段。指定 `stateDirectory=/var/lib/harniqo-grading`、`targets=[]`，省略 `workspaceBroker` 与 `managedWorkspaces`。添加 `verification` 对象：

| 字段 | 值 |
| --- | --- |
| runnerId | 注册时取得的独立 Runner UUID |
| capacity | 同时运行的上限，不超过注册配额和 slots 长度 |
| broker | 包含 directory、uid、gid 的固定 Broker IPC 配置 |
| slots | 将每份私有 .slot.json 原样作为一个数组元素，最多 64 个 |

配置文件归 Supervisor 私有。启动 `harniqo-grading.service`。只有 Supervisor 使用 mTLS 与控制面通信，Guest 没有网卡。输入经专用 virtio 通道传输，每次启动发送随机挑战，以每台 VM 的密钥认证对端和消息。流式文件完整收到并通过摘要核对后才发送结束标志。控制台输出有界且丢弃。

### 评审模型配置

在专用 Supervisor 的发行目录内保留 `apps/model-egress` 和其锁文件对应的运行时依赖。仅在项目已批准向指定模型发送成功条件、评审标准与候选回复后，为 `verification.judge` 配置以下字段。当前每项目使用一个评审配置，该项目所有同版本评审槽位须保持一致。切换前等旧任务结算完毕，分配新的配置 ID 并发布新任务集。

| 字段 | 要求 |
| --- | --- |
| organization_id、project_id | 与当前专属 Supervisor 的组织和项目 UUID 相同 |
| profile_id、model | 与任务集一致的评审配置 UUID 和模型 ID |
| providerBase | 获准的 OpenAI 兼容 HTTPS 服务，域名和以 `/v1` 结尾的路径 |
| providerTokenFile | 仅当前服务账号可读的绝对文件路径，模式 0600，单独保管评审密钥 |
| caFile、privateAddressExceptions | 可选的受信任 CA 文件及明确授权的内网地址数组。默认仅公开地址 |

只向宿主 Supervisor 开放获准的评审端点。数据集不能提供端点、请求头或密钥。评审出站连接与桌面控制面独立，控制面仍支持 HTTP 和 HTTPS。启动前核对项目与模型路由。缺槽位时等待评分，配置不符或调用失败时报告评分异常。网络超时或回执丢失后不重新发起模型请求。服务商未返回用量时须单独核账。

## 3. 停机、恢复和保留

SQLite 只记录请求 ID、绑定、启动意图、评分回执和停机证明，不保存答案或文件。进程重启后按同一请求恢复，已有启动意图就只做撤销和结算。缺失报告、迟到停机和未派发证明产生评分异常。无有效证明时保留原租约，核对 Broker 状态。不要另起第二台 VM 或手工删除账本。

一次性磁盘在停机后退出调度，保留给受控清理。新资源使用新目录、工作区、UUID 和密钥。整个批次的资源全部完成确认后，才能停用该组的 socket 并在满足证据留存要求后按授权回收。变更或重建 socket、磁盘或 seed 都会改变已登记的物理身份。发生主机重启或目录丢失时，保留原 journal 与资源，按故障恢复流程核对。不可通过覆盖旧配置、清空状态或复用候选磁盘恢复。实际 KVM 启停、主机故障及多批次补充能力仍须集中验证。
