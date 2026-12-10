---
name: tengen-release
description: 发布 Tengen 桌面端新版本的完整流程：本地预检、按开发流水定稿双语发布说明、跑通本地质量门禁、dev 合并到 main、打 tag 并推送、把发布说明标成已发布并开下一个版本；也用于「开下一个版本」「这一版改发 0.6.0」这类版本号变更。只在用户明确要求发版或改版本号时使用；写代码、开发期往发布说明里追加条目、普通推送都不用它。
---

# 发布 Tengen 桌面端

发版的每一步都由脚本判断，你负责按顺序执行、在检查点停下、把结果如实汇报。不要凭记忆或 git 历史推断「这个版本发没发」「下一个版本是几」，一律问脚本。

**本流程完全基于本地仓库与脚本，不检测远端状态（不执行 `git fetch` / `git pull` / `git ls-remote` / 线上更新源检测），也不使用 `gh` CLI。**

原理（渠道、R2、签名公证、自动更新）见 `docs/release/desktop-release-runbook.md`，这里只写执行步骤。

## 什么时候用

| 用户说 | 做什么 |
| --- | --- |
| 「发版」「发布 v0.5.70」「合并到 main 打 tag」 | 完整流程，第 1–6 步 |
| 「开下一个版本」「下个版本开 0.6.0」 | 只做第 6 步的 `--start-next` |
| 「这一版改发 0.6.0」「版本号改成 1.0.0」 | 只做下面的「改这一版的版本号」 |

用户只说了「改完提交」「推一下 dev」，不是发版，不要用这个 skill。

### 直接调用 `/tengen-release`

用户输入斜杠命令本身就是明确的发版指令，不要再问「要发吗」。按参数执行：

| 命令 | 做什么 |
| --- | --- |
| `/tengen-release` | 发布当前版本（第 1–5 步），发完标记已发布并开下一个修订版本（第 6 步），推送 main、tag 和 dev |
| `/tengen-release minor` / `major` / `0.6.0` | 同上，但下一个版本按参数开 |
| `/tengen-release next [minor\|major\|x.y.z]` | 不发版，只开下一个版本（要求当前版本已发布），推送 dev |
| `/tengen-release retarget 0.6.0` | 不发版，只改这一版的版本号，推送 dev |
| `/tengen-release status` | 只汇报当前版本号和发布状态，什么都不改 |

**直接调用就是无人值守发版。** 用户触发后通常已经离开电脑，期待回来时看到的是发版结果，不是一个等着回答的问题。所以直接调用时：

- **不要用 AskUserQuestion，也不要在回复末尾问「要继续吗」。** 结束本轮就等于把流程卡住，用户回来才发现什么都没发。
- 发布说明草稿与覆盖表照常贴进对话留档，门禁过了就直接提交、往下走，不等确认（见第 2 步）。拿不准是否用户可见的条目，按「写进去」处理，并在最终汇报里点名，方便用户发版后再判断。
- 参数里写明的版本（`minor`、`major`、`0.6.0`）本身就是确认，不必再问升的是哪一位。
- 本地质量门禁或测试在仓库内可修时，在 dev 上从根上修好并单独提交后继续（不要放宽门禁基线、跳过测试或加 `--no-verify`）。

只有以下情况才停下，而且停下时要写清楚停在哪一步、现场是什么样、用户回来后该怎么接着做：

- 不在 dev 上，或者工作区里的改动无法判断属于谁。
- 当前版本已经标成 `released`，而参数没让开新版本。
- 预检报跳号或版本号不一致，参数里也没有给出这个版本号。
- 本地质量门禁或测试同一个问题修了两轮仍然失败，或遇到仓库外环境阻塞。
- 合并 dev 到 main 时有冲突。
- 推送 `main` 或 tag 失败。

其余步骤一路执行，进度用一句话报，最后按「汇报」一节给结果。

用户在普通对话里说「发版」（不是斜杠命令）且人在场时，仍按下文各步的检查点停下确认。

