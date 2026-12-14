# CLI 共用 Node ESM 构建，分别通过 npm 和 Desktop 交付

状态：采用

## 背景

独立 CLI 原先编译为带 JavaScript 运行时的原生程序，而桌面应用已经能复用 Electron 的 Node。两套运行时重复占用空间，还需要分别维护签名、资源路径和升级流程。另一方面，桌面内部 RPC 不能依赖用户是否安装全局命令或当前 `PATH` 的顺序。

## 决策

- [CLI Host](../../apps/cli-host/package.json) 是内部应用入口，不直接发布。统一[构建脚本](../../apps/cli-host/scripts/compile-standalone.mjs)使用 tsdown 输出面向 Node 24 的 ESM，打包内部实现、写入包元数据，并在入口旁放置 Photon WASM。两个渠道可采用不同的分块方式，不要求产物字节相同。
- 独立发行包为 `@tengen-agent/cli`。在根目录用 `pnpm -C apps/cli-host run build:npm` 生成发行目录，或用 `pnpm -C apps/cli-host run pack:npm` 在本地创建 npm 压缩包。两者均不发布。独立 CLI 使用用户的 Node.js；调用 GUI 能力仍需要桌面宿主。
- [Desktop 打包](../../apps/desktop/scripts/prepare-pack.js)从当前源码构建内置命令和 RPC 入口，不从 npm 下载 CLI。保留 Go 启动器，通过 `ELECTRON_RUN_AS_NODE=1` 运行安装包里的 CLI。桌面应用和内置命令一起升级，不覆盖用户的全局 npm 安装。
- `pnpm run verify:runtime-contract` 检查宿主和协议行为；`pnpm run verify:artifact:installed` 通过[隔离安装测试](../../apps/cli-host/test/installed-artifact-runtime.test.ts)验证实际制品能在开发树外运行。RPC 的标准输出只承载协议帧，诊断信息走标准错误。

## 备选方案和后果

只依赖全局 npm 包会让桌面应用受系统 PATH 和不匹配的 RPC 版本影响。另行构建自带运行时的独立可执行文件则需要不同的构建工具链。本次不再发行这种独立二进制；未安装 Desktop 的用户需要兼容的 Node.js 才能运行 npm 版。桌面版仍然无需单独安装 Node.js 或 CLI。
