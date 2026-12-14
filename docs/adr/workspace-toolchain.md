# 以 pnpm 管理工作区，分离应用构建和质量门禁

状态：采用

## 背景

原来的开发环境由 Bun 同时安装依赖、调度脚本、构建部分制品。只替换安装命令会让锁文件影响分析、Windows 子进程和 CI 继续依赖旧运行时。各个插件分别锁定 React 也会增加联邦加载两份运行时的风险。

## 决策

- [根清单](../../package.json) 固定 Node.js 和 pnpm，和 [mise](../../mise.toml) 同步。[pnpm 工作区](../../pnpm-workspace.yaml) 是包列表、共享版本和安装脚本审批的事实来源。使用隔离布局；内部依赖通过 `workspace:` 显式链接，React 和 React DOM 的内部版本由 catalog 统一，公开 SDK 仍以 peer 范围描述兼容性。
- Turborepo 根据包依赖编排构建。Vite+ 提供 Vite 8、Rolldown 和 Vitest 5；使用同一 Vite 核心别名和匹配的 Vitest 版本。Biome 负责格式和 lint，[统一 Node 入口](../../scripts/quality/run-vitest.mjs)负责测试进程。`vp check` 和 `vp test` 不替代仓库质量门禁。
- [锁文件影响分析](../../scripts/quality/lockfile-impact.mjs)读取 pnpm 的项目文档，区分可选的 boot 文档、直接依赖和带 peer 信息的传递依赖。跨迁移基线可读取历史 Bun 锁文件，不执行 Bun。无法可靠解析时失败，不默认为无影响。
- Desktop 使用 pnpm 安装开发依赖，但交给 electron-builder 的是已经按目标架构裁剪的独立实体目录。只在 [builder 子进程](../../apps/desktop/scripts/run-electron-builder.js) 去除调用方的包管理器探测变量，防止收集器回到工作区并带入其他架构的原生库。保留打包后的资源检查。
- [Remote Relay](../../apps/remote-relay/README.md) 的 Workers 工具链独立安装。用户项目可继续使用各自的包管理器，设计引擎的独立 npm 安装也不受影响。 的 Workers 工具链独立安装。用户项目可继续使用各自的包管理器，设计引擎的独立 npm 安装也不受影响。

## 备选方案和后果

没有把全部命令交给 Vite+，因为它仍需底层包管理器，而仓库已有构建缓存、依赖边界、按影响选测和制品合同。全局提升依赖虽然可以隐藏未声明的包，但会让测试与发布环境解析出不同的依赖树。新依赖需在实际使用的包中声明；安装脚本须逐项审批，CI 使用冻结锁文件。