## 两条不能破的线

1. **推送 main 和 tag 是对外发布。** 只有用户在当前对话里明确说了发版或推送才执行；以前说过不算。第 4 步的确认摘要和用户预期不一致时，停在推送之前。
2. **不擅自改写已推送历史。** 本地检查失败必须在合并推送前于 dev 上修好；推送出错时一律停下、诊断、汇报，不擅自删除远端 tag 或强推。

## 先判断现在在哪一步

流程可能被中断过。开始前先检查本地状态，从断点接着走，已经做过的步骤不要重做（不检测远端，不使用 `gh`）：

```bash
node scripts/release/release-notes.mjs --status   # 当前版本 unreleased / released
git tag --list "v<版本>"                          # 本地是否已打 tag
```

| 看到的 | 从哪一步继续 |
| --- | --- |
| 状态 `unreleased`，本地没有 `v<版本>` tag | 第 1 步；说明还没定稿就是第 2 步 |
| 状态 `unreleased`，本地已有 `v<版本>` tag | 确认是否已推送；未推送则核对后从第 5 步推送，已推送则进第 6 步收尾 |
| 状态 `released`，`package.json` 还是这个版本 | 第 6 步的 `--start-next` |

## 发版流程

### 1. 预检工作区（在 dev 上）

```bash
git branch --show-current     # 必须是 dev
git status --short
node scripts/release/release-notes.mjs --status
```

- 不在 dev 上就停下问用户。
- 工作区里有不属于这次发版的改动（常见的是别人留下的 `bun.lock`、未跟踪的 `.vetd` 目录），用 `git stash push <路径>` 只暂存已跟踪的那几个文件，最后第 6 步结束时 `git stash pop`。不要提交它们，也不要丢掉。
- `--status` 显示已发布或没有这个版本的文件，就停下，告诉用户先开下一个版本。

### 2. 发布说明定稿与本地质量门禁（在 dev 上，合并之前）

定稿必须在合并到 main 之前完成：第 4 步的预检要求 HEAD 与 dev 完全一致，合并后再改说明只能退回 main 重来。

发布说明是给用户看的，不是开发日志。**一次成稿**：先筛、再合并、再双语，不要按 commit 逐条追写。

1. 取素材：

   ```bash
   node scripts/release/collect-release-commits.mjs
   ```

   它列出上一版到 HEAD 的本地提交、每条正文里的「为什么」和触及区域；需要补充细节时直接查看本地 `git show` 或提交正文，不调用 `gh`。

2. 按 `.github/release-notes/README.md` 的结构起草 `v<版本>.md`（英文在上，中文在下）：

   - 先筛：只留用户会注意到的变化。重构、测试、依赖升级、开发文档、内部工具一律不写。
   - 再合并：同一块界面、同一类操作的几处调整写成一条，按用户看到的区域归组，不要一个 commit 一条。
   - 再双语：两段条数与顺序一一对应；每段最多 6 条；单条中文 ≤90 字、英文 ≤240 字符。
   - 破坏性变更或需要用户动手的（重新登录、迁移配置、旧项目要重开）写进「升级注意 / Upgrade notes」。

3. 配图（可选，默认没有）：只有用户这次给了图，才往说明里插。用户没提就不插，也不要自己去找图或生成图。

   - 用户给了图（附件、路径，或说「用 images 目录里那几张」）：按用户说的对应关系与位置插。没说位置就放在各语言段的段首（`## English` / `## 中文` 下面、第一个小节之前）。只给了一张、没说语言，就两段共用这一张。
   - 转成 WebP 放进 `.github/release-notes/images/v<版本>/`（已 gitignore，不提交）。截图、像素风、界面图用 `cwebp -lossless -z 9 <原图> -o <目标>.webp`；照片类用 `cwebp -q 85`。文件名用小写短横线，比如 `whats-new-zh.webp` / `whats-new-en.webp`。
   - 单独一行写 `![<说明>](https://github.com/tengen-agent/tengen/releases/download/v<版本>/<文件名>)`。说明文字必填，中文段写中文、英文段写英文，简述图里是什么。
   - 跑 `node scripts/release/release-notes.mjs --images` 确认每张都在、体积合规。
   - 图片只是补充：正文条目照常完整写，不能因为图里写了就省掉文字。应用里图片加载不出来时会整张隐藏。
   - 本流程不调用 `gh` 上传配图；如本次包含配图，在最终汇报中提醒用户待 Release 生成后自行上传附件。

