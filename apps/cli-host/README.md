# Tengen CLI

独立 CLI 包名为 `@tengen-agent/cli`，运行需要 Node.js 24 或更高版本。Desktop 另带同源 CLI 和 Go 启动器，使用 Electron 自带的 Node，不需要安装全局 CLI。独立 Agent 不要求运行 Desktop；GUI Action 和开发调试命令需要对应的宿主。

发行目标是 npm 官方公共仓库（`https://registry.npmjs.org/`），与插件 SDK 共用 `@tengen-agent` 组织。打包不会自动发布；可用 `npm install -g @tengen-agent/cli` 安装。

发布版本由 CLI Host 清单指定，独立于内部 Coding Agent 及 Desktop 应用版本。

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
