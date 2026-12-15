# Tengen CLI

独立 CLI 包名为 `@tengen-agent/cli`，运行需要 Node.js 24 或更高版本。Desktop 另带同源 CLI 和 Go 启动器，使用 Electron 自带的 Node，不需要安装全局 CLI。独立 Agent 不要求运行 Desktop；GUI Action 和开发调试命令需要对应的宿主。

发行目标是 npm 官方公共仓库（`https://registry.npmjs.org/`），与插件 SDK 共用 `@tengen-agent` 组织。打包不会自动发布；可用 `npm install -g @tengen-agent/cli` 安装。

发布版本由 CLI Host 清单指定，独立于内部 Coding Agent 及 Desktop 应用版本。

## 模型网络

独立 CLI 和 Desktop 自带 CLI 默认使用 Node 传输，读取启动时的 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`（也支持小写），不读取桌面设置或浏览器 PAC。应用代理和环境代理仅支持 HTTP/HTTPS。本机和已识别的局域网地址直连。使用企业 CA 时，应按 Node 的证书信任机制配置，不要关闭证书校验。

由 Desktop 启动的 IM 使用启动时的代理配置。Windows 纯 Node 入口从侧车进程继承代理地址和无凭据的供应商排除快照，Electron RPC 则由桌面宿主装配。改变代理配置后应重启 IM 桥接以刷新已运行的子进程。详见[模型网络 ADR](../../docs/adr/model-network-runtime.md)。

## 普通 RPC 子代理

普通 RPC 会话通过 `subagent_master` 查询可用职责、派发和追加任务、查看状态、停止任务或读取结果。CLI 从当前 Agent 配置目录的 `subagents.json` 只读加载内置职责覆盖、用户自定义职责、并发上限与排队上限（`maxQueued` 默认 8，0 表示禁止新增排队任务）。`capacity` 可查询实时空位，超出容量的批次会整体返回 `QUEUE_FULL`。CLI 不扫描外部职责目录，也不加载桌面插件贡献的职责。文件不存在时使用内置默认值；内容损坏、版本不兼容或读取失败时，需要修复配置才能按该配置派发，CLI 不会覆盖原文件。IM 和 print 模式不启用这一入口；`--no-tools` 或不包含子代理工具的显式 `--tools` 名单也会禁用委派。

## 本地打包与安装

在仓库根目录使用项目固定的 Node 和 pnpm 工具链：

```bash
pnpm install --frozen-lockfile
pnpm --filter @tengen/cli-host run pack:npm
```

生成的 tarball 位于 `apps/cli-host/`，没有执行发布。将以下 `<version>` 换成上一步输出的实际版本，在独立目录中安装测试：

```bash
npm install /path/to/tengen-agent-cli-<version>.tgz
npx --no-install tengen --help
npx --no-install tengen agent --help
```

仅生成发行目录可使用 `pnpm --filter @tengen/cli-host run build:npm`。不要直接发布内部 `@tengen/cli-host` 工作区；独立包已聚合内部依赖，含 HTML 模板、主题、Photon 模块及相邻 WASM。不要单独复制入口文件。

## 制品验证

```bash
pnpm run verify:runtime-contract
pnpm run verify:artifact:installed
```

第二项会将真实 npm tarball 离线安装到仓库外的临时目录，再运行 RPC、恢复、取消和扩展合同。Desktop 使用同一编译器的单入口模式保留固定的资源布局。

## 内部工作区 `@tengen/cli-host`

CLI and process composition roots around `@tengen/coding-agent`.

## What It Owns

- process entrypoint for the CLI app
- the `tengen`, `tengen-agent`, and `tengen-agent-rpc` executable entrypoints
- host-profile selection for Print, RPC, and IM RPC execution
- dedicated JSONL RPC sidecar entrypoint
- Node RPC Client and child-process lifecycle
- argument handoff into `coding-agent`

## Runtime Entry

All Agent commands use the single production runtime. IM capabilities are enabled by the host profile rather than a runtime selector:

```text
tengen-agent-rpc --mode rpc \
  --enable-host-bridge \
  --scenario im-claw \
  --session-dir <conversation-directory>
```

The dedicated RPC entry keeps stdout reserved for JSONL protocol frames; startup diagnostics use stderr. Historical
session files remain readable through the explicit pre-open import boundary, but they do not select a different runtime.

## What It Does Not Own

- agent behavior
- model/provider logic
- terminal UI primitives
- RPC wire semantics, validation, and command dispatch

## Who Depends On It

- shell users and packaging targets that want a dedicated CLI package
