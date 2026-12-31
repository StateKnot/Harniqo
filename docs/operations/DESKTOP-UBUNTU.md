# Ubuntu 桌面安装包与更新

M8-01 开发中。目标为原生 Ubuntu 24.04 LTS amd64。当前没有公开软件源或已批准的发行密钥。集中验收须另在真实图形会话核对[原验收基线](ACCEPTANCE-BASELINE.md)，包括 Secret Service 有无两种情况、登录、文件、通知、升级、回退与卸载。

## 生成快照

使用空白且受信的工作区、受保护的构建账号、锁定的 Node.js 24.22.1、pnpm 11.5.2 和原生 amd64 环境。准备 Python 3.12、dpkg、apt-utils、GnuPG、AppArmor、desktop-file-utils。签名账号通过受控 GPG agent 使用已审批的私钥。先核对发行提交及工具链，拒绝来自未审阅来源的代码和 Electron 下载覆盖配置。

```bash
df -h .
pnpm install --frozen-lockfile
pnpm --filter @harniqo/desktop typecheck
python3 -B apps/desktop/scripts/ubuntu-release.py --key "$FINGERPRINT" \\
  --email "$MAINTAINER_EMAIL" --revision "$REVISION" --output "$NEW_SNAPSHOT"
```

`FINGERPRINT` 为获批主密钥的完整大写指纹。每次重新打包同一应用版本时递增正整数 `REVISION`，不替换同版本文件。输出目录必须尚不存在，父目录由构建账号独占。保存命令末行的完整 JSON 回执。签名前脚本会解开 deb，复核 app.asar 及[四份分发材料](../compliance/DEPENDENCIES.md#m8-04-桌面发行材料)，将这些材料原样写入快照根目录。构建会重新执行 Electron 编译与打包，生成根用户所有的 deb、桌面入口和仅匹配系统安装路径的 AppArmor 用户命名空间配置。禁止将安装路径授予普通用户写权限或以关闭沙箱应对启动失败。

开发检查用 `bash apps/desktop/scripts/test-ubuntu-release.sh`。它生成一次性密钥和独立 APT 状态，检查包内容、验签和篡改拒绝，退出时删除临时材料。请勿发布测试包或信任测试密钥。

## 内部安装检查

[原生桌面工作流](../../.github/workflows/desktop.yml)在仓库内部变更的 Ubuntu 24.04 托管临时主机上，额外检查一次性 APT 快照下载的 deb。先拒绝已有同名安装，再通过 dpkg 安装。应用目录及启动程序须归 root 所有、权限为 0755，整个应用树不得有特权位或组、其他用户写权限。测试以普通用户从系统路径启动，在 Xvfb 下核对实际渲染、沙箱、分发材料、源码和安装包摘要，最后清除包和系统入口并检查残留。

安装后使用托管主机的 Chrome 和 Docker，按[临时身份服务步骤](../../deploy/identity/README.md)分别运行两种身份配置。自有身份通过 HTTP 和 HTTPS 发现，登录走 HTTPS，验证浏览器授权和本机退出。外部 OIDC 使用不同的身份域、客户端和受众，登录后在临时 PostgreSQL 项目发布两版任务集、重新打开 v1，核对实验和运行均为零。两站仅监听回环，不接入真实用户或模型。

同一安装版在独立临时数据库分别检查指令受理后的断连重启、回执查询限流及已登录期间最低版本提高。前两项要求原键只产生一次提交、一个 Run、一份预算预留和一个队列作业，恢复时找回同一个 Run。最后一项要求界面保留草稿、提示升级且没有提交。三个环境均不启动执行 Worker，验收范围到控制面受理为止。

检查回执为 `ubuntu-test-release.json`、`ubuntu-installed.json`、`ubuntu-login/{http,https,external,receipt,lookup,version}.json` 和 `ubuntu-install-purge.json`，随内部构建证据归档。仅使用隔离的临时 APT 配置，系统信任库和系统软件源中不添加测试密钥或测试源。登录使用临时浏览器配置和进程级测试 CA，未启用记住账号。桌面会话、系统凭据、正式签名和渠道更新仍按原基线验收。

## 分发与升级

1. 经发布审批后将整个快照上传至受控 HTTPS 静态站点的唯一版本目录，先验证预览渠道。保留前一份健康快照和其签名记录，核对远端字节后才原子切换稳定渠道。索引签发后 14 天过期，过期前按相同审批程序刷新签名与有效期并验证。不发布半份目录。
2. 通过独立可信渠道分发仅包含批准主密钥及其子密钥的 `harniqo.gpg`。用 `gpg --show-keys --with-fingerprint harniqo.gpg` 逐项对照批准指纹和有效期，拒绝额外主密钥。桌面管理员将其设为 root 所有、0644 的 `/etc/apt/keyrings/harniqo.gpg`，只授权下列软件源。密钥轮换先分发并复核新密钥，再切换签名。
3. 在 `/etc/apt/sources.list.d/harniqo.list` 写入一行，将示例地址替换为实际获批的渠道。保留末尾 `./`，使用平铺仓库。

```text
deb [arch=amd64 signed-by=/etc/apt/keyrings/harniqo.gpg] https://packages.example.invalid/harniqo/stable/ ./
```

4. 在专用桌面关闭客户端，保存升级前配置和健康版版本号。刷新失败时立即停下，不能沿用旧缓存继续。核对源、目标版本及构建摘要后安装或升级。

```bash
sudo apt-get -o APT::Update::Error-Mode=any update
apt-cache policy harniqo-desktop
sudo apt-get install "harniqo-desktop=$VERSION"
dpkg-query -W harniqo-desktop
```

5. 从应用菜单打开 Harniqo，检查版本、源码提交与 “Ubuntu · deb”。使用原项目完成登录、续聊和文件回读。失败时停止渠道晋级并保存 APT、dpkg、AppArmor 和客户端诊断信息，先处理未完成的包事务。切回已核准且签名仍有效的健康版源，重新刷新并核对候选。确认本地数据兼容或从升级前备份恢复后，按精确版本执行 `sudo apt-get install --allow-downgrades "harniqo-desktop=$PREVIOUS_VERSION"`，按相同步骤复验。保留失败证据，禁止关闭验签或日期校验。
6. 卸载演练使用 `sudo apt-get purge harniqo-desktop`，检查启动入口、安装目录与 AppArmor 配置移除。用户工作文件和凭据按账号治理流程单独处理。
