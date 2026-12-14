# npm 公开包发布

`@tengen-agent` 的八个包在此仓库维护。正式上传只走 [npm-release](../../.github/workflows/npm-release.yml)，不递归发布整个工作区，不创建 Desktop 标签。内部 CLI Host 保持 private，它的版本同时写入 [独立 npm 制品和桌面内置 CLI](../../apps/cli-host/scripts/compile-standalone.mjs)，不再跟随 Coding Agent 的版本。

## 准备

- 按 [白名单](../../scripts/release/npm-release.mjs) 确认要发布的包。只更新目标清单的稳定版本，检查 `workspace:^` 的实际打包结果。单包模式不连带发布上游；其直接依赖的候选版本必须已在公开 Registry 可用。联合发布选择 `all`。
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
3. [调度器](../../scripts/release/npm-scheduler.mjs) 在整批预检成功后立即上传无上游的包。根据归档中组织内的运行依赖、可选依赖、peer 以及脚手架生成项目所需的 SDK 和构建工具确定放行条件。每个包独立回读，只要上游全部通过版本、摘要和来源核验，就放行对应下游。不等待无关包，也不需要开发者电脑在线。
4. npm 受理不等于公开。每个包按 5、10、20、40、60 秒（封顶）退避读取，共享 15 分钟期限。作业摘要显示等待、上传、处理中、已验证或失败状态。冲突、身份或来源错误立即阻止后续上传；已发出的请求需完成回执记录。上传作业超时或失败时先核对摘要和 npm 状态，只在原运行页重跑失败作业，复用原归档。回执绑定运行、提交、版本和摘要，只能阻止重复上传，不能替代线上验证。若任务在保存回执前中断或上传结果不明，先核实官方状态，不要盲目重传。仅安装验证失败时重跑 `verify` 即可，不会再次触发上传。
5. npm 与桌面独立发布。公开依赖通过验证后，再更新独立插件锁文件并复验冻结安装；不要将本地制品地址提交到插件仓库。
