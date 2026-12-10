# Node.js / Python 运行时 — 本机优先与 Tengen 私有版

> 现行实现/运维指南。**为什么这么设计**见 [ADR-0165](./adr/0165-local-first-node-python-runtimes.md)（取代 [ADR-0011](./adr/0011-bundled-portable-runtimes-and-source-redirection.md) 中「随包内置 + 托管版永远优先 + 全局镜像注入」的部分）；Git 的既有合同见 [ADR-0134](./adr/0134-git-detection-over-bundling.md)，保持不变。落地计划与验收条件见 [安装包瘦身方案](./desktop/on-demand-voice-and-local-runtimes-plan.md)。

## 1. 合同摘要

- **安装包不带 Node.js / Python。** 默认包没有 `Resources/vendor/`；应用启动不 seed、不下载、不自动升级解释器。没有解释器时 Tengen 照常启动、进入会话，只有依赖它的功能给出解释与安装入口。
- **本机兼容版优先。** 检测到满足调用要求的本机解释器就用它，即使 Tengen 私有版也存在。
- **私有版是后备。** 本机没有可用候选时，使用 Tengen 用户目录中仍兼容的私有版：优先当前推荐版本，否则继续使用已安装的兼容版本。升级不删除旧私有版、项目文件或登记信息。
- **都没有时不阻塞。** 「设置 → 应用环境」显示「未检测到」或「版本不兼容」，提供「重新检测」「为 Tengen 安装」「修复 / 卸载」。
- **不改全局环境。** 不写系统 PATH、注册表、用户登录脚本、系统级包目录、全局 npm 前缀或 pip 配置；只影响 Tengen 启动的子进程。
- **新结果只作用于新进程。** 重新检测或安装完成后，新启动的命令使用新结果；已经启动的终端、MCP 子进程、插件服务和 IM sidecar 不强行重启，需要时提示用户重启相应会话、服务或 Tengen。
- **SSH 项目** 使用远端自己的环境；Electron 自带 Node 与独立 Tengen CLI 自带的 Bun 不参与外部运行时选择。

## 2. 选择规则

| 条件 | 选择结果 |
| --- | --- |
| 检测到满足调用要求的本机环境 | 使用本机环境，显示来源、实际路径和版本 |
| 本机没有可用候选，Tengen 用户目录有兼容版本 | 使用私有版；优先推荐版本，否则继续使用仍兼容的已安装版本 |
| 两者都不可用 | 应用继续工作；设置与依赖功能给出解释和安装入口 |

- 探测在 Tengen 注入任何私有路径之前的 PATH 基线上进行，排除 Tengen 自己的运行时与 shim 目录，以绝对路径限时执行；不存在或无法执行的候选不算可用。macOS / Linux 图形启动复用登录 shell 的 PATH 补全，Windows 处理 PATH 键大小写、命令 shim 与 Store 占位入口。
- 「解释器可运行」与「具备功能所需工具」分开判断：例如 UI 设计引擎安装依赖需要 Node `^20.19.0 || >=22.12.0` 和 `npm`；仅运行 JS 的调用不强制要求 `npm`。Python 需要是可运行的 Python 3，装包或建虚拟环境时再分别验证 `pip` 与 `venv`。
- 项目显式指定的解释器或已激活的虚拟环境不被私有版覆盖。使用本机环境时尊重用户与项目的 npm registry、pip 配置和虚拟环境，不统一注入镜像源。
- Tengen 管理的同一逻辑命令（`node` / `npm` / `npx`，`python` / `pip`）来自同一次选择，不混用不同安装。

## 3. 私有版的来源与安装

| 组件 | 下载源 | 落地位置 |
| --- | --- | --- |
| Node.js | 官方 `https://nodejs.org/dist/` 对应版本、平台与架构的归档 | `~/.tengen/runtimes/node/<version>/` |
| Python | GitHub 上 `astral-sh/python-build-standalone` 发布的 `install_only` 归档 | `~/.tengen/runtimes/python/<version>/` |

