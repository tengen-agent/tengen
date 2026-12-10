# 发版下载与失败恢复

实现入口：[desktop-release.yml](../../.github/workflows/desktop-release.yml)。

## 默认构建范围与手动入口

仓库的 Actions Variable `TENGEN_CLIENT_BUILD_PROFILE` 不设置或设为 `desktop-only` 时，启用临时模式：

| 入口 | 构建平台 | 下载位置 |
| --- | --- | --- |
| `main` 分支匹配桌面版本的 `v*` tag，或手动 `channel=stable` | Windows x64 / ARM64 和 macOS ARM64 / x64（ad-hoc） | 四条平台并行构建；任一平台构建并校验完成后立即单独推送安装包到正式 `v<版本>` GitHub Release（不在 `main` 分支的 `v*` tag 自动跳过）；全部成功后才上线 Windows `latest.yml` |
| 手动勾选 `artifacts_only` | Windows x64 / ARM64 和 macOS ARM64 / x64 | 本次 Actions 运行的 Artifacts，不创建 Release |
| 手动勾选 `publish_macos_adhoc` | macOS ARM64 / x64 | 两个 DMG 验签成功后，发布到 `macos-adhoc-<版本>-<run_id>` 的 GitHub Pre-release，不设为 Latest |
| `test` | Windows x64 / ARM64 | R2 测试渠道 |

两个手动开关不可同时选择，开启其一时 `channel` 留 `default`，不会被仓库的发布通道变量覆盖。首次验收请选择 `artifacts_only`，确认产物无误后再运行发布入口。
Windows 正式发布到当前仓库时，手动选 `channel=stable`、`release_target=github`，不勾两个手动开关；正式发布前须定稿当前版本的双语发布说明。Windows GitHub 发布和 Mac 自用 GitHub Pre-release 都使用工作流自带的 `GITHUB_TOKEN`，不需要配置 Apple、Android 或 R2 Secrets。