4. 做覆盖对账，把这张表贴进对话：

   ```text
   <短 hash> <标题> → 第 N 条（新增 / 改进 / 修复）｜内部改动，不写
   ```

   这张表是判断有没有漏写的唯一依据，不进发布说明。有拿不准是否用户可见的条目：人在场就直接问用户；直接调用时按「写进去」处理，在表里标「存疑」，并在最终汇报里列出来。

5. 过门禁，改了再跑：

   ```bash
   node scripts/release/release-notes.mjs --check
   ```

6. 在 dev 上合并进 main 之前，严格对齐 [`.github/workflows/quality.yml`](../../../.github/workflows/quality.yml) 跑通全部本地等价检查，并审查**上一个已发布版本（`v<上一版本>`）到当前准备构建版本（`HEAD`）之间**的全部修改。重点核对这批改动中是否有漏声明的测试、未登记 `EXPLICIT_SOURCE_TESTS` 的跨包共享视图/纯类型合同/已删除文件，或缺少定向测试入口的包（在这里修好只损失几分钟；等 tag 推出去再挂，就要白跑一轮流水线）：

   ```bash
   # 对齐 quality.yml 的 check + quality tests 全部步骤
   bun run check:full
   bun run test:quality
   bun run verify:runtime-contract
   bun run verify:artifact:installed

   # 对齐 quality.yml 的 affected unit tests，审查上一版本到 HEAD 的全部变更与测试声明
   bun run test:changed --dry-run --base v<上一版本>
   bun run test:changed --base v<上一版本>
   ```

   确认没有 `selectionErrors`、没有落空的 `relatedSources` 且上述检查全部通过；发现遗漏或失败先在 dev 上补齐测试/映射并单独提交，再重跑确认。

7. 提交定稿，下一步才合并进 main（只提交说明文件，配图不进仓库）：

   ```bash
   git add .github/release-notes/v<版本>.md
   git commit -m "docs(release): 定稿 v<版本> 的双语发布说明"
   ```

   - 人在场：草稿和覆盖表给用户看过、确认后才提交。这份文字会直接出现在 GitHub Release 和每个用户的更新对话框里。
   - 直接调用（无人值守）：草稿和覆盖表贴进对话留档，门禁通过就提交，不等确认。已发布版本的说明不能改，所以宁可写得保守：只写确定用户能看到的变化，措辞贴着 commit 正文里的「为什么」，不要自己加推测。

### 3. 合并 dev 到 main

```bash
git checkout main
git merge --no-ff dev -m "chore(release): 合并 dev 发布 v<版本>"
```

提交信息固定是这个格式，历次发版都一样。不执行远端拉取检测；合并有冲突就停下汇报，不要自行解决。

### 4. 预检要发的版本，给用户看确认摘要

```bash
node scripts/release/release-preflight.mjs
```

它检查六件事，任何一项不过都会列出来并以非零退出：

