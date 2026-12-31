# macOS 应用、签名与安装包

M8-01 开发中。[首发组合](ACCEPTANCE-BASELINE.md)分别在 macOS 26 arm64 和 macOS 15 Intel 原生构建。每个组合独立生成安装包和回执。此前的[用户目录内部包](DESKTOP-INTERNAL-INSTALL.md)继续使用原有流程。

## 无证书开发检查

从干净且已经审阅的提交开始，准备固定版本的 Node.js 24.22.1、pnpm 11.5.2、Apple 命令行工具和 Electron 下载缓存。执行以下命令。

```bash
df -k .
pnpm install --frozen-lockfile
pnpm --filter @harniqo/desktop typecheck
node --test apps/desktop/scripts/test-macos-release.mjs
node apps/desktop/scripts/macos-release.mjs --check
```

检查在独立临时目录重新编译、生成原生应用，以 ad hoc 身份施加 Hardened Runtime，仅声明 JIT 权限。生成临时安装包后用 pkgutil 展开，核对实际路径、关闭应用提示、架构、系统版本检查、签名、权限以及 app.asar 摘要。检查不上传、公证或安装，退出时清理临时目录。输出应为 `checkOnly=true` 和 `notarized=false`。即便通过也不能作为正式签名证据。

## 受控发行构建

先按[桌面更新与恢复](DESKTOP-UPDATES.md)设置 `HARNIQO_UPDATE_CONFIG`，使用批准的渠道公开配置。发行后将受信构建回执和安装包交给独立签名环境。

此步骤向 Apple 提交应用和安装包。仅在批准的发行环境执行。构建账号需有同一团队各一张有效的 Developer ID Application 和 Developer ID Installer 证书及对应私钥。通过 `xcrun notarytool store-credentials` 预先建立受限的钥匙串配置。参数只传已核准的十位 Team ID 与配置名。不得向不受信任提交提供签名或公证权限。

```bash
node apps/desktop/scripts/macos-release.mjs --team "$TEAM_ID" --profile "$NOTARY_PROFILE"
```

1. [发行脚本](../../apps/desktop/scripts/macos-release.mjs)拒绝 Rosetta、错误系统组合、缺失或歧义身份和脏工作区。核对嵌入的来源信息，随应用携带 Electron 与 Chromium 许可。应用签名要求 Hardened Runtime、时间戳、指定团队及应用身份。
2. 按 [Apple 公证流程](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)先提交应用 ZIP，收到 Accepted 后将票据附加到应用并通过 Gatekeeper 评估。随后构建并签名独立 pkg，再次公证、附票与核验。失败或超时后先用同一钥匙串配置查询原提交状态和日志，禁止把未确认的包投放更新渠道。
3. 安装目标固定为系统卷的 `/Applications/Harniqo.app`。安装器要求关闭 Harniqo，禁止根据已有内部包重定位，按整包升级。展开最终 pkg 再次验证签名、安装脚本、内层应用票据与内容。每次发布须使用递增的三段数字版本。
4. 只有校验通过才将 pkg、`receipt.json` 和解包核对后的[四份分发材料](../compliance/DEPENDENCIES.md#m8-04-桌面发行材料)放入 `apps/desktop/artifacts/macos/<版本>/<Node 架构>/`。回执记录两个公证提交标识、团队、源码和安装包摘要，按受控发行证据保管。它不能直接用作签名更新清单。没有发布审批时不得上传到公共分发渠道。

## 集中验收

每个原生组合从受信渠道下载已批准的包，核对独立发布摘要及证书，分别运行 `pkgutil --check-signature`、`xcrun stapler validate` 和 `spctl --assess --type install`。先在隔离测试设备验证首次安装，再验证原版本升级、错误架构拒绝、断网、损坏包、升级中断及恢复。核对系统卷仅有一个受管应用、版本与源码相符，按 AC-25 实测登录、Keychain、云端任务延续、文件、通知与完整工作台。留存前一个健康版本、数据兼容性和恢复结果。两个架构的证据分别登记。
