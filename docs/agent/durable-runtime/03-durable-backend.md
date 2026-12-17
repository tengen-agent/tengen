# S2 · 把 Pi Durable 接到会话后端

[总计划](README.md) · 依赖：[S0](01-baseline.md)、[S1 只读切片](02-host-core.md) · 下游：[产品兼容](04-product-compatibility.md)

本阶段仅开放隔离的新会话。交付一次完整闭环：创建 → 提交 → 模型调用 → 宿主工具 → 模型回复 → 关闭 → 重开。禁止把 `Harness.open()` 放进现有 `runAgentTurn()` 或为每次 Prompt 重建执行存储。

实施提交 `6e6081e`，见[隔离验收记录](#s2-隔离验收记录)及[门禁与停止点](#门禁与停止点)。里程碑仅在[总计划](README.md)登记。

## 2A · 先完成后端装配

- 候选包 `@tengen/runtime-pi-durable` 依赖 Runtime 的公开合同、Host 能力合同与精确锁定的 Pi 包，不导入 `coding-agent`、Electron 或应用源码。反方向 `runtime-core`、插件 SDK 不依赖 Pi。平台组合根装配产品服务和后端。
- 从 [产品组合](../../../packages/coding-agent/src/composition/runtime-composition.ts) 分离通用的 Agent 选择、资源绑定和产品策略。`RuntimeAgentSessionAssemblyBackend` → `ComposedRuntimeFactory` → `TurnPipeline` 只留给旧 Kernel。不能给两种后端都无条件创建旧 Repository、自动重试装饰器和队列旁路文件。
- 新后端实现 [RuntimeHostSessionBackend](../../../packages/runtime-core/src/runtime-host/session-backend.ts) 的 `createAssembly`；把当前与 Kernel 具体类型绑定的功能收敛到现有 [Session Ports](../../../packages/runtime-core/src/runtime-host/session-ports.ts)。不得以空实现骗过装配检查。

| 端口组 | 实现要求 |
| --- | --- |
| `lifecycle`、`workspaceView`、`configurationController` | 绑定会话身份、工作区、配置与租约；失败按反序释放 |
| `executionController`、`corePorts` | 将提交、取消、继续和后台操作映射到真实执行；宿主交互保留 Tengen 语义 |
| `historyReader`、`historyController` | 由已提交 Entry 构造历史；分叉、改名、编辑按后端归属路由 |
| `modelController`、`modelView` | 显示 Tengen 模型目录和配置；下一 Turn 才切换普通绑定 |
| 队列、上下文、工具、扩展和观测端口 | 试验期按能力显式声明。生产宿主原有功能不得凭“可选”静默消失，缺口计入 S3 阻断表 |

## 2B · 存储与调度所有权

起步采用一个独立会话族一个 SQLite 存储、一名写者、一个 Harness，根及需要原生父子关系的 Conversation 共享该存储。会话族是故障和交接单位，不是每个工具建库。跨库 Fork、团队关系和海量会话成本在 [S6](07-session-migration.md) 实测后再定。Host 提供受管位置、排他锁与备份协调；Worker 使用 [官方 SQLite 适配器](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/README.md#storage) 完成事务。第一版不自制跨进程 SQL 服务。

1. 先识别格式与归属，检查版本和租约。区分存储物理只读与 `Harness` 逻辑只读：[S0 实测](09-baseline-evidence.md) 中 1.10.0 的 SQLite 初始化仍写 schema，不能直接用作源库只读读取器。在线走已有写者的读端口。离线先证明写者已退出、版本受支持并取得排他权，再隔离完整的静止文件集；即使只读 SQLite 连接也可能生成 WAL/SHM，不在原目录探测。只在隔离位置执行一致备份、存储初始化与只读 Harness 查询，失败不以可写原库兜底。
2. Host 在打开前取得写者排他权（Pi 允许同库多个可写连接）。准备 Registry、模型和原绑定恢复清单，先核对未决操作，再允许调度；`resume()` 之外，提交、压缩、等待、取消等也能触发调度。无法复原权限、插件、版本或核实外部结果时，不能只根据 `LiveDoc` 的显示状态放行，更不能以当前配置替换。
3. 在同一事务内先以 `tx.submissionByRequest` 核对原提交及规范化请求指纹，匹配才返回旧 ID，指纹缺失或不同则拒绝；首次以 `admit(tx, draft)` 准入并记录摘要和业务关联。Pi 原生同键同类型不会比对正文。`admit` 必须在本次事务首次表写之前调用，不另存可消费输入。
4. `releaseInbox(tx)` 仅在本次提交中原位放置和创建工作。重开时先核实整个会话族，再于提交成功后显式启用调度；原生 `admit` 则会在提交前启用调度，不能作为重绑前的探测。固定 `afterFailedRun: "keep"`，在恢复、准入和可触发放置的边界先核对失败终态和残留队列并冻结，明确恢复时才释放。不能把原生 `keep` 的短暂保留误判为暂停。
5. `watch()` 初始窗口默认仅有最后 50 条；历史独立分页，断连后按缺口补齐。视图还可能含延迟写入的进度，不能以可见代替存储提交确认。按顺序停止新准入、关闭订阅和 Harness、确认存储释放，再交还写者权限。

## 2C · 模型、事件、重试

- **模型**：先接确定性假 Provider，再接 Tengen 模型服务。用 Pi `Models` 公开接口适配模型目录、推理等级、流式工具参数、usage、缓存、失败诊断、取消和压缩请求。保留[模型网络边界](../../adr/model-network-runtime.md)。通过受限代理在宿主解析凭据，不将 secret 写入任务或跨端事件；技术不可行时阻断，不改用环境变量兜底。
- **身份**：公共 Session ID 映射到存储和 Conversation；产品 Turn ID 关联 Submission、Run、Generation 尝试和 Tool Task。保留 `messageId`、文档 `entryId`、`toolCallId` 各自含义。不得假设一次输入恰好对应一个 Run。
- **事件**：未提交的进度仅供显示，以已提交结果确认历史、终态、用量与队列。工具进度可交错，结果按原调用顺序投影；失败保留部分输出和原因。每个 Turn 对外仅一个终态，完成后才允许释放和交付子代理结果。
- **重试**：传输层仅在未提交的安全边界内有限重试，Generation 重试由 Durable 在同一总预算下执行；禁用本后端重复的 Host 自动重试。取消、拒绝、已产生未知效果均不得被包装成新请求。

**放行**：从 RuntimeHost 走完闭环；断连重提无重复输入；重开与实时视图一致；两个进程争写仅一个成功；存储失败终止该实例并显式报错。失败时撤销新会话准入、停止调度，保留隔离库供核查，绝不把该库交给旧后端。

## S2 隔离验收记录

2026-12-17，专用分支 `feat/durable-agent-runtime`。`bb2656d` 是 S1 记录；实际起点是其后的合并提交 `e68d8be`，保留合入的文档投影和状态变更。Windows x64、Node 24.24.0、pnpm 12.29.0。`@earendil-works/{pi-durable,pi-ai,pi-schema,chord}` 均为 1.10.0，补丁 SHA-256 `ebbd514a6c4bb741fb39dec887d0f2d942f1258c5ece53e2db45032a3a1d26af`。复核了已安装副本的 5 个补丁目标；新增锁文件引用仍使用同一补丁。首次直接从仓库根跑旧样本，46 项在旧构建的 `createNodeFileReadSession` 未导出处失败（[调用点](../../../packages/coding-agent/src/host/tool-environment/node/node-session-execution-environment.ts)第 36 行）。ESM 实际解析到 `dist` 且导出为 `undefined`；重建 `@tengen/runtime-node` 依赖图后旧样本 21 文件 111 项通过，未改旧断言。

### 实施边界

1. **2A**：[选择与校验](../../../packages/coding-agent/src/composition/session-selection.ts)、[执行资源绑定](../../../packages/coding-agent/src/composition/session-initialization/execution-binding.ts)同时用于旧产品组合和[只读租约](../../../packages/coding-agent/src/composition/read-session-binding.ts)。后者要求沙箱和 `prepareRead`，只接受受信平台提供的宿主函数与工具，关闭时中止并等待未决读取再释放授权。[隔离组合根](../../../packages/coding-agent/test/durable-backend/isolated-host.ts)通过 `RuntimeHost` 注入[独立后端](../../../packages/runtime-pi-durable/README.md)；产品包只以开发依赖引用它。未在原 `TurnPipeline`、CLI、Desktop 或插件 SDK 中选择 Pi。旧路径继续使用自己的仓库、自动重试与队列持久化。包边界与 Runtime 独立性守卫覆盖新增包。
2. **2B**：[排他与格式](../../../packages/runtime-pi-durable/src/storage/lease.ts)以会话 ID 摘要预留族目录，根提交后发布格式标记；交接核对原绝对路径、库与锁文件身份、schema 3。零内容控制文件仅持有 SQLite `BEGIN IMMEDIATE` 排他，不存执行数据；正常关闭先封准入、收尾已知工作、关闭观察和 Harness、确认存储关闭再交锁。离线先排他，静止文件集含 WAL、SHM、journal，版本检查与一致备份仅在副本进行。[重开预检](../../../packages/runtime-pi-durable/src/recovery.ts)在可写 Harness 恢复前分页核对真实 Task、Conversation、Submission，再核对宿主身份、绑定清单、摘要写回和残留 Inbox。只有一个已知根可写；不认识的子会话、运行中模型或工具和缺失屏障证据均阻断，不接受猜测性恢复。
3. **准入**：[同一事务](../../../packages/runtime-pi-durable/src/admission.ts)对会话、消息、正文、图片、上下文、附件、行为及执行选项做规范化 SHA-256 核对，`admit` 先于表写入，旁证只记摘要与 ID。无 ID 的请求分配新消息身份；无法根据文本推断重提。忙时同 ID 可经[可选重提端口](../../adr/durable-inbox-admission.md#s2-实施补充2026-12-17)找回原提交，未命中仍按 `SESSION_BUSY` 拒绝。没有第二个可消费队列。最终请求准入允许同轮合入指定输入；停止优先。下一轮在上轮终态后重新绑定，再原位 `releaseInbox`。失败、取消及重开后有残留项时冻结，只有显式恢复才可消费；控制意图不跨轮。压缩限空闲无排队项时单独执行；屏障仅凭同会话、前一个 Task 水位、唯一新任务终局及对应的写回提交消除，不能重发摘要来弥补证据缺失。
4. **2C**：[模型桥](../../../packages/runtime-pi-durable/src/model.ts)使用只含目录描述的 Pi `Models`，在宿主闭包中解析 `RuntimeModel` 凭证，转发 Tengen `StreamFunction`、推理等级、缓存与摘要预算；实际 `streamSimple` 经注入的离线 HTTP 传输验证。传输重试为 0；仅无输出、无明确等待期限且标为可重试的限流允许 Durable 一次退避重试。诊断只传稳定代码与可重试标记，不保存供应商原文。工具只注册[受管 read](../../../packages/runtime-pi-durable/src/tool.ts)，拒绝重复调用 ID。模型增量和工具进度可先显示；[提交观察者与历史投影](../../../packages/runtime-pi-durable/src/projection.ts)按原消息与 Entry 身份、首项 Submission 及合入关联还原 Turn，`continue` 有独立关联标记。`entry.byTaskId` 区分各次 Generation 与工具 Task；同一 Generation 可有多次尝试，流以 Turn 内 `modelCallIndex` 区分。工具结束等实际写回，历史和下一模型输入按原调用顺序。断连后重新分页装载，不依赖 50 条窗口。

### 验收与独立复审

| 核对点 | 可复现证据 |
| --- | --- |
| 新建 → 模型 → 宿主 → 模型 → 关闭 → 重开 | [真实 RuntimeHost 与 S1 沙箱](../../../packages/coding-agent/test/durable-backend/runtime-host.test.ts)：分段工具参数、指定行、授权审计一次、越界拒绝、重开重新审批、移除 `prepareRead` 时回滚、离线与重开历史一致、重提不再读文件。首轮第 88 行的期望遗漏三行文件的续读提示，按旧 `read` 合同补全断言，未改工具结果。 |
| 排他与交接 | [租约测试](../../../packages/runtime-pi-durable/src/storage/lease.test.ts)：同进程和独立 Node 竞争、正常关闭交接、强退 WAL、静止副本前后源文件集及字节、硬链接与别名、旧版、离线回调失败。原第 98 行控制文件的残留 journal 导致文件集变化，改为只对空锁文件使用内存 journal，Pi 库仍用官方事务。 |
| 故障恢复 | [SQLite 注入与真实子进程](../../../packages/runtime-pi-durable/test/recovery/recovery.test.ts)：准入拒写、终态拒写、实际提交后回执丢失；模型或工具已启动时强退，重开不改原 Task 与重启次数；压缩登记后未建 Task、摘要在途、已写回未回填 ID 三个强退点。前两者阻断，后者验证结果后可继续，未重新压缩。 |
| 常用操作与边界 | [会话集成](../../../packages/runtime-pi-durable/test/session.test.ts)：普通在途重连、同键异文/异配置拒绝、撤权、抢占与等待、拒写不发布工具结束、关闭中断、指定项合入、整批工具后停止及显式续跑、并行逆序、切模、摘要、70 条消息重开、凭证与失败脱敏。另有[宿主路由](../../../packages/runtime-core/test/runtime-host/session-backend-routing.test.ts)和[模型代次](../../../packages/runtime-core/test/runtime-host/runtime-model.test.ts)合同，覆盖未声明能力时保留旧行为。 |

两路独立静态复审分别检查存储/准入和模型/工具/宿主，返修后再次核对，原阻断已解除。以下均为修正前定位，不是当前行号：会话集成第 160 行无响应流取消超时；重开在 `preflight` 第 26 行拒绝正常关闭留下的在途 Task；集成第 271、281、304、357 行分别为旧轮窗口变为 64000、并发取消超时、取消后沿用第二模型、长等待限流多发请求。再次复核时第 143、328、417 行分别为普通重提被忙碌守卫拦截、带模型等待者被误当排队覆盖、临时推理使显式切模失效。模型合同原第 271、283 行分别发布了取消的模型、解析期间撤权仍取得旧值。还复核了提交观察与生命周期、审批释放、取消自动接力、绑定回滚交锁、摘要准备中取消/关闭，以及原生强退不可知状态。复审不计为运行测试。

### M1 同机样本

沿用 [S0 采样命令](09-baseline-evidence.md#本机性能基线)，分别导入 [sampleDurableSession](../../../packages/coding-agent/test/durable-backend/durable-sample.ts) 与 [sampleLegacySession](../../../packages/coding-agent/test/durable-baseline/legacy-sample.ts)。2026-12-17 各 20 个顺序冷启动进程，10 轮固定 1 KiB 回复，第 11 轮首个增量后取消，再离线读取、重开 attach，均恰好 11 次调用、1 个被测进程。表中为 P50 / P95 / 最大值，单位除标注外为 ms。采样在最后的工具结束提交校验、压缩取消及预览并发修订前，非最终制品性能承诺。

| 指标 | S2 | 同机旧 Kernel |
| --- | --- | --- |
| 进程至会话就绪 | 1401.01 / 1489.88 / 1513.36 | 1551.41 / 1735.10 / 2481.27 |
| 首轮到增量 | 12.50 / 14.20 / 16.55 | 42.03 / 50.33 / 50.75 |
| 取消至回执 | 2.66 / 3.68 / 3.89 | 30.18 / 36.15 / 40.44 |
| 离线历史 | 20.26 / 21.94 / 22.24 | 1.46 / 2.10 / 2.18 |
| 重开至 attach | 15.75 / 18.85 / 19.00 | 33.61 / 40.74 / 40.88 |
| 峰值 RSS（KiB） | 204780 / 206060 / 225588 | 271356 / 274476 / 328392 |
| 主文件增长（字节） | 147456 / 147456 / 147456 | 45024 / 45024 / 45024 |

在动态导入完成后立即记录 `performance.now()`，最慢 S2 样本的 1513.36 ms 中，启动及 `tsx` 导入占 1459.16 ms，初始化占 54.20 ms；旧样本最慢一次为 2190.98 + 290.30 ms。不能据此解释历史样本的所有离群值。S2 只装配受管读工具，不是全产品等价对比；离线副本及备份显著增加读取成本，主库增量约为旧格式 3.28 倍，未计峰值 WAL 和临时副本。没有足够跨平台数据制定生产上限，不满足默认切换条件。

### 门禁与停止点

- `pnpm install --offline --frozen-lockfile --ignore-scripts --lockfile-only`、后端及 Runtime Core 包构建、`pnpm run check:quick`、`pnpm run check`、`pnpm run check:types:build-surfaces`、`git diff --check` 和提交钩子通过。Runtime 独立性守卫覆盖 8 份清单；无指向 Coding Agent 的依赖。
- `pnpm run test:impact` 定向 **7 文件、72 项通过**：新包 3 文件 33 项（21 会话、8 恢复、4 排他），Coding Agent 隔离集成 2 文件 6 项，Runtime Core 路由与模型 2 文件 33 项。新包 direct 已包含全部测试，related 首次排除 direct 后无剩余，脚本按原规则取消排除后再次选中 3 文件 33 项，不重复累计。
- `pnpm run test:quality` 38 文件 433 项通过；`pnpm run verify:runtime-contract` 30 文件通过；`pnpm run verify:artifact:installed` 14 项通过（隔离 CLI 安装测试，并非交付 Pi 版客户端）。`pnpm run test:changed --dry-run --base origin/dev` 与 `pnpm run test:changed --base origin/dev` 通过，基准 `a9c8ac8`，含环境跳过及 jsdom Canvas/滚动提示。与检查和构建并行的一次分支回归在[原命令通知](../../../packages/coding-agent/test/durable-runtime/host-command.test.ts)第 58 行轮询超时（模型调用 0，期望 1）；定向重跑 17 项及随后不与构建并行的完整回归均通过，未调整超时、选测或旧实现。各套件存在交集，不加总。

| 隔离能力 | 尚不能用于生产的条件 |
| --- | --- |
| 身份、配置、生命周期与模型 | 需要受信、静态的沙箱读租约和可恢复的版本标识；调用者负责签发并更新 `revision`。不支持动态插件、产品 Hook、团队或后台任务重绑。未验证真实 Provider、计费、真实 SSH、用户凭证或授权端。 |
| 历史、队列和上下文 | 支持已提交历史、改名、同键回执、队列查看、指定优先、停止与释放、空闲手动压缩。编辑、切分支、跨库 Fork、同步撤回/重排/清空、排队压缩、自动压缩、外部摘要及扩展上下文等明确不支持。文件引用、产品上下文和排队模型覆盖拒绝，不丢字段后继续执行。未提供完整工具控制和执行观察端口，不能替换生产宿主。 |
| 持久化和恢复 | 仅验证 Windows 本机、单根、小库、合作写者；不防绕过租约的原生代码或外部文件替换。静止副本需额外磁盘空间。没有非 Windows、网络盘、大库、正式 Desktop 打包、用户目录迁移或真实跨进程 Operation 协议的证据。未知外部结果阻断而非自动接管，不承诺任意副作用恰好一次。 |

**回退点 `e68d8be`**：撤销显式隔离装配，停止新准入，收尾已知工作并关闭 Harness，确认存储释放后交还租约。保留格式标记、执行库及相邻文件核查；若无法核实关闭则不交接。旧 Kernel 只继续服务原格式，不接收 Pi 库，不双跑。到此停止，不启动 S3 及之后的工作。
