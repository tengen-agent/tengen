# Desktop 安装包瘦身方案：语音模型按需下载，Node.js / Python 本机优先

**状态：核心改造已落地，Windows x64 / ARM64 本地 ZIP 已产出，x64 打包版启动与更新源检查通过，尚未发布。** 决策记录见 [ADR-0164](../adr/0164-on-demand-speech-models.md)（语音模型按需安装）与 [ADR-0165](../adr/0165-local-first-node-python-runtimes.md)（Node.js / Python 本机优先）。实测体积、测试范围及剩余验收项见第 5 节。

## 1. 背景与目标

Desktop 改为面向开发者。安装包应包含可直接启动的 Tengen 和离线语音引擎，而不是为所有用户预装语音数据和开发解释器。没有 Node.js、Python 或语音模型时，应用仍能启动、进入会话并使用不依赖这些组件的功能；只有调用相应功能时才提示如何补齐。

v0.6.42 的 Windows 发布 ZIP 实测：x64 为 431.93 MiB、ARM64 为 299.55 MiB。x64 语音模型约 120 MiB（不含 Sherpa），Node.js / Python 归档约占 x64 77 MiB、ARM64 70 MiB。实施前按旧 ZIP 条目估算，新默认包约为 x64 235 MiB、ARM64 229 MiB；本地实测分别为 **236.03 MiB** 和 **230.82 MiB**。这些是 ZIP 数据，不代表 EXE、MSI 或差分更新的大小。

**范围：** Windows x64 语音模型分发、Desktop 各支持平台的 Node.js / Python 管理、相关打包和用户文档。不扩展语音平台，不改 Git 优先级、不改 SSH 远端运行时、不拆 Electron、`app.asar`、独立 CLI 或 OCR。本期使用上游直连，不建设镜像、代理或新下载服务。

## 2. 语音：保留引擎，模型由用户安装

### 2.1 构建与用户流程

- 将「编译语音能力」与「分发模型数据」解耦。Windows x64 默认仍包含 Sherpa-ONNX、识别宿主和麦克风入口，但 `build`、打包及默认发布 CI 不下载、不复制模型。保留 `TENGEN_SPEECH_INPUT_ENABLED=false` 的原语义：整个功能关闭，而不是切换下载模式。Windows ARM64、macOS 和 Linux 不增加入口或语音原生库。
- 未安装模型时，点麦克风打开「下载离线语音模型」提示，明确下载体积（当前约 160 MiB 原始文件）、用途及下载完成后可离线使用。确认后才联网，不申请麦克风权限、不开始录音。设置里可安装、查看进度、取消、重试或移除；删除时先结束录音并释放宿主。下载完成后由用户再次点击麦克风开始使用。
- 在不改变现有录音与转写状态的前提下，暴露独立的模型安装状态：未安装、下载中（已下载 / 总字节）、已就绪、失败；取消回到可安装或原来已就绪的状态。缺失或损坏应提示「下载」或「重新下载」，不再提示重装 Tengen。涉及 IPC、preload 类型和中英文文案同步更新。

### 2.2 来源、存储与完整性

- 沿用[模型清单](../../apps/desktop/src/main/speech-input/model-manifest.json)及已有四个文件，源为 [Hugging Face 上的 Sherpa-ONNX 中文 Zipformer 模型](https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30)。实施时将清单 URL 从 `resolve/main` 固定到对应上游 revision，并复核四个文件的长度、SHA-256 与模型许可或使用条款。不接受 Renderer 传入 URL 或文件路径。
- 主进程负责下载。同一模型只运行一个安装任务；流式写入安装目录旁的临时目录，限制每个文件大小，四个文件全部通过长度与 SHA-256 校验后再原子发布完整目录。失败、取消或进程意外退出不能把部分下载变为已安装；保留已有有效版本。首期失败后重新下载，不要求断点续传。
- 已安装模型按模型 ID 放在 Tengen 用户数据目录下（如 `~/.tengen/speech-models/<model-id>/`），不写应用目录或临时缓存。识别宿主仍在独立 Electron utility process 中加载模型；下载请求不携带麦克风数据，成功后识别过程不访问网络。
- **升级策略：** 新版不会自动复制旧安装包内的模型，也不会自动联网。旧版语音用户升级后首次使用需显式下载一次；以后应用升级复用同 ID、同校验清单的用户目录安装。模型变更时，只有匹配新版清单的模型才标为就绪，不静默用不兼容的权重。回退到旧版时，旧版按原规则读自身随包模型，不删除用户目录。

