# 临时构建方案：保留 Windows、macOS，发布 ad-hoc 签名的 macOS 自用包

**状态：已在 `dev` 工作区实施。** 使用入口见[发版下载与失败恢复](./release-ci.md)；实际 GitHub 发布和 Finder 安装按下文验收。

## 目标与边界

- GitHub Actions 暂时只构建 Windows 和 macOS 客户端安装包，两个平台均保留 x64 和 ARM64。暂停 Linux 桌面打包、Android APK 和 iOS 模拟器应用构建，不删除源码、构建入口或签名配置。
- 两个平台的安装包都可从 fork 的 GitHub Releases 下载。**Windows 走正式 Release 和原有自动更新；macOS 自用 DMG 单独发布为 Pre-release**，明确标注「ad-hoc 签名、未公证、仅手动安装」。用户把 DMG 内的 Tengen 拖进「应用程序」，之后可以直接打开，不依赖本地仓库、Bun 或开发服务器。
- macOS 自用包不使用 Developer ID，不送 Apple 公证，不进入自动更新渠道。公开 fork 的 Release 和 Actions Artifact 都不是私密分发渠道，不放凭据或个人配置。保留将来恢复正式 macOS 签名与公证的能力，不放宽现有发布校验。
- 暂停的是**客户端产物构建**，不是禁用所有 Ubuntu runner。保留质量门禁、独立单元测试、文档站与 IM 网关 CI。

## 一、构建与发布编排

| 入口（临时模式） | 构建 | 产物去向 |
| --- | --- | --- |
| `main` 分支匹配桌面版本的 `v*` tag，或正式 `stable` 发布 | Windows x64 / ARM64，macOS ARM64 / x64（ad-hoc） | 四条平台并行构建；任一平台构建并校验完成后立即单独推送安装包到正式 `v<版本>` GitHub Release（非 `main` 分支的 tag 跳过）；全部构建成功后才上线合并后的 Windows `latest.yml` |
| 手动运行 `desktop-release`，勾选 `artifacts_only` | Windows x64 / ARM64，macOS ARM64 / x64 | 只上传 Actions Artifacts，不创建 Release、不上传 R2、不发布更新清单 |
| 手动运行 `desktop-release`，勾选 `publish_macos_adhoc` | macOS ARM64 / x64 | 两个 DMG 验签通过后，一起上传到独立的 GitHub Pre-release；不设为 Latest、不上传 R2 或更新清单 |
| 原有 `test` 发布 | Windows x64 / ARM64 | 暂时只走 Windows 的 R2 测试渠道；不以 ad-hoc macOS 包替代 macOS 更新候选 |

