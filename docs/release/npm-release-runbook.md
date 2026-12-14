# npm 公开包发布

`@tengen-agent` 的八个包在此仓库维护。正式上传只走 [npm-release](../../.github/workflows/npm-release.yml)，不递归发布整个工作区，不创建 Desktop 标签。内部 CLI Host 保持 private，它的版本同时写入 [独立 npm 制品和桌面内置 CLI](../../apps/cli-host/scripts/compile-standalone.mjs)，不再跟随 Coding Agent 的版本。

## 准备

- 按 [白名单与依赖顺序](../../scripts/release/npm-release.mjs) 确认要发布的包。只更新目标清单的稳定版本，检查 `workspace:^` 的实际打包结果。单包发布时，其所需的其他包必须已经在公开 Registry 可用；需要联合发布时选择 `all`，确保每个目标都有未使用的版本。
- `pnpm install --frozen-lockfile`，运行质量门禁和变更测试；公共插件合同变更同步 SDK 手册及脚手架。按下列命令检查所有包。仅需本地 CLI 归档时用 `pnpm run release:cli:pack`，该命令不会提交、打标签或上传。

```bash
pnpm exec turbo run build --filter=@tengen/cli-host --filter=@tengen-agent/plugin-cli --filter=@tengen-agent/plugin-vite --filter=@tengen-agent/plugin-sdk --filter=@tengen-agent/capability-sdk
pnpm run npm:prepare
pnpm run npm:smoke
```

- 仅使用 GitHub 托管的 Runner。`npm-production` 的部署规则仅允许 `main` 分支。各包的 npm Trusted Publisher 应为 `tengen-agent/tengen`、`npm-release.yml`、`npm-production`，允许直接发布。不要设置长期 npm 令牌。新关系须在两天内首次成功发布，过期则由维护者检查并重新配置，不绕过保护。参阅 [npm 官方文档](https://docs.npmjs.com/trusted-publishers/)。

## 正式流程

1. 将审核通过的提交合入 `main`，确认提交 ID 和目标版本。在 Actions → npm-release 选择 `main`、指定短包名或 `all`，先保留 `dry_run=true`。验证全部候选包的命令、插件脚手架及真实归档；模拟不上传 npm。
2. 在相同提交上以 `dry_run=false` 启动正式任务。正式运行会重新构建并验证自己的制品；只有 `publish` 作业有 OIDC 权限，它按同一轮构建的清单和摘要上传，不再构建。`verify` 独立查询版本、latest、SHA-512、SLSA 声明的源仓库、提交和工作流，再从公开仓库隔离安装。
3. 部分完成时，优先在原运行页 **只重跑失败作业**，保持原提交和同批归档不变。不要重建后覆盖同一版本、撤销已发布包或用桌面发版标签重试。已存在版本只有摘要和来源都吻合才能复用。遇到冲突、权限过期、Registry 错误或来源不符时停止，核实已公开版本和剩余依赖；内容有变化必须选择新版本。
4. npm 与桌面独立发布。公开依赖通过验证后，再更新独立插件锁文件并复验冻结安装；不要将本地制品地址提交到插件仓库。