主要改动面：[构建和 staging](../../apps/desktop/scripts/prepare-pack.js)、[构建模型准备脚本](../../apps/desktop/scripts/fetch-speech-models.mjs)、[模型管理](../../apps/desktop/src/main/speech-input/model-manager.ts)、[识别服务](../../apps/desktop/src/main/speech-input/speech-input-service.ts)及输入栏、设置、IPC。现有模型准备脚本可保留为显式开发和实模型 smoke 的入口，不挂回默认打包链路。

## 3. Node.js / Python：复用 Git 的管理体验

### 3.1 发现与选择合同

| 条件 | 选择结果 |
| --- | --- |
| 检测到满足调用要求的本机环境 | 使用本机环境，显示来源、实际路径和版本；即使已有托管版也不优先用它。 |
| 本机没有可用候选，Tengen 用户目录有兼容版本 | 使用已安装的私有版；优先当前推荐版本，否则继续使用仍兼容的已安装版本。 |
| 两者都不可用 | 应用继续工作。设置显示「未检测到」或「版本不兼容」；依赖此运行时的功能给出解释和安装入口。 |

- 在 Tengen 注入 PATH 之前建立本机探测环境；Unix GUI 启动复用[已有登录 shell PATH 补全](../../apps/desktop/src/main/fix-path.ts)，Windows 处理 PATH 键大小写、命令 shim 和 Store 占位入口。排除 Tengen 自己的运行时和 shim 目录，以绝对路径限时探测可执行文件；探测结果不得把不存在或无法执行的候选当作可用。设置可主动重新检测。探测不阻塞首帧；首次需要解释器的受管操作等待有明确超时的探测结果，不用未验证的缓存代替选择。
- 选择器区分「解释器可运行」和「具备该功能所需工具」。例如现有 UI 设计引擎的 [Vite 锁定依赖](../../packages/plugins/presets/tengen-ui-design/engine/package-lock.json)要求 Node `^20.19.0 || >=22.12.0` 且安装依赖时需要 npm；仅运行 JS 的调用不强制要求 `npm`。Python 检查 `python3` / `python` 是否为可运行的 Python 3；需要装包、创建虚拟环境时再分别验证 `python -m pip` 和 `venv`。项目显式指定的解释器或已激活的虚拟环境不被 Tengen 私有版覆盖。
- 不增加解释器版本管理器或全局切换器。设置沿用「环境」页，显示本机检测结果、实际生效来源、Tengen 已安装版本，以及「重新检测」「为 Tengen 安装」「修复／卸载」等适用操作；识别不到时允许用户按自己熟悉的方式安装，重新检测即可。手动安装 Tengen 私有版不覆盖已兼容的本机版。

### 3.2 下载、安装与迁移

| 组件 | 首期下载源 | 落地位置 |
| --- | --- | --- |
| Node.js | `nodejs.org/dist` 对应版本、平台和架构的官方归档 | `~/.tengen/runtimes/node/<version>/` |
| Python | `astral-sh/python-build-standalone` 在 GitHub Releases 发布的 `install_only` 归档 | `~/.tengen/runtimes/python/<version>/` |

来源、推荐版本、平台文件名和 SHA-256 统一由[现有运行时清单](../../apps/desktop/src/main/runtimes/manifest.json)维护。初次切换不同时升级推荐版本（Node.js `22.22.2`、Python `3.13.12`）。复用现有归档安装边界，先核验清单哈希，再安全解包、验证目标可执行文件，最后原子提交；失败或取消保留旧的可用安装。不写系统 PATH、注册表、用户登录脚本、系统级包目录或用户的全局包管理配置。不同平台若无清单条目，设置只给检测和自行安装引导，不生成错误的安装选项。

