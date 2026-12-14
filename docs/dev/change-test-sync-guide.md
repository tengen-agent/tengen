# 功能变更、重构与测试同步规范

本规范用于在日常开发、功能迭代与代码重构中**提前对齐 `quality` CI 门禁要求**，避免代码已实现却因漏改测试、遗漏显式测试映射、缺少包级测试入口或跨平台差异导致 `quality` 流水线失败。

底层门禁机制与脚本清单见 [质量门禁（Quality Gates）](./quality-gates.md)；测试设计与分层方法见 [`.agents/skills/tengen-testing/SKILL.md`](../../.agents/skills/tengen-testing/SKILL.md)。

---

## 为什么 `quality` 流水线会拦下变更

[`.github/workflows/quality.yml`](../../.github/workflows/quality.yml) 在每次向 `dev` 推送以及每个 PR 时运行两类任务：

1. **`check + quality tests`**（Ubuntu）：`pnpm run check:full`、`pnpm run test:quality`、`pnpm run verify:runtime-contract`、`pnpm run verify:artifact:installed`。
2. **`affected unit tests`**（**Ubuntu + Windows 双平台并行，`fail-fast: true`**）：执行 `pnpm run test:changed --base <base>`。

`test:changed` 与 `test:impact` 故意**不提供整包或全仓回退**——只要改动文件无法可靠映射到可执行的定向测试，选测阶段或 Vitest `related` 阶段就会直接以非零退出码失败。因此，**“把代码改对”与“让变更能被 `test:changed` 正确选测并跑绿”是同一件任务的组成部分**，不能留到推送后靠 CI 试错。

---

## 五类高发失败场景与强制同步动作

在编写代码、重构或删除文件时，只要命中以下任意一条，必须在同一次提交内完成对应动作：

| 场景 | `quality` 为什么会失败 | 必须完成的同步动作 |
| --- | --- | --- |
| **1. 删除、合并或迁出源码/测试文件** | `scripts/quality/test-impact.mjs` 会对未登记映射的已删除 workspace 文件报 `<file> was deleted; add an explicit regression test or mapping` | 确认替代实现已有回归测试，并在 [`scripts/quality/test-impact.mjs`](../../scripts/quality/test-impact.mjs) 的 `EXPLICIT_SOURCE_TESTS` 中将被删除路径映射到覆盖该行为的新测试；同时补充或更新 [`scripts/quality/quality-gates.test.mjs`](../../scripts/quality/quality-gates.test.mjs) |
| **2. 修改跨包共享视图或纯类型合同**（如 `packages/theme-ui`、`packages/ui`、`contracts.ts`） | Vitest `related` 只在**当前包内**追依赖图；若该视图的测试写在 `apps/desktop` 等宿主包中，原包执行 `vitest related --passWithNoTests=false` 会报 `No affected test files found` | 优先在当前包补充组件/单元测试；若行为由宿主组件测试以公开入口真实覆盖，则在 `EXPLICIT_SOURCE_TESTS` 中登记窄范围的宿主测试映射 |
| **3. 修改或新增缺少定向测试入口的 workspace 包** | `test:changed` 要求被触及的源码所在包在 `package.json#scripts.test` 中声明统一 Vitest 入口，否则直接报 `<pkg> has no targeted test entry point` | 在该包 `package.json` 补齐 `"test": "node <相对路径>/scripts/quality/run-vitest.mjs --run"`（禁止裸 `vitest` 或 `pnpm exec vitest`），并确保包内相关测试实际跑通 |
| **4. 变更既有行为、输出格式或公开合同** | 上游改动会令同包或下游包的旧断言失效（尤其是长期未触达的包） | 同步更新或补充回归测试，并运行 `test:impact` / `test:changed` 确认所有关联测试在本地通过，而不是只跑自己新建的单测文件 |
| **5. 涉及路径、子进程、Shell 或环境变量** | `affected unit tests` 同时在 `ubuntu-latest` 和 `windows-latest` 运行且 `fail-fast: true`，任一平台失败都会取消整组任务 | 避免假设 POSIX 路径或 `/bin/sh` 始终存在；Windows 盘符路径（如 `C:\...`）不得直接交给 POSIX `path.isAbsolute`/`path.resolve` 误判为相对路径；SSH 回环测试统一复用 `@tengen/ssh-transport/testing` 的 `toLoopbackRemotePath`，确实仅适用于 POSIX 宿主的断言需显式使用 `it.runIf(process.platform !== "win32")` 并写明原因 |

