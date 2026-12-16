# S0 证据：旧后端合同与 Pi 1.10.0 接入边界

[总计划与唯一放行状态](README.md) · [验收要求](01-baseline.md) · [架构决策](../../adr/durable-agent-host-core.md)

2026-12-16，工作树基于 `6d392b1bc9b6abe15db88e0a6e0416e48e83599a`（相对 `cfe4d504` 仅文档修改）。以下是本地实验，不是生产后端或放量证据。未修改宿主路由、原有 Code Mode 1.9.0、用户状态或会话格式。回退点是原 Kernel：停用测试即可，不能把实验库交给它读取。

## 试验边界与复现

- 在 [Coding Agent 开发依赖](../../../packages/coding-agent/package.json) 内固定 `@earendil-works/pi-durable`、`pi-ai`、`chord`、`pi-schema` 各 `1.10.0`，由 [工作区锁文件](../../../pnpm-lock.yaml) 固定传递依赖。上游 [发布源码](https://github.com/earendil-works/pi/tree/v1.10.0/packages/durable) 为 MIT，API 仍属实验性。仅用公开导出；没有改安装目录、替换全局网络、向模型供应商发送请求或引入生产依赖。
- 旧后端从 [RuntimeHost 合同](../../../packages/coding-agent/test/durable-runtime/runtime-host-contract.ts) 进入，使用真实产品装配与文件仓储、受控模型和外部效果记录。关闭后重建实例，不复用旧会话内存。Pi 试验分开建库，不是对用户输入双跑。工具闭环的测试成功不代表新后端已经能通过同一套公共合同。
- 仓库根目录、Node 24.24.0、pnpm 12.29.0；正常安装工作区依赖后按下列顺序运行。不要与工作树选测并行执行独立 Electron 探针；它的隔离 profile 会在退出时删除，并行扫描可能将瞬时缓存误判为已删除源文件。

```bash
pnpm run test:impact packages/coding-agent/test/durable-*/*.ts
pnpm run check:quick packages/coding-agent/test/durable-*/*.ts packages/coding-agent/test/durable-sqlite/electron-probe.cjs packages/coding-agent/package.json pnpm-lock.yaml pnpm-workspace.yaml patches/*.patch
node packages/coding-agent/test/durable-sqlite/electron-probe.cjs
pnpm run check
pnpm run test:changed --base origin/dev
```

不启动 Desktop，用开发依赖中的 Electron 验证其内嵌 Node（在仓库根目录执行）：

```bash
node --input-type=module -e '
import {spawnSync} from "node:child_process";
import {createRequire} from "node:module";
import {resolve} from "node:path";
const requireDesktop=createRequire(resolve("apps/desktop/package.json"));
const code=`import {probeOfflineView} from "./packages/coding-agent/test/durable-sqlite/offline-view.ts";
console.log(process.versions.node,process.versions.electron,await probeOfflineView())`;
for(const exe of [process.execPath,requireDesktop("electron")]) {
  const p=spawnSync(exe,["--input-type=module","-e",code],{encoding:"utf8",
    env:{SystemRoot:process.env.SystemRoot,ELECTRON_RUN_AS_NODE:"1"},timeout:15000});
  console.log(p.stdout,p.stderr);if(p.status!==0)process.exitCode=1;
}'
```

### 补丁前的验证记录

- `test:impact`：10 个文件、41 例通过。包括 8 个旧后端流程（问答、结构化失败、工具逆序完成、插队后停止、插件目录过滤与参数校验、执行期拒绝、压缩后编辑分支、子代理终止），1 个旧后端性能样本，12 个输入、Hook 和历史试验，4 个模型桥试验，15 个等待、强退和回执试验，1 个离线读取试验。旧分支用例验证编辑和切回，不是跨存储族 Fork；插件用例不是 Desktop 真包授权验收。
- 另用仓库 Node 包装器跑旧内核与产品回归：引擎、输入队列、队列旁路、磁盘与会话恢复、续跑、模型上下文 7 文件 87 例；最终准入及 Kernel 会话后端 2 文件 65 例，均通过。
- `check:quick`、根 `tsc --noEmit`、`pnpm run check`（lint、类型、架构守卫）通过。`test:changed --base origin/dev` 退出码 0，七批合计 2419 例通过、18 例跳过，含本阶段定向用例，不重复加总。未启用真实 Provider、UI 验证、安装包升级或灰度。通过的反例锁定的是**差异确实存在**，不表示该差异已修复。
- 独立评审先退回可见插件执行拒绝、同步异常脱敏、SQLite 原目录保护、受管回执认领四项证据。补测后审计员复跑 5 个文件中的 16 个相关用例，全通过，未发现新的实验阻断缺陷；仍确认下述队列和最终准入问题需要架构裁决。

## 差距与裁决依据

| 原有行为 / 不变量 | 1.10.0 公开入口、反例及复测结果 | 判断、责任与放行条件 |
| --- | --- | --- |
| 模型 → 工具 → 模型；保留流、usage、失败、取消和独立摘要 | [模型桥](../../../packages/coding-agent/test/durable-model/model-bridge.test.ts)：`createModels().setProvider()` 注入 `stream/streamSimple`，使用 Tengen `StreamFunction`，无真实密钥。一次工具效果，两次用户输入、四次模型请求（含摘要），缓存读 16、总 token 52。拒绝保留错误码和不可重试标记，不写原始响应；强停传播一次取消 | **需适配**，Runtime / AI。仅验证固定文本与单个已知工具；没有验证任意 schema、真实凭据代理、全部 Provider 或生产计费 |
| 断线后重提不得双消费，同键异内容必须拒绝 | [准入试验](../../../packages/coding-agent/test/durable-inbox/admission.test.ts)：取消等待不撤销工作；原生 `submit` 对同类型异文也返回旧提交。`tx.submissionByRequest`、`admit` 与仅含摘要的 `defineDocFamily` 同事务，通过冲突、回滚和并发重提验证 | **需适配**，Backend。生产指纹还需包含身份、附件、上下文及影响执行的选项，不复制输入正文或出队权 |
| 整批工具完成后停止，保留未消费输入，取消不能伪装成功 | [检查点试验](../../../packages/coding-agent/test/durable-inbox/checkpoint.test.ts)：`onAbort: "keep"` 配合 `afterTools` 外部按 Task 中止，可在两工具结束后仅调用模型一次、保留两项。到 `beforeRequest` 时已有 steer 被放入历史，撤回为 `already_placed`。默认强停会撤回普通排队输入 | **局部可适配**，Backend。不能把 `terminate` 当作取消，也不能在工具尚未结束时强停冒充安全停止；原 Turn 绑定和最终检查仍须验证 |
| 指定输入在最终请求准入时生效，不多发请求、重试或消耗预算 | [旧内核用例](../../../packages/agent/test/agent-engine.test.ts) 最终准入重新准备，只发一次；[Pi 对照](../../../packages/coding-agent/test/durable-inbox/queue-order.test.ts) 在 `beforeRequest` 中停住再投 `steer`，模型先收到 `start`，后收到 `start, late`，共两次 | **直接映射阻断**，Backend / Pi。`steer` 不是 Tengen 指定优先；需要一个能使请求准备失效、在同一 Run 重新取输入的原子边界 |
| 压缩是可排序的队列屏障，不能越过它消费；按原 ID 排序、取回、恢复 | [旧队列](../../../packages/runtime-core/test/kernel/session-input-queue-management.test.ts) 在屏障后降级插队；[Pi 慢摘要](../../../packages/coding-agent/test/durable-inbox/queue-order.test.ts) 的 `compact()` 未完成时 steer 和 follow-up 都已获答，摘要最后落盘。`Submission.abort()` 可以撤回，不能原位重排；[上游规范 §6](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/docs/spec.md#6-submissions-and-inbox) 按提交 ID 放置，`QueueMode` 只控制每次一条或全部 | **直接映射阻断**，Backend / Pi。不能靠撤回重投改身份、改写内置文档、隐藏旧控件或并行维护旁路队列 |
| 读取时不调度，等待审批需重新校验，旧批准不能穿透撤权 | [调度试验](../../../packages/coding-agent/test/durable-storage/recovery.test.ts)：可写打开尚未调度；`resume`、等待和重新提交均能唤醒。`beforeTool` 在批准后重新进入；撤权时无效果，迟到信号不重做 | **需适配**，Backend / Host。重绑完成前不把可触发调度的接口交给订阅者，包括 `waitForIdle()`、`compact()` 和取消；不能只拦 `resume()` |
| 外部操作完成但 Worker 在返回前退出，不得重放、伪造成功 | [强退试验](../../../packages/coding-agent/test/durable-storage/probe.ts)：记录真实文件效果后立即退出，离线副本中 Task 为 `running`，可见槽仍为 `sleeping`。非安全工具恢复后原任务只产生一条 `interrupted` 错误，效果文件仍只有一行。后续模型仍可能应答，使整份 Submission 为 `done` | **需适配**，Host / Backend。外部收据与 Task 单独对账；`done` 不等于工具成功。恢复调度前识别未决操作；已中断的记录不可改写，未核实不得自动继续 |
| 已完成受管操作的回执丢失，查询原结果而非再次执行 | [受管代理](../../../packages/coding-agent/test/durable-storage/managed.ts) 用 `api.memo` 固化操作键、主体、会话族、Task、调用、目标和参数摘要。在外部效果和回执落盘后退出，重入只查询原收据；结算前重复通知为 `duplicate`，结算后为 `closed`。原 Task 和唯一工具结果 Entry 对应，效果只有一次。无收据、身份/目标/摘要不符或状态未知均失败 | **需适配**，Host / Backend。仅该查询代理可安全重入。试验用 `maxTurns: 1` 隔离下一轮，不能代表生产已实现未知状态阻断或任意操作的恰好一次语义 |
| 每个会话族仅允许一个写者 | [跨进程试验](../../../packages/coding-agent/test/durable-storage/recovery.test.ts)：第一进程仍持库时第二进程也能可写打开；未尝试并发提交 | **上游不提供排他**，Host 在打开前持有跨进程排他租约，S2 必须证明竞争者被拒、原写者释放后才能交接 |
| 浏览长历史、重连后无丢失和重复 | [窗口试验](../../../packages/coding-agent/test/durable-inbox/transcript.test.ts)：`watch()` 初始 50 条，断连新增 114 条；`ConversationTranscript` 补中间 64 条、向前取 17 条，最终 182 条身份及顺序与分页全读一致，零推理 | **直接支持分页，需适配投影**，Backend。进度可见不等于同步落盘；历史与终态以存储确认的记录为准 |
| 不可写打开原库作历史探测，读取时不迁移 | [离线试验](../../../packages/coding-agent/test/durable-sqlite/offline-view.ts)：即使当前 schema，`openNodeSqliteStorage(..., {mode:"read-only"})` 仍执行 `INSERT OR IGNORE`，报 `ERR_SQLITE_ERROR` / 8。旧试验第 70 行复现只读连接在源目录新建 WAL/SHM。现在确认独占关闭且无 WAL，分别隔离负例和备份输入；仅在隔离目录用 `DatabaseSync` 只读连接 + `backup`，只读 Harness 拒绝恢复及提交。源文件集和主文件字节不变，模型只在创建时调用一次 | **直接打开阻断，有隔离替代路径**，Host / 存储。只验证已关闭的当前版本小库。需验证 WAL 竞争、只读目录、版本判定、容量、敏感副本清理和大库开销；不能靠可写原库兜底 |
| 运行时与打包环境都能使用 SQLite | Node 24.24.0 和 Electron 45.7.0 内嵌 Node 24.23.0 的 Node 模式通过。补丁后[无窗口独立入口](../../../packages/coding-agent/test/durable-sqlite/electron-probe.cjs)在隔离的 Electron Main 和 `utilityProcess` 各跑一遍，均建库、关闭、备份并离线读回 `pi.user`、`pi.assistant`，各仅调用受控模型一次。Desktop [主构建别名](../../../apps/desktop/vite.main.config.ts) 仍指向[抛错替身](../../../apps/desktop/src/main/shims/node-sqlite.ts) | **需隔离构建**，Desktop。Worker 不能继承该别名；未验证正式应用包和非 Windows 平台，不能作为 S5 放行依据 |

### 复核发现与补测

- 旧后端区分目录隐藏、参数非法和执行期拒绝。可见插件工具由 `PreToolUse` 拦下第一组合法入参，下一次使用获准参数仅执行一次。模型和磁盘都保留拒绝原因。后续差分复用公共行为断言，旧格式日志检查仅适用于 Kernel；不得要求新后端写 JSONL 来通过该检查。
- [模型桥](../../../packages/coding-agent/test/durable-model/model-bridge.test.ts) 原第 290 行对同步抛错的合成标记检出 `true`（期望 `false`）。将请求转换及调用也纳入异常边界后，Submission、Entry、Task 不再带原文，持久化稳定的不可重试协议错误。该探针不承诺覆盖任意供应商诊断字段。
- [Hook 对照](../../../packages/coding-agent/test/durable-inbox/hook-boundaries.test.ts) 证明，`beforeTool` 直接抛错虽然不执行工具，却会把错误文本写进历史并发送给下一次模型。审批异常在边界内转换为固定 `block` 后，下一请求只见拒绝码，无原文、无外部效果。生产层仍须在最终执行者强制授权。
- 同一对照中，返回 `terminate: true` 时，两条带 `onAbort: "keep"` 的 follow-up 在 `all`、`one-at-a-time` 模式下均被清空，模型共调用 2 次、3 次。因此不能用自然结束代替安全停止。

### 原版适配边界与后续决策

仅用 `whenBusy`、`compact()` 和 `beforeRequest` 不能证明旧合同。用户在原版复审后批准[受版本约束的最小扩展](../../adr/durable-inbox-admission.md)。下述旧宿主性能与以上 41 项基线均来自补丁之前；安装补丁后仍运行未启用策略的上游反例。

### 版本化扩展与回归

[工作区](../../../pnpm-workspace.yaml) 明确绑定 [1.10.0 补丁](../../../patches/@earendil-works__pi-durable@1.10.0.patch)，最终 SHA-256 `ebbd514a6c4bb741fb39dec887d0f2d942f1258c5ece53e2db45032a3a1d26af`。首轮清理前核对临时解包与安装副本 447 个文件一致，返修后重新离线冻结安装并核对 5 个补丁目标。只通过公开 API 使用补丁；不在运行时修改安装目录。`inboxPolicy` 仅给受信宿主策略本会话的待选用户 ID、模式、阶段和首个提交身份，不给待消费正文或任意事务；`releaseInbox(tx)` 要求同一 Session、表写入前、已启用策略且空闲才能放置。`settle` 只复核停止，不提前取走用户输入。

- [准入](../../../packages/coding-agent/test/durable-extension/admission.test.ts)：请求发出前在原 Task、原 attempt 重新准备，模型只收到组合后的单次请求；已撤回、过期和屏障后输入不混入。未知、重复、非用户 ID 和内置文档访问回滚。最终复核事务是发送准入点，之后到达的控制请求不能倒推既有请求未发出。
- [队列](../../../packages/coding-agent/test/durable-extension/queue.test.ts)：在 SQLite 关闭重开后以原 ID 排序、撤回、去重和释放；释放事务回滚不放置。空闲与忙时慢摘要均先确认真实写回，再显式释放后续用户项。排序引用不能独立调度或恢复输入，唯一消费方仍是 Pi。
- [检查点](../../../packages/coding-agent/test/durable-extension/checkpoint.test.ts)与[停止对照](../../../packages/coding-agent/test/durable-inbox/policy-stop.test.ts)：初版 `afterRun` 抢先结算，原用例第 58 行期望 `unanswered/aborted`，实得 `done`。修正后先复核安全停止，保留整批工具结果与用量；无停止时仍先确认回答再执行收尾。停止意图和临时优先不从磁盘重放。
- [写入和屏障恢复](../../../packages/coding-agent/test/durable-inbox/policy-boundaries.test.ts)：初版第 66 行多出 `future`，第 63 行原提交误为 `unanswered`。修正后 `request` 不提前消费 write/reset。摘要失败或中止后，重开只凭同库关联、任务终局与修订释放一次。队列暂停不禁止独立显式续跑；压缩期间控制命令由 Backend 在 `admit` 同事务前拒绝，零新提交。仅返回空选择并不能禁止 `continue`、重置或调度，不能把原生 Harness 直接暴露给调用者。

- [两会话事务回滚](../../../packages/coding-agent/test/durable-extension/release-inbox.test.ts)：审计员发现初版 `releaseInbox(tx)` 隐式开启整个 Harness 调度。旧补丁第 113 行连续两次获得 `running` 和 `[21]`，预期为 `paused` 和 `[]`。移除隐式唤醒后，A 的事务回滚和成功提交均保留调度暂停，B 的就绪工具零执行。显式恢复后 B 原 Task 仅执行一次，A、B 按原身份结算。原生 `admit()` 等入口仍有调度副作用，重绑前禁用。
- [失败后冻结](../../../packages/coding-agent/test/durable-inbox/policy-failure.test.ts)：审计员实测错误路径 `continue` 会多发请求，`withdraw` 会结算掉排队输入，默认 `keep` 也不设置暂停。在线和关闭重开两组对照均保留原 `model_error`，新准入前读取已提交的失败和 Inbox，冻结余项后不开启新调用，显式恢复才放置原 ID。试验不修改 Pi 内置文档。`onYield` 可能先执行再被停止复核拒绝续跑，S3 必须在产品 Hook 前校验停止与权限。

**边界**：此处是接入能力试验，不是生产控制面。屏障登记、手动压缩任务创建及任务身份回填不是一笔提交；S2/S3 必须覆盖中途崩溃、按会话及任务重绑、无充分证据时拒绝重发，并确保产品手动压缩只在当前 Turn 结束后启动。并行工具的物理记录顺序不等于产品展示顺序，后续须按调用序号校验。跨进程排他仍是单独硬门槛。

### 最终实测与独立复审

- 最终补丁 `test:impact` 17 个文件 73 项通过：原版基线 41 项、扩展 22 项、额外边界 10 项。`check:quick`、`pnpm run check` 和 `git diff --check` 通过。独立 Electron 入口由 `node --check` 及实际运行验证，仓库 Biome 默认不处理此类 `.cjs` 文件。
- `test:changed --dry-run --base origin/dev` 和 `test:changed --base origin/dev` 串行复跑均通过，8 批共 2590 项通过、18 项跳过（139 + 126 + 6 + 73 + 197 + 2011 + 23 + 15，含定向测试）。之前一次选测与 Electron profile 清理并发，误收了 13 个短生命周期缓存文件，在选择阶段退出；未修改选测规则。
- 审计员复核最终哈希、5 个已安装目标和 3 处锁文件引用，独立重跑 Inbox 与扩展 12 文件 44 项全部通过。另在内存双会话故障注入中确认回滚与成功提交都保持暂停，显式恢复才有一次工具效果。已关闭调度原子性阻断，无新的 S0 阻断。不代表已交付生产 Backend、正式打包或迁移。

## 本机性能基线

Windows x64 10.0.26300，Ryzen 7 9700X（16 逻辑处理器），系统报告约 62 GiB 内存。20 个顺序启动的全新 Node 进程，每进程 1 个会话；[固定样本](../../../packages/coding-agent/test/durable-baseline/legacy-sample.ts) 每次完成 10 轮固定 1 KiB 文本回复，再在第 11 轮首个增量后取消，关闭写者、读文件并重开核对。每次恰好 11 次模型调用。无网络；按最近秩取第 10、19 个值。仅为源码环境基线，冷启动含 `tsx` 和导入时间，不是安装包性能。历史首屏指 Runtime 只读投影，不包含 UI 绘制。

| 指标 | P50 | P95 | 最大值 |
| --- | ---: | ---: | ---: |
| 进程启动到会话就绪（ms） | 1558.33 | 1917.33 | 7028.59 |
| 首轮提交至首个可见增量（ms） | 46.43 | 81.26 | 102.08 |
| 取消到回执完成（ms） | 29.41 | 49.87 | 74.46 |
| 历史首次读取（ms） | 1.33 | 2.27 | 2.50 |
| 重建宿主、重开至 attach（ms） | 40.46 | 69.36 | 72.61 |
| 进程峰值 RSS（KiB） | 220888 | 266480 | 267880 |
| 会话文件增长（字节） | 45024 | 45024 | 45027 |
| 样本进程加 Node `child_process` 通道观察到的创建数 | 1 | 1 | 1 |

复现命令（仓库根目录，Bash；最后一列为最大值，未剔除慢启动）：

```bash
node --input-type=module -e '
import {execFileSync} from "node:child_process";
const child = `import {subscribe} from "node:diagnostics_channel";
let processes=1; subscribe("child_process",()=>processes++);
const {sampleLegacySession}=await import("./packages/coding-agent/test/durable-baseline/legacy-sample.ts");
console.log(JSON.stringify({...await sampleLegacySession(),processes}));`;
const rows=Array.from({length:20},()=>JSON.parse(execFileSync(process.execPath,
  ["--import","tsx","--input-type=module","-e",child],{timeout:30000,encoding:"utf8"}).trim().split("\n").at(-1)));
for (const k of Object.keys(rows[0])) {
  const a=rows.map(o=>o[k]).sort((x,y)=>x-y); console.log(k,a.length,a[9],a[18],a.at(-1));
}'
```

上述进程计数只针对受控会话，不包含驱动器，不代表操作系统进程树泄漏检测。M1 需同机同负载测量新链路、解释冷启长尾并确定各平台上限。未达到该要求不得默认切换。