默认包移除 Node/Python 的 vendor staging，应用启动不 seed、不下载、不自动升级。升级保留旧的私有安装、项目文件与登记信息：本机兼容版改为优先，旧私有版仍可作后备，不自动删除。旧托管 npm 包和 Python 包不迁移到系统环境；项目应继续用自己的锁文件、虚拟环境或显式依赖。如果准备卸载私有版，先说明它可能包含用户在该解释器下安装的包，只移除用户确认的 Tengen 私有目录。保留现有目标平台参数供 sidecar 或其他构建逻辑使用，不因为移除 vendor 而改变构建矩阵。

### 3.3 命令接线与权限边界

- 把探测、选择、安装和状态展示收敛到 [RuntimeManager](../../apps/desktop/src/main/runtimes/manager.ts) 与同一份解析结果。调整[插件命令启动器](../../apps/desktop/src/main/plugins/command-launcher.ts)和 [`host-node` 插件服务](../../apps/desktop/src/main/plugins/plugin-service-provider-service.ts)，不再自行偏向或硬性要求托管 Node。构造 Agent Shell、插件命令、MCP 等后续子进程环境时，从未注入托管项的基线重建，不在旧 PATH 上反复追加。对 Tengen 管理的逻辑命令，避免 `node/npm/npx` 或 `python/pip` 混用不同安装；选择私有后备时，不能让 PATH 中已判不兼容的同名命令先命中。
- 使用本机环境时尊重用户及项目的 registry、pip 配置和虚拟环境；不再向所有会话强推国内镜像。Tengen 自身安装资源包等内部操作若需要类似 `npm -g` 的语义，仍通过显式私有 prefix 落盘，不写系统目录。Windows 沙盒只允许项目或已经授权的 Tengen 私有写入目录，不给本机解释器目录、系统 `site-packages` 或全盘新增写权限。缺少 Python 包时引导使用项目虚拟环境，或选择 Tengen 私有安装。
- 重检或安装完成后，新的命令使用新结果。已经启动的终端、MCP 子进程、插件服务和 IM sidecar 不强行重启；需要时提示重启相应会话、服务或 Tengen。SSH 项目继续使用远端自己的环境，不把本地运行时或下载逻辑发往远端。Electron 自带 Node、独立 Tengen CLI 自带 Bun，不纳入外部运行时选择。

## 4. 实施顺序与验证

1. **语音下载与 UI。** 先拆分语音能力与模型分发，接主进程安装流程和 UI，再切换默认打包。用本地 HTTP 测试服务和小型校验夹具覆盖安装、进度、取消、失败、重试、重复请求、损坏文件和部分下载；Windows x64 实际产物验证「新装无模型 → 确认下载 → 重启或断网后仍能转写」。旧版升级验证模型不会被静默迁移或下载；不支持平台和关闭构建无入口、无语音二进制。
2. **运行时来源解析与调用方迁移。** 先让解析器同时支持本机和现有托管环境，不急着删 vendor；验证设置、Agent Shell、普通插件命令、`host-node`、stdio MCP 及 IM 继承的环境一致。覆盖「本机和私有版都存在 → 使用本机 → 本机卸载或变为不兼容 → 重新检测并使用私有版」、「缺失 → 显式安装 → 相关工具恢复」两条主流程。用 UI 设计或同层集成入口证明 `node` / `npm` 实际来自同一选择；在 Windows 验证 Python 项目虚拟环境路径和沙盒权限不扩大，在 macOS 验证从 Finder 启动能检测登录环境中的工具。
3. **关闭默认 vendor 分发与交付。** 正式打包前验证默认包中没有语音模型或 Python/Node 归档；Windows x64 仍保留语音引擎，ARM64 仍不含该引擎。用 Windows x64 / ARM64 及当前支持的 macOS 打包验证流程确认应用无外部解释器也能启动和进入会话，默认构建无需访问语音和解释器下载源；Linux 继续验证源级/目标打包合同，不借此恢复当前暂停的发布任务。对比同格式最终产物大小，并确认现有签名、安装与更新元数据流程不变。打包合同已由机械检查固定：`prepare-pack.js` 拒绝 `speech-models` / `vendor` extraResources，electron-builder `afterPack`（`apps/desktop/scripts/after-pack.mjs`）在每次打包时检查真实产物布局与 Sherpa 原生代码的平台归属，`verify:desktop:contracts` 静态检查默认打包脚本链路；这些检查不替代上述真实制品验证。

