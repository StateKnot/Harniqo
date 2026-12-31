# Windows x64 桌面发行

M8-01 开发中。目标为 [Windows 11 25H2 x64](https://learn.microsoft.com/en-us/windows/release-health/windows11-release-information)。安装包使用固定标识 `StateKnot.Harniqo` 和应用 ID `Harniqo`，由 Windows 管理开始菜单入口、按用户安装、更新与卸载。安装后运行桌面程序，保持 Electron 渲染进程沙箱。包清单按[桌面应用 MSIX 清单要求](https://learn.microsoft.com/en-us/windows/msix/desktop/desktop-to-uwp-manual-conversion)声明经典桌面执行能力。原生 Windows Server 构建只用于开发检查。

## 构建环境

在受控的原生 x64 Windows 主机上使用受信的干净提交。准备 PowerShell 7、Windows SDK 10.0.26100.0 的 x64 工具、Node.js 24.22.1 和 pnpm 11.5.2。清空未核准的 Electron 下载覆盖变量。先核对锁文件、下载源、版本和磁盘空间。桌面三段版本 `a.b.c` 对应包版本 `a.b.c.0`，升级时递增应用版本。

```powershell
Get-PSDrive -PSProvider FileSystem
pnpm install --frozen-lockfile
pnpm --filter @harniqo/desktop typecheck
node --test apps/desktop/scripts/test-windows-release.mjs
node apps/desktop/scripts/windows-release.mjs --check
```

开发入口在临时目录使用一次性、不受信任的身份。结束后移除测试签名材料和包，不导入系统信任库，不安装或发布。也可在 [Desktop native build](../../.github/workflows/desktop.yml) 手动运行时单独勾选 Windows MSIX 检查。公共工作流没有发行凭据。

## 正式构建

先按[桌面更新与恢复](DESKTOP-UPDATES.md)设置 `HARNIQO_UPDATE_CONFIG`，使用批准的渠道公开配置。发行后将受信构建回执和安装包交给独立签名环境。

只在批准的发行环境执行。构建账号通过当前用户的个人证书库使用可签名的代码签名证书。由发行负责人事先核准证书 DER 的 SHA-256 指纹、证书完整 Subject 和 HTTPS 时间戳地址，分别传入下列参数。证书私钥由系统签名提供程序保管。避免从待验证的包或清单反向选定受信身份。

```powershell
node apps/desktop/scripts/windows-release.mjs --certificate $CertificateSha256 --publisher $Publisher --timestamp $TimestampUrl
```

[打包入口](../../apps/desktop/scripts/windows-release.mjs)在独立目录重新编译并检查应用内构建信息。[Windows 脚本](../../apps/desktop/scripts/windows-msix.ps1)先核对 PE 架构和产品版本，再签名可执行文件，用 [MakeAppx](https://learn.microsoft.com/en-us/windows/msix/package/create-app-package-with-makeappx-tool) 生成 MSIX 并签名安装包。按 [SignTool 签名要求](https://learn.microsoft.com/en-us/windows/msix/package/sign-app-package-using-signtool)使用 SHA-256，证书库选择器只用于定位已核准的证书。正式包必须验证信任链、时间戳、发布者及证书指纹。解包复查程序、清单和所有打包输入文件，逐一核对字节摘要。

通过后在 `apps/desktop/artifacts/windows/<版本>/x64/` 输出 MSIX、`receipt.json` 和解包核对后的[四份分发材料](../compliance/DEPENDENCIES.md#m8-04-桌面发行材料)。原始回执留在受限发行目录。签名失败、清单不一致或解包后内容变化时停止发布。不要重新签名来源不明的临时产物。

## 安装、升级与卸载验收

1. 在隔离的 Windows 11 25H2 x64 桌面以普通用户打开已批准的 MSIX。先核对独立的发布摘要、发布者和签名，确认安装策略允许受信的企业应用。缺少信任或发行授权时停止，禁止导入临时测试证书。
2. 通过开始菜单打开 Harniqo，确认显示 Windows · MSIX，核对版本和源码。执行 [AC-25](../planning/ACCEPTANCE.md)，覆盖账号凭据、持续对话、审批、文件、比较、批测、通知、断网与重开。
3. 升级前记录当前包全名、版本、发布者、设置备份与在途任务。使用同一包名、同一发布者的高版本，核对单一启动入口、登录态与云端任务延续。分别演练签名不符、包损坏及升级中断，确认拒绝异常包且可重新启动健康版本。若需恢复旧代码，优先用更高版本重新发行经过验证的兼容修复，核对本地数据兼容后再切换。
4. 通过系统设置的“应用 → 已安装的应用 → Harniqo → 卸载”移除。卸载前先退出账号并备份需保留的本地数据。用 `Get-AppxPackage -Name StateKnot.Harniqo` 核对当前用户的包登记已移除，确认开始菜单入口消失，云端历史与独立下载的文件按各自策略保留。保留首次安装、升级、恢复与卸载的分步证据。