- 推荐版本、平台文件名、来源与校验信息统一维护在 [`apps/desktop/src/main/runtimes/manifest.json`](../apps/desktop/src/main/runtimes/manifest.json)。本次切换不同时升级推荐版本（Node.js `22.22.2`、Python `3.13.12`）。
- 安装流程：按清单核验 → 安全解包 → 验证目标可执行文件 → 原子提交。失败或取消保留原来可用的安装。
- 清单中没有当前平台条目时，设置只提供检测和自行安装引导，不生成错误的安装选项。
- 卸载只删除用户确认的 Tengen 私有目录；确认文案说明其中可能包含用户在该解释器下安装的包。旧私有版中的 npm / pip 包不迁移到系统环境，项目应继续使用自己的锁文件、虚拟环境或显式依赖。
- Tengen 自身需要类似 `npm -g` 的内部操作时，通过显式的私有 prefix 落盘，不写系统目录。Windows 沙箱只放行项目与已授权的 Tengen 私有写入目录，不为本机解释器目录或系统 `site-packages` 增加写权限。

## 4. 关键文件

```
apps/desktop/
├── src/main/runtimes/
│   ├── manifest.json     # 推荐版本 + 各平台字面量文件名 + 来源（单一事实源）
│   └── manager.ts        # RuntimeManager：探测、选择、安装、状态与子进程环境
├── src/main/plugins/     # 插件命令与 host-node 服务按同一选择结果启动
├── src/renderer/domains/settings/            # 「应用环境」设置页
└── scripts/
    ├── prepare-pack.js                # 不再 stage vendor；拒绝 vendor extraResources
    ├── packaged-resource-contract.mjs # 默认包资源合同（vendor / speech-models 禁入）
    └── after-pack.mjs                 # electron-builder afterPack 产物检查
```

## 5. 打包合同

- `prepare-pack.js` 不下载、不解包、不复制 Node.js / Python；写 electron-builder 配置前调用 `assertDefaultPackageExtraResources`，登记 `vendor`（或 `speech-models`）即失败。
- electron-builder `afterPack` 检查真实产物，`Resources/vendor/` 存在即失败（三平台通用，在 Windows 版本目录重排之前执行）。
- `bun run verify:desktop:contracts` 静态检查 `build` / `dist` / `package` / `pack` 链路不运行 vendor 准备脚本。
- `TENGEN_VENDOR_PLATFORM` 保留为目标平台标签，继续供 CLI、IM gateway、原生依赖与语音能力的目标解析使用，不改变构建矩阵；`TENGEN_SKIP_VENDOR` 已无作用。
- macOS 不再需要为内置解释器逐个签名公证；签名只覆盖应用自身、helper 与 sidecar。

## 6. 升级与回退

- 从内置 vendor 的旧版升级：已解压到 `~/.tengen/runtimes/` 的私有版与登记信息保留，作为后备继续可用；本机兼容版改为优先。
- 回退到旧版：旧版按自己的规则读取随包 vendor，不删除用户目录中的私有版。
- 升级推荐版本：改 `manifest.json` 的版本号、平台文件名与校验信息后随应用发版；用户在设置中安装或修复时获得新版本，不自动升级。

## 7. 排障

- 看实际生效来源：「设置 → 应用环境」显示来源（本机 / Tengen 私有）、路径和版本；改动后点「重新检测」。
- 在 Tengen 会话中让 Agent 执行 `which node && node --version && which python3 && python3 --version`（Windows 用 `where`），确认与设置页一致。
- 查私有版：`ls ~/.tengen/runtimes` 与 `cat ~/.tengen/runtimes/.cache/registry.json`。
- 安装后旧终端或 MCP 仍用旧环境属于预期，重启对应会话、服务或 Tengen。
- 确认安装包没有内置解释器：`ls "<App>/Contents/Resources"`（Windows 为 `versions\<版本>\resources`）中不应出现 `vendor`。