Mac Pre-release 只包含两个 DMG；DMG 内的 App 已 ad-hoc 签名但未公证，不使用自动更新。安装后在设置选择「查看发布版本」，从当前构建仓库的 Releases 下载新版手动替换。
从 GitHub 下载的 DMG 首次安装仍可能被 Gatekeeper 拦下；确认是自己构建的文件后再按 [Apple 的说明](https://support.apple.com/zh-cn/102445)单独允许。
若发布任务在创建专用 tag 后失败，先检查该 tag 对应的 Release 或 draft 是否已存在。重跑同一运行不会覆盖已有 tag 或资产；需要另发时重新手动运行，使用新的运行 ID。

需要恢复 Linux、Android、iOS 及正式 macOS 构建时，先准备对应签名凭据，再到仓库 **Settings → Secrets and variables → Actions → Variables** 将 `TENGEN_CLIENT_BUILD_PROFILE` 设为 `full`。
临时模式保留 Android host 测试、TengenKit 与桌面互操作检查；不构建 APK 或 iOS 模拟器 App。详见[范围与验收](./temporary-desktop-build-plan.md)。

## 各平台构建完即发布安装包，全部成功后自动上线更新清单

正式和测试发布先执行 `prepare` → `quality`，再并行构建所选桌面平台；`full` 的非 test 正式发布同时构建 `android`。
本次所选的桌面平台全部成功后才上线更新清单；Android 独立发布，不参与这一门禁。每个桌面平台构建成功后在同一个任务里：

1. 校验更新清单与安装包（`verify-update-artifacts`，正式 `full` 模式下的 macOS 含签名与公证；`desktop-only` 下的 ad-hoc macOS 执行 `verify-mac-adhoc-dmg.mjs` 验签并命名）；Windows 的校验会真实安装一遍，发版跳过。
2. 上传 Actions 制品 `desktop-<platform>`（安装包、blockmap 与 `latest*.yml`，ad-hoc macOS 为验签后的 DMG，保留 30 天）。
3. R2 目标：Windows（以及 `full` 模式下的 macOS / Linux）安装包与 blockmap 上传到 `<prefix>/`（如 `desktop/stable/`），更新清单只上传到
   `<prefix>/pending/<版本>/`。安装包按版本命名、不会被已安装的客户端读到，所以可以先传。
4. 非 test 渠道：Windows 双架构与 macOS 双架构并行构建，第一个完成的平台创建 GitHub Release（正文取发布说明），其余平台各自构建完成后立即单独追加安装包（ad-hoc macOS 追加验签后的 DMG）；
   不上传 `latest*.yml`。

Release 页面会随各平台完成逐步补齐，刚创建时只有先完成的平台的安装包。

R2 目标在**所选桌面平台全部构建成功后**由 `promote` 任务自动调用 desktop-promote 上线清单，用户从这时开始收到新版本：

- 任一平台失败时 `promote` 跳过，线上清单保持旧版本；修好后在原运行里 **Re-run failed jobs**，
  失败的平台和 `promote` 会一起重跑。也可以先手动运行 desktop-promote，只上线已经成功的平台。
- 手动发版（`workflow_dispatch`）可取消勾选 `auto_promote`，构建完只暂存清单，之后再手动上线。
- 发布目标为 `github` 时没有 R2 暂存目录，也不经过 `promote`：各平台构建完成后先以 Pre-release 创建并追加安装包到 `v<版本>` Release（此时 `/releases/latest` 仍指向旧版，避免存量客户端 404）；随后 `publish-github-metadata` 合并已成功架构的清单并写入 `platforms` 字段，上传 `latest*.yml` 后再将 Release 转为正式 Latest。单一架构失败时，已成功的架构（如 Windows x64）可立即收到更新，未构建成功的架构客户端会依据 `platforms` 字段安全跳过；同时该任务会以失败状态收尾，修好失败平台后在原运行中 **Re-run failed jobs** 会一并重跑缺失平台与元数据合并，自动补齐完整清单。

### 从商业版（R2）迁移到开源版（GitHub）

构建内置的更新源固定为 GitHub Release，与发布目标无关（ADR-0156 后不再有读 R2 的商业版）。
仍读 R2 的旧商业版客户端需要一个过渡版本：把 `TENGEN_RELEASE_TARGET` 设为 `r2` 发布，
构建内置的是 GitHub 更新源，清单仍走 R2 的 pending → promote，老用户装上它之后更新就走 GitHub。
之后把 `TENGEN_RELEASE_TARGET` 改回 `github`。仍在 R2 旧版本的用户升级前，不要下线 R2 的 `latest*.yml`。

### 上线更新清单：desktop-promote

发版流程会自动调用它；需要手动上线（关闭了自动上线、只上线部分平台或重新上线）时，在 **Actions → desktop-promote → Run workflow** 填写：

| 输入 | 说明 |
| --- | --- |
| `version` | 要上线的版本，如 `0.5.60` |
| `channel` | `stable`、`test` 或 `default`（沿用仓库变量 `TENGEN_RELEASE_CHANNEL`），决定 R2 目录与更新地址，解析规则与发版相同 |
| `platforms` | 默认按构建范围选择：`desktop-only` 只允许 `windows`，`full` 默认 `windows,mac,linux`；未选择的平台保留旧清单 |
| `dry_run` | 只校验不发布，可先勾选跑一次看结果 |

[desktop-promote](../../.github/workflows/desktop-promote.yml) 依次：

1. 从 `<prefix>/pending/<版本>/` 取出所选平台的清单；macOS 必须两个架构都在，合并成 `latest-mac.yml`。
2. 核对每份清单的版本号，以及清单引用的每个安装包都已在 `<prefix>/`，且 sha512 与大小和上传时记录的一致。
3. 拒绝让线上清单降级（线上已是更高版本时失败）。
4. 上传到 `<prefix>/`，并通过公网地址复核清单与安装包可访问；CDN 有 60 秒缓存，复核会自动重试。
5. 非 test 渠道把同一份清单附到 `v<版本>` 的 GitHub Release。

有 R2 凭据时也可以在本地执行同一脚本：先设置 `TENGEN_R2_ACCOUNT_ID`、`TENGEN_R2_ACCESS_KEY_ID`、
`TENGEN_R2_SECRET_ACCESS_KEY`、`TENGEN_R2_BUCKET`、`TENGEN_R2_PREFIX`、`TENGEN_UPDATE_URL`，再运行
`bun run --cwd apps/desktop promote:updates:r2 -- --version <版本> [--platforms mac] [--dry-run]`。

发布目标为 `github` 的构建，清单由 `publish-github-metadata` 上传；它失败时在原运行里重跑失败的任务即可。

## 同期 Android APK

仅在 `full` 模式下，正式桌面发版（匹配桌面版本的 `v*` tag，或会发布的非 test 手动发版）才从同一提交构建 Android Release APK。
运行 Android host tests 后，核对 APK 的应用 ID、Release 构建类型及 Android 自己的版本名与版本代码，并使用 `apksigner` 验证签名。
只构建 `gradle.properties` 中 `tengenAndroidAbi=arm64-v8a` 指定的 64 位 ARM APK，
以 `Tengen-arm64-v8a.apk` 上传到同一个 GitHub Release，文件名不附桌面版本或 `android`。
APK 只包含 arm64-v8a 原生库，同时保留 30 天的 Actions 制品 `apk`。本地 Debug 构建保持原有通用 APK；
本地需复现发布构建时使用 `./gradlew --no-daemon -PtengenSplitApks=true :androidApp:assembleRelease`。
R2 桌面发布也会上传 APK 到 GitHub；APK 不进入桌面更新清单或 R2 安装包目录。test 渠道与不发布的手动构建不运行此任务。

### 首次配置固定签名

在 GitHub 的 `desktop-production` Environment 中配置以下 Secrets（也可使用同名仓库 Secrets）：

| Secret | 内容 |
| --- | --- |
| `TENGEN_ANDROID_KEYSTORE_BASE64` | 固定 JKS 密钥库文件的 Base64 内容 |
| `TENGEN_ANDROID_KEYSTORE_PASSWORD` | 密钥库密码 |
| `TENGEN_ANDROID_KEY_ALIAS` | 签名私钥的 alias |
| `TENGEN_ANDROID_KEY_PASSWORD` | 签名私钥密码 |

密钥只生成一次。例如使用 JDK 的 `keytool -genkeypair -storetype JKS -keyalg RSA -keysize 4096 -validity 10000 -alias tengen-android -keystore tengen-android.jks`，
按提示输入密码并生成密钥库；不要把文件或密码提交到仓库。配置 Secrets 后离线备份密钥库和密码，以后每次发版复用它们。
上传已有密钥之前检查这四个 Secrets，避免替换已经用于分发的签名。CI 不生成新密钥，也不回退到 debug 签名；缺少任一配置时 Android 任务直接失败。
密钥只在 runner 的临时目录解码，任务结束时删除，Gradle 的 Actions 缓存关闭，Actions 制品只含 APK。

Android 的 `versionName` 与 `versionCode` 独立维护在
[`gradle.properties`](../../apps/mobile/client-android/gradle.properties) 的 `tengenAndroidVersionName` 与 `tengenAndroidVersionCode` 中，
桌面发版不改写它们。发布新的 Android 应用版本时调整版本名并递增版本代码；代码为 1–2,100,000,000 的整数。
应用 ID 保持 `org.tengen.android`。先前安装的本地 Debug APK 使用另一把签名密钥，第一次换装正式包需要先卸载 Debug 版，
会清除手机本地的配对和缓存；此后的正式版本可直接覆盖升级。

Android 任务失败不影响已成功的桌面平台发布或桌面更新清单上线。补齐配置后在原运行中重跑失败任务即可，
同一桌面 Release 中的 APK 会覆盖同名附件；Android 也可能先完成并创建 Release，页面会随着桌面平台完成继续补齐。

## 哪一步失败，就重跑哪一步

通常在原来的 Actions 运行页面选择 **Re-run jobs → Re-run failed jobs**，不要为重试删除或重推 tag。
Mac Pre-release 若已创建专用 tag，按本文首节的说明处理。修复源码需要新提交和新的运行；重跑旧运行仍使用原来的提交和工作流定义。

| 失败位置 | 重跑时执行什么 |
| --- | --- |
| `quality` | 重新检查；通过后开始构建 |
| `build <platform>` | 重做该平台的构建与上传；已经成功的平台不重打 |
| `android` | 重跑 Android 测试、签名构建与 APK 上传；已成功的桌面平台不重打 |

构建矩阵关闭 fail-fast，一个平台失败不影响其他平台发布。重跑时 R2 上内容相同的安装包会跳过，
内容不同则拒绝覆盖；pending 清单与 GitHub Release 的同名文件直接覆盖。
单个平台内部的编译和各安装格式生成是一个构建任务，尚不支持单个安装格式续做。

发布流水线不单独跑平台验收（安装包实装、Windows 补充格式解包、packaged E2E）：
那一段要把未压缩的应用连同安装包一起存成 1 GB 以上的检查点再下载回来，
成本远高于它拦下的问题。packaged E2E 由 PR 上的 `desktop-packaged` 覆盖。

## 下载：不使用 Actions 缓存

发版流水线不恢复也不保存任何 Actions 缓存，每次直接从源头下载：

- Bun 包由共享安装 action 执行 `bun install --frozen-lockfile`；失败重试前会先清理残留的 `node_modules/.bun` 虚拟存储避免半成品包被静默跳过，首次失败保留本次已下载的缓存重新物化，连续失败再清理 Bun 下载缓存兜底。
- Electron 与 electron-builder 的工具由打包器按需下载。
- 内置 Node/Python 归档、OCR 与语音模型由 `prepare:desktop-pack` 在打包时下载；运行时归档下载后检查可读性，语音模型保留 SHA-256 校验。
- Go 工具链由 `actions/setup-go` 安装，关闭其内置的模块缓存。

曾经的下载缓存（ADR-0120）在 Windows 和 macOS 上得不偿失：约 700 MB 的 Bun 缓存下载只要几秒，
解压却要 2.5～4 分钟，而直接安装只需半分钟左右；默认分支预热还额外占用四种 runner。

Windows 命令沙盒不在本仓库编译：`tengen-agent/tengen-sandbox` 的 `tengen/windows-sandbox` 分支由
`tengen-windows-sandbox` 工作流测试、编译并在推送 `tengen-sandbox-v*` tag 时发布 Release。
[prepare-windows-sandbox](../../.github/actions/prepare-windows-sandbox/action.yml) 只下载固定 tag 的压缩包，
校验压缩包 SHA-256、manifest 中的源码提交与各二进制哈希，再运行能力探测。升级沙盒时先在
`tengen-agent/tengen-sandbox` 打新 tag，再同时更新 action 里的 tag、源码提交和压缩包 SHA-256。

正式 workspace 构建继续 `--force`，不启用 Turbo Remote Cache，不跨版本复用签名产物。

GitHub 说明：[重跑工作流](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)。