1. tag、`apps/desktop/package.json`、`bun.lock`、发布说明的文件名和标题，版本号处处一致。**这一项最要紧**：`desktop-release` 对版本号不符的 tag 会直接失败。
2. 本地没有这个 tag，发布说明标着 `unreleased`（本流程不检测远程也不使用 `gh`，脚本中关于未查 GitHub Release 的提示/warning 忽略即可）。
3. 版本比上一个已发布的大，且是正常的下一个修订号、次版本号或主版本号。跳号或没归零（0.5.69 → 0.5.72、0.5.69 → 0.6.1）会被拦下，用户确认是有意的才加 `--allow-irregular`。
4. 当前在 main 上，dev 已完整合并，main 与 dev 文件内容一致，工作区干净。
5. 发布说明已按双语格式定稿：`## English` / `## 中文` 两段齐全、条数对齐、单条长度与内部术语合规、文末 Full Changelog 指向上一版，没有 TODO / 待补之类的占位文字。
6. 说明里引用的配图在本地暂存目录都找得到，地址指向本版、体积合规。没配图时这项自动通过。

预检不过：退回本次本地合并提交（`git reset --hard HEAD~1`，只在这一步、合并提交还没推送时可以这样做），回到 dev 修好再来。

预检通过：把它打印的摘要原样贴给用户（版本、升了哪一位、上一个版本、提交数、发布说明条目数、插件版本变化）。

- 直接调用（无人值守）：升的是修订号，或者和参数一致，就直接进第 5 步。
- 人在场：用户已经在当前对话里确认了草稿并说了发版，就继续第 5 步；摘要里有用户没预料到的内容（比如升的是次版本号、提交数明显不对），先问。

### 5. 打 tag 并推送

```bash
git tag v<版本>
git push origin main
git push origin v<版本>
```

tag 打在第 3 步的合并提交上。推送完成后即触发远端发布流水线，**不需要检测远端流水线状态、不需要验证线上更新源，也不使用 `gh`**；直接进入第 6 步收尾。若推送失败则停下汇报。

### 6. 收尾：标记已发布，开下一个版本（在 dev 上）

```bash
git checkout dev
node scripts/release/release-notes.mjs --mark-released
git add .github/release-notes/v<版本>.md
git commit -m "docs(release): v<版本> 标记为已发布"

node scripts/release/release-version.mjs --start-next     # 默认修订号 +1
git add apps/desktop/package.json bun.lock .github/release-notes/v<下一版本>.md
git commit -m "chore(release): 桌面端版本推进到 <下一版本>"
```

- 用户说了下个版本要升次版本号或主版本号，用 `--start-next minor` / `--start-next major` / `--start-next 0.6.0`。没说就用默认值，并在汇报里写明开的是哪个版本。
- `--start-next` 新建的是带双语结构和 Full Changelog 的空骨架，条目留到下一次第 2 步再写；不要顺手往里编内容。
- 这两个提交在 dev 上。要不要推 dev，按第一条线：用户说了（或直接调用 `/tengen-release`）才推。
- 最后 `git stash pop` 还原第 1 步暂存的改动。

## 改这一版的版本号

开发中途决定这一版不叫 0.5.70、改叫 0.6.0：

```bash
git branch --show-current     # 必须是 dev
node scripts/release/release-version.mjs --retarget 0.6.0
git add -A .github/release-notes apps/desktop/package.json bun.lock
git commit -m "chore(release): 这一版的版本号改为 0.6.0"
```

脚本会把发布说明改名、改标题，已有条目与 Full Changelog 的终点一起改掉，并同步 `package.json` 与 `bun.lock`。它只接受还没发布的版本，并要求新版本比上一个已发布的大；跳号要用户确认后加 `--allow-irregular`。

## 汇报

结束时说清楚：

- 发了哪个版本，tag 指向哪个提交，`main` 与 tag 是否已推送。
- 发布说明定稿成什么样（中英各几条、合并了哪些同类改动），以及覆盖表里哪些提交被判为内部改动。
- 本地 `quality.yml` 对齐检查与版本区间测试声明审查的结果。
- 有配图时：插在哪、各多大，并提醒待 Release 生成后手动上传附件。
- 无人值守时自行拍板的地方：标「存疑」的条目、为了让本地门禁通过而做的修复提交。
- dev 上新开的版本号，dev 推没推。
- 按 CLAUDE.md 的格式列出本次产生的提交。