1. **入口与开关。** 在 [desktop-release.yml](../../.github/workflows/desktop-release.yml#L3-L81) 增加 `artifacts_only` 和 `publish_macos_adhoc`，在[发布配置解析器](../../scripts/release/resolve-desktop-release-config.mjs#L87-L125)明确区分普通制品构建、Mac 自用发布和正式／测试发布。两个新增输入互斥，也不允许与显式 `stable` / `test` 同选；任一开启时都不受 `TENGEN_RELEASE_CHANNEL` 的发布配置覆盖，现有正式／测试发布分支保持关闭。Mac 自用发布只允许临时模式，并固定使用 GitHub。使用仓库变量 `TENGEN_CLIENT_BUILD_PROFILE` 控制临时范围：未设置或 `desktop-only` 为临时模式，显式 `full` 恢复原平台；拒绝未知值。
2. **矩阵先算好，再分配 runner。** [矩阵解析器](../../scripts/release/desktop-release-targets.mjs)复用四条 Windows/macOS 入口及原生架构 runner，按上表选择构建。Android 发布仅在 `full` 且满足原发布条件时运行。正式 macOS 校验保留在 `full`，不把 ad-hoc 当成签名缺失时的发布后备。
3. **Mac 自用发布与正式发布分开。** 增加 GitHub 发布任务，等两种架构的 DMG 构建及验签均成功后，仅从本次运行下载这两个 DMG 并发布。自用版本使用独立的 `macos-adhoc-<版本>-<run_id>` 标签，指向本次构建提交，不匹配正式发布的 `v*` 触发规则；用户不必预先打 tag。创建 Pre-release 时明确设为非 Latest，标题和说明标明适用架构及手动安装方式。不复用 [正式安装包发布脚本](../../scripts/release/publish-github-installers.mjs#L18-L50)的 `v<版本>` 标签或覆盖资产行为。发布任务使用 GitHub Actions 内置的 `GITHUB_TOKEN` 并声明 `contents: write`，不需要个人 Token、Apple 或 R2 凭据；如果 fork 配置了环境审批或标签规则，发布任务仍须满足这些规则。
4. **隔离产物和更新元数据。** Mac 自用 Release 只上传 `.dmg`，不上传 ZIP、blockmap 或 `latest-mac*.yml`，也不执行现有的 macOS 清单改名；自用 App 不应内置自动更新源，验收时核对其为手动更新模式。Windows 发布继续使用 [Windows 双架构合并脚本](../../apps/desktop/scripts/merge-windows-update-metadata.mjs)，临时模式只下载 Windows 相关 Artifacts，只上传合并后的 `latest.yml`，不用 `latest*.yml` 通配上传。保留 R2 路径时，把自动 promote 和手动操作默认范围都限定到 `windows`；[`desktop-promote` 的平台选择](../../.github/workflows/desktop-promote.yml)同样受构建范围控制。已发布的旧资产和清单不删除。
5. **暂停旁路客户端构建。** [desktop-packaged.yml](../../.github/workflows/desktop-packaged.yml#L45-L63) 临时跳过 Linux 打包 smoke，保留 Windows/macOS smoke 和 Ubuntu 上的打包合同检查。[kotlin.yml](../../.github/workflows/kotlin.yml) 跳过 Debug APK 打包与依赖测试 APK 的设备任务，保留 Android host 单测；[mobile-apple.yml](../../.github/workflows/mobile-apple.yml#L39-L50) 暂停 iOS 模拟器 App 构建，保留 TengenKit 单测和互操作检查。[desktop-upgrade-e2e.yml](../../.github/workflows/desktop-upgrade-e2e.yml#L26-L44) 的测试渠道升级验证临时保留 Windows；macOS 自用包另做实装验收，不用未公证包验证自动更新。

## 二、macOS：对 DMG 内的 App 做 ad-hoc 签名

- 在 [mac-signing-config.mjs](../../apps/desktop/scripts/mac-signing-config.mjs) 增加显式 `adhoc` 模式（临时模式的 macOS 自用构建传入 `TENGEN_MAC_SIGNING_MODE=adhoc`）；区分 `unsigned`、`adhoc` 和 `developer-id`，不再用一个布尔量同时表示“有签名”和“符合发布要求”。保留 Developer ID 跳过公证的本地选项；ad-hoc 与生产签名要求或 Apple 签名凭据冲突时应报错。自用任务不导入、不读取 Apple 签名 Secrets。
- 在 [prepare-pack.js](../../apps/desktop/scripts/prepare-pack.js#L763-L788) 对 `adhoc` 生成 `mac.identity: "-"`、`notarize: false`、`hardenedRuntime: false`；由 [electron-builder 26](https://www.electron.build/v26/docs/features/code-signing/code-signing-mac/) 在生成 DMG **前**签好 `.app` 和其中的代码，不对生成后的 DMG 做二次改写。保持 [生产签名校验](../../apps/desktop/scripts/desktop-build-environment.mjs#L236-L245) 对 Developer ID 和公证的要求。
- 自用 DMG 只放 Tengen 和「应用程序」快捷方式，不附带“修复已损坏”助手。用同一个判断控制[背景图、助手生成](../../apps/desktop/scripts/prepare-pack.js#L303-L325)和 [DMG 图标布局](../../apps/desktop/scripts/prepare-pack.js#L806-L829)，不要把“已 ad-hoc 签名”等同于“已公证”。GitHub 下载后的首次启动仍可能触发 Gatekeeper；仅在确认是自己构建的制品时按 [Apple 的说明](https://support.apple.com/zh-cn/102445)单独允许，不关闭全局保护。更新自用版时从 Pre-release 下载新版 DMG 并手动替换。

## 三、客户端检查更新与发布页

目标地址是 [deqiying/tengen 的 GitHub Releases](https://github.com/deqiying/tengen/releases)。自动更新源与浏览器打开的页面是两个不同入口，必须使用同一组构建期仓库坐标，不把 fork 地址硬编码进源码。

- **Windows 正式版**：「检查更新」保留应用内检查、下载和安装。沿用[发布工作流](../../.github/workflows/desktop-release.yml#L383-L406)以当前工作流所在仓库的 owner/repo 打包，确保 [GitHub provider](../../apps/desktop/scripts/resolve-update-publish-config.mjs#L21-L41)读取 `deqiying/tengen` 的正式 Release 和 `latest.yml`。不要把网页地址填进通用更新源 `TENGEN_UPDATE_URL`，也不要把 macOS Pre-release 当成 Windows 更新候选。
- **macOS ad-hoc 自用版**：应用内不检查、不下载更新。[设置更新入口](../../apps/desktop/src/renderer/shared/hooks/useUpdateCheckerModel.ts)显示「查看发布版本」，用浏览器打开 fork 的 Releases 列表。用户下载 Pre-release 的 DMG 手动更新。[自用打包配置](../../apps/desktop/scripts/mac-packaging-contract.mjs)禁用自动更新文件的生成，不使用 `TENGEN_UPDATE_PROVIDER=none`。
- **客户端内的发布页链接**：[更新对话框的「查看全部」](../../apps/desktop/src/renderer/shared/components/useUpdateRestartDialogModel.ts)与 macOS 手动入口复用由 `TENGEN_UPDATE_GITHUB_OWNER` / `TENGEN_UPDATE_GITHUB_REPO` 生成的发布页地址，未配置时仍指向上游。本地打 fork 包时按[打包说明](./build-modes.md)显式设置坐标。已经安装、仍指向上游的版本不会随着工作流变更自动换源，需手动安装一次 fork 构建。

## 四、实施顺序与验收

1. **先拆分发布范围，再接入新签名。** 更新发布配置解析与[工作流合同测试](../../scripts/quality/desktop-release-workflow.test.mjs)，覆盖两个手动开关互斥且不受发布变量覆盖、Mac 自用只选两个 macOS 架构、正式发布只选 Windows、临时跳过 APK / iOS / Linux 打包，以及 `full` 恢复原矩阵。覆盖两个 DMG 缺任何一个或验签失败都不发布、只上传 DMG、独立 tag 和非 Latest Pre-release，以及 Windows `latest.yml` 仍在双架构成功后才发布。
2. **验证签名配置与最终制品。** 在 [desktop-build-environment.test.mjs](../../apps/desktop/scripts/desktop-build-environment.test.mjs) 覆盖 ad-hoc 无凭据可构建、生产签名要求拒绝 ad-hoc、Developer ID 校验不退化。macOS runner 只读挂载最终 DMG，用 `codesign --verify --deep --strict --verbose=2` 验证其中的 `.app`，用 `codesign -dv --verbose=4` 确认是 ad-hoc，并核对主程序架构与矩阵一致；抽查 Electron helper 和随包运行时。不要把 `spctl` 接受或 `stapler` 公证通过设为自用包的验收目标。
3. **先跑不发布的 dev 构建，再验证上传。** 手动选择 `artifacts_only`，确认只有四条 Windows/macOS 安装包构建、无 APK / Linux 安装包、无新 Release 或 R2 上传。下载匹配架构的 DMG，在自己的 Mac 上拖入「应用程序」，从 Finder 或 Spotlight 打开、退出并再次启动，确认不需要仓库或 Bun。上传流程先用模拟或隔离测试目标验证；得到发布授权后才在 fork 上验收 Pre-release，确认两个架构可下载且正式 Release 的 Latest 和 Windows 更新清单不被这次 Mac 发布改动。
4. **验收客户端入口。** 核对 Windows 安装包中更新配置的 provider、owner、repo，并用隔离测试源验证检查、下载与安装；用组件或 Hook 测试验证「查看全部」和 macOS 自用版「查看发布版本」都打开 fork 的 Releases 页面，且 macOS 自用版不会发起自动更新请求。测试不依赖已上线的版本或真实发布。
5. **恢复与回退。** 先确认 macOS Developer ID、公证及 Android 签名配置齐备，再把模式改为 `full` 恢复原平台；也可回退实施提交。临时自用包不作为以后正式更新的基线。GitHub 的手动工作流入口须已存在于默认分支；若默认分支仍未包含新增输入，不要按旧表单猜测发布行为，先确认实际运行的是包含变更的工作流定义。

操作说明见[打包说明](./build-modes.md)和[发布流程](./release-ci.md)。本文不代表 Actions 构建、发布或 Finder 安装已验证。
