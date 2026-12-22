# 从单一提交生成源码包

在 Linux 或 macOS 使用 Git、Python 3.12、tar 和 shasum。在可信、干净的仓库根目录执行。输出目录必须尚不存在，父目录仅构建者可写。保持 `source.json` 与归档在源码树之外。

~~~sh
COMMIT=$(git rev-parse HEAD)
python3 -I -B scripts/release/source.py "$COMMIT" "../candidate-$COMMIT"
~~~

工具按完整提交 ID 从 Git 读取普通文件、可执行位和该条提交的原始元数据，不打包父提交、工作区、Git 配置或镜像。仓库中新增的二进制、链接、子模块和超大文件需要单独复核。检查受限路径、私钥标记、部分令牌格式、私网 IPv4 及主目录字面量。[例外](public-fixtures.json)仅记录已审阅的网络策略、文档和测试样例中各文件去重排序后以 LF 拼接的字面量集合 SHA-256。变更前复核实际内容，禁止直接批量更新。自动检查无法判断任意文本是否包含用户数据，提交元数据、源码、第三方通知和全部发布材料仍须按[发行复核](../../deploy/operations/isolation-drill.md)人工确认。

## 还原工作区

从受信渠道独立核实提交、归档 SHA-256 和[还原脚本](restore.sh)。只有来自已确认发布者的归档才可解包。使用支持可执行权限的空目录。以可信检出中的脚本或单独验证过的同版脚本运行，不依赖本地 Git 历史。

~~~sh
sh "$RESTORE_SCRIPT" "$COMMIT" "$ARCHIVE_SHA256" "$ARCHIVE"
cd "Harniqo-$COMMIT/Harniqo"
git status --short
pnpm install --frozen-lockfile --ignore-scripts
node scripts/qualification/comparison-cases.mjs check
~~~

脚本先验证归档摘要，在全新目录恢复单提交浅仓库，核对提交对象、Git 文件树、完整性和干净状态。目录中 `Harniqo.commit` 是该公开提交原始记录。遇到摘要不符、文件模式丢失、路径大小写冲突或树不匹配时停止，在新目录从可信来源重试。Windows 可用原始 Git 检出或在支持文件模式的 Linux 环境还原后通过 Git 克隆到原生环境。

接着按[根目录指南](../../README.md)构建客户端和准备部署。源码归档不含第三方二进制或私有服务配置。正式签名依赖、离线包、镜像和升级元数据各自核对摘要与来源。