实施时按[质量门禁](../dev/quality-gates.md)执行变更 lint、定向测试、类型和打包合同检查（`bun run verify:desktop:contracts`）。测试必须覆盖设置真实交互、跨进程状态和实际打包布局；单元测试不替代最终制品核验。[现行运行时指南](../managed-runtimes.md)、Desktop [构建文档](./build-modes.md)与用户设置说明已同步更新；新决策及其与 [ADR-0011](../adr/0011-bundled-portable-runtimes-and-source-redirection.md)、[ADR-0070](../adr/0070-windows-local-streaming-speech-input.md) 的关系记录在 ADR-0164 与 ADR-0165；[Git 的既有合同](../adr/0134-git-detection-over-bundling.md)保持不变。语音与运行时改造分开合并和验收，任一部分需要回退时不连带另一部分，并保留用户已下载的私有数据。

## 5. 本地验证记录

- **语音：** 在隔离目录从固定的上游 revision 下载并校验四个模型文件；用 Electron 34.5.8 的 Windows x64 utility process 运行实际识别宿主，验证初始化、开始、静音帧处理和停止。不等同于真实麦克风转写、升级后重下或离线重启验证。
- **解释器：** 在隔离目录实装 Node.js `22.22.2` 和 Python `3.13.12`，运行随附 npm、成功创建 Python venv 并验证其独立 pip。检测完成后，Windows x64 的 Shell 环境和 stdio MCP 进程适配器均实测选中本机 Node；移除本机候选后，均命中私有 Node。该冒烟没有覆盖会话首条命令、MCP 握手、Windows 沙盒或 Finder 启动。
- **运行时接线边界：** 当前 Agent Shell、stdio MCP 依赖进程 PATH 在探测完成后更新，不在各自启动处独立等待探测；插件对常见 npm 目录有配套解析，但没有覆盖所有系统 npm shim，也没有通用的按调用探测 pip/venv 的机制。不能把 PATH 继承冒烟视为第 3 节所有选择合同均已验收。
- **打包与启动：** Desktop 类型检查、定向测试、打包合同及 136 项打包测试通过。Windows x64 / ARM64 本地 `dir` 和 `zip` 构建均通过 `afterPack`；最终 ZIP 的 CRC 与资源清单也通过，只有 x64 包含 Sherpa，两个包都不含模型或 vendor。x64 打包版在隔离用户目录、PATH 无 Node/Python 时可进入 New Session，探测完成后没有创建模型或解释器安装目录；启动、资源及本地更新源检查共 3 个 E2E spec、8 项通过。本地更新源检查不等同于实际下载并安装升级。
- **本地工具链处理：** Bun 1.3.14 冻结安装报 `fumadocs-ui@16.14.1` 链接 `ENOENT`；从与 lockfile 完整性匹配的归档补齐未完成的本地安装目录后，原样重跑冻结安装成功。Windows x64 主机跨编译 ARM64 CLI 时，Bun 自动解包同版本可执行文件失败；本地构建用官方 ARM64 Bun 二进制和 `--compile-executable-path` 续跑，未修改 CLI 脚本、依赖锁或系统设置。
- **尚待验收：** Windows ARM64 真机启动、macOS 打包和 Finder 环境、真实麦克风转写、安装器签名和实际升级流程。未发布本地制品。