---

## 提交前与推送前自检清单

### 1. 日常功能/修复任务完成时（提交前）

针对本次任务触及的文件运行：

```bash
pnpm run check:quick <本次修改或删除的文件...>
pnpm run test:impact <本次修改或删除的文件...>
```

按受影响的 TypeScript 合同补充对应类型检查（如 `pnpm run check:types` 或目标包 `tsc --noEmit`）。

### 2. 重构、删除文件、跨包改动或推送 `dev` / 提 PR 前（必跑）

在把一串提交推向 `dev` 或提交 PR 前，必须以远端基线模拟 CI 的真实选测范围：

```bash
# 先快速预览选测计划，确认没有 selectionErrors 且没有落空的 relatedSources
pnpm run test:impact --dry-run

# 再按与 quality.yml 一致的方式运行变更测试
pnpm run test:changed --base origin/dev
```

如果本地尚未推送多次提交，务必使用 **`--base origin/dev`**（与 CI 上 `github.event.before` 对应的远端基线一致），避免只看工作区未提交差异而漏检前几次提交里的删除文件或跨包改动。

如果本次改动还涉及 [`scripts/quality/`](../../scripts/quality/)、workflow 或 `package.json` 测试入口，必须额外运行：

```bash
pnpm run test:quality
```

### 3. 准备发布新版本前（必查）

在合并 `dev` 到 `main`、打 tag 构建新版本之前，必须审查**上一个已发布版本（`v<上一版本>`）到当前准备构建版本（`HEAD`）之间**的全部修改，核对整个版本周期内累积的变更是否存在漏声明的测试、遗漏的 `EXPLICIT_SOURCE_TESTS` 显式映射、已删除文件未登记映射或缺少定向测试入口的包，防止 `quality` 流水线在推送或发版阶段失败：

```bash
# 1. 对齐 quality.yml 的 check + quality tests 全部步骤
pnpm run check:full
pnpm run test:quality
pnpm run verify:runtime-contract
pnpm run verify:artifact:installed

# 2. 以上一个已发布版本 tag 为基线，预览并运行全版本区间的受影响测试（与 quality.yml 同款选测逻辑）
pnpm run test:changed --dry-run --base v<上一版本>
pnpm run test:changed --base v<上一版本>
```

如发现跨包共享视图（如 `packages/theme-ui`）、纯类型合同、已删除文件或新增可测包存在漏声明测试或选测落空，必须在 `dev` 上补齐回归测试、显式映射或包级测试入口并重新验证通过后，再合并到 `main` 和打 tag。

---

## 显式测试映射（`EXPLICIT_SOURCE_TESTS`）维护纪律

[`scripts/quality/test-impact.mjs`](../../scripts/quality/test-impact.mjs) 中的 `EXPLICIT_SOURCE_TESTS` 是经审查的窄范围合同映射，必须遵守以下边界：

1. **优先自动发现，按需登记**：同包内能由 `vitest related` 自动找到真实关联测试的源码，不要加入 `EXPLICIT_SOURCE_TESTS`。
2. **仅限三类正当场景**：
   - 跨包共享视图（如 `packages/theme-ui/src/**`）由宿主组件测试（如 `apps/desktop`）从公开导出真实渲染与交互覆盖；
   - 纯类型导出或宿主转发清单，Vitest 静态依赖图无法关联到对应合同测试；
   - 因重构、合并或迁出而**已删除**的源文件/测试文件，其原行为已由新的回归测试承接。
3. **禁止空壳映射与弱化门禁**：
   - 映射的目标测试必须真实存在，且通过公开入口或真实组件验证对应行为；
   - 不得为了“让 CI 变绿”删除守卫检查、放松 `test:impact` 报错规则，或把不相关的测试硬凑成映射。
4. **修改映射必须同步回归测试**：每次修改 `test-impact.mjs` 的选测逻辑或补充重要映射类别时，需在 [`scripts/quality/quality-gates.test.mjs`](../../scripts/quality/quality-gates.test.mjs) 中验证，并确保 `node scripts/quality/run-vitest.mjs --run scripts/quality/quality-gates.test.mjs` 通过。
