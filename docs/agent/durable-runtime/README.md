# Tengen 持久化 Agent 与多进程宿主实施总计划

**M0、M1、M2 已验证；M2 仅限 S3/S4 隔离验收，到此停止。生产仍用原 Kernel，未启动 S5–S7。** 2026-12-17 更新。原始源码 `cfe4d504`，计划 `6d392b1`，S1 记录 `bb2656d`，S2 起点 `e68d8be`、实现 `6e6081e`，M2 起点 `da429303`、实现 `f352203`、选测 `c1af2fd`。Pi Durable `1.10.0`。架构依据：[长期架构决策](../../adr/durable-agent-host-core.md)与[单队列准入扩展决策](../../adr/durable-inbox-admission.md)。

> Tengen Runtime 负责控制，**Tengen Durable Backend 是会话适配层**，Pi Durable Harness 负责执行，Host Core 管理真实系统能力与资源。产品策略和插件生态归 Tengen Agent Platform。

不把多语言重构、替换全部 Provider、重做插件 SDK、另建远程服务或默认退出后常驻纳入本计划。沿用现有 TypeScript / Node.js / Electron。已有外部程序保持各自接口，不因内核迁移改写。

## 目标架构

**Tengen Durable Backend** 是 Tengen 对 [RuntimeHostSessionBackend](../../../packages/runtime-core/src/runtime-host/session-backend.ts) 合同的实现，也是 Tengen 会话语义与 Pi Durable 公共 API 之间的适配层。Backend 是它对宿主的角色，适配是它的职责。它不是 Pi 官方提供的另一套执行器，**不在它上方或下方再建职责重叠的通用 Tengen Adapter**。现有包名 `@tengen/runtime-pi-durable` 和工厂 `createDurableSessionBackend` 保持不变。

### 当前接入（进程内，M2 仅另有私有 IPC 故障夹具）

```text
RuntimeHost → RuntimeHostSessionBackend（合同，每个会话只选一个实现）
              ├─ 原 Kernel 后端（生产默认）→ TurnPipeline → 原会话存储
              └─ Tengen Durable Backend（隔离注入）→ Pi Durable Harness → SQLite
```

[后端工厂](../../../packages/runtime-pi-durable/src/backend.ts)负责装配和释放，[会话实现](../../../packages/runtime-pi-durable/src/session.ts)直接管理 Harness。模型桥、工具桥、准入和事件投影都是这个适配层的内部模块，不是串联的后端。不得在旧 `TurnPipeline` 内嵌套 Harness，也不得为每次提示重建执行存储。

| 责任方 | 负责什么 | 不负责什么 |
| --- | --- | --- |
| Tengen Runtime / RuntimeHost | 会话身份与目录、后端路由、准入规则、配置版本和对外会话合同 | 不直接调度 Pi Task，不向公共 API 或插件 SDK 暴露 Pi 类型 |
| Tengen Agent Platform | Profile、Mode、Prompt、Skill、Hook、插件和团队规则，提供受信的产品绑定 | 不把产品策略下沉到 Pi，不代替宿主授权 |
| Tengen Durable Backend | 将 Session Ports 映射到 Harness；落实请求去重、身份关联、模型与工具桥接、恢复核验及已提交事件投影 | 不另写 Agent Loop、可消费队列、执行日志或宿主自动重试循环 |
| Pi Durable Harness | 推进 Run、Generation、Tool Task，管理 Inbox、等待、检查点与事务提交 | 不决定产品权限，不绕过受管能力直接操作系统 |
| Host Core | 权限与撤权、凭证、资源配额、物理 Operation、存储位置与写者交接 | 不决定下一轮推理，不把物理操作状态当作 Agent 执行历史 |

### 目标部署（尚未启用）

```text
Desktop Renderer / CLI / Mobile / IM
                │ Tengen 公共会话 API
                ▼
控制进程：RuntimeHost + Agent Platform ── 授权、撤权、交互 ──┐
                │ Session Ports 代理：命令、事件、历史查询   │
                ▼                                           ▼
Agent Worker：Tengen Durable Backend ── 受控能力请求 ──► Host Core 进程
                │ Pi 公共 API                               │
                ▼                                           ▼
         Pi Durable Harness                         文件、命令、SSH、MCP、
                │ 单写者                            模型网络、插件执行宿主
                ▼
         Durable 执行存储
```

控制进程中的 Session Ports 代理只负责跨进程传输，不再解释业务语义、持有同库写者或独立推进任务。产品策略可在 Worker 中通过受信模块运行，所有权仍在 Agent Platform。进程间只传经过校验的描述、标识与事件，不传可执行对象。既有 Renderer 插件通过主进程桥接，不假设它们能直接在 Node 中运行。

### 双后端仅用于迁移

长期保留会话后端合同，不长期维护两套完整执行器。迁移期用相同合同和隔离样本做新旧差分验证，不对真实输入双跑。既有会话按存储归属打开；归属不明、绑定丢失或外部结果不可核实时停止，不能换后端重试，也不能把 Pi 库交给原 Kernel。

默认切换、批量迁移和删除旧执行器需要分别决策。按 [S7 退役条件](08-verification-rollout.md#版本治理和退役)，全部受支持会话有验证过的继续工作路径、回退窗口结束、公共合同消费者完成迁移且另获批准后，才删除旧执行器及其重复调度逻辑。可保留必要的历史读取器；保留读取能力不等于保留第二套执行内核。

**贯穿全程的验收场景：** 用户发送带附件的消息，模型按需加载一个现有插件工具，等待授权，启动可查询的后台操作。关闭 UI、重启 Worker，再打开会话，能看到已提交进度；原操作不重复启动，结果只交付一次。若操作状态无法核实，明确提示中断，不冒充成功。另以普通文件工具完成不依赖界面的同类场景。

## 分册与放行顺序

每行是一项可独立评审的交付。`依赖` 指进入验收前必须通过的阶段；可以先做设计或测试夹具。放行状态见下方里程碑，试验通过不等于生产切换。

| 阶段与方案 | 牵头模块 | 依赖 | 放行证据 |
| --- | --- | --- | --- |
| [S0 基线与可行性](01-baseline.md) | Runtime、AI | 无 | 现有行为样本、上游能力差距、阻断项裁决 |
| [S1 Host Core 能力收敛](02-host-core.md) | Capability、Node、Desktop | S0 | 读写和命令经过相同授权与资源管理，拒绝时零副作用 |
| [S2 Tengen Durable Backend](03-durable-backend.md) | Runtime、AI、存储 | S0、S1 最小读工具 | 新会话完成模型→工具→模型，重开可读，单一队列与写者 |
| [S3 产品与插件兼容](04-product-compatibility.md) | Coding Agent、Plugin、Team | S1、S2 | 现有插件不改包，停止、续跑、压缩和子代理符合原合同 |
| [S4 进程协议与操作恢复](05-operation-protocol.md) | Host Core、Tengen Durable Backend | S1、S2 | 断连、迟到回执、撤权与状态不明均有确定结果 |
| [S5 全面多进程化](06-process-topology.md) | Desktop、CLI、平台 Runtime | S3、S4 | 真实子进程故障矩阵、资源回收和打包验证通过 |
| [S6 会话兼容、迁移与回退](07-session-migration.md) | 存储、Runtime、历史 UI | S2；切换演练需 S5 | 混合目录、离线读取、故障回退和备份还原演练 |
| [S7 验收、灰度与退役](08-verification-rollout.md) | 跨端集成与发布 | S0–S6 | 按宿主切换新建默认值；旧链路仅在满足退役条件后删除 |

## 怎么推进

1. **先证明能接入。** 首个变更只建立旧后端合同样本，不改默认后端。第二个变更在隔离目录验证 Pi 的模型桥、写者交接和等待恢复。随后以一个只读工具打通 S1 → S2；不要先建立全套空包或全量 RPC。
2. **并行补齐行为。** S2 通过后，S3 验证产品流程，S4 验证跨进程操作，S6 先备好旧格式样本和离线读路径。三条线共用同一套身份和结果合同。
3. **分进程验证。** 先拆 Host，再拆 Worker，最后收敛插件、MCP、后台操作与宿主交互。每一步都可单独停止推广；不在正在运行的 Turn 中换后端。
4. **最后切换。** 先支持新旧共存，再开放新会话，最后评估历史转换。默认后端切换、历史批量迁移与删除旧执行器必须是不同决策。

## M1 架构复核与收尾加固

在 `d45f5b2` 基线上复现并修正以下三项。仍由 Tengen Durable Backend 直接适配 Harness，没有新增通用适配层，也没有改变原 Kernel 的默认路由、JSONL 格式或插件合同。

| 边界 | 修复前 | 加固后的验收结果 |
| --- | --- | --- |
| 会话默认模型 | 单轮指定 B，重开后普通追问仍使用 B；显式切换后未发消息就关闭，选择又会丢失。 | [后端](../../../packages/runtime-pi-durable/src/session.ts)只持久化会话默认模型键，消息保留实际调用的模型。默认 A → 临时 B → 重开恢复 A；显式切换即保存。打开时显式选择优先；旧隔离库无字段时使用宿主初始值，不能从回复猜测。已保存的选择无法恢复时明确报错，允许显式重选。 |
| 关闭与写权交还 | 取消失败会跳过绑定释放和交锁；重试关闭可能重复取消，装配回滚失败还可能失去清理入口。 | [工厂](../../../packages/runtime-pi-durable/src/backend.ts)分别处理停止、存储关闭、绑定释放和交锁。取消失败仍报告错误；只有确认存储关闭才交锁。重复关闭不重复取消；未交付的装配若持续关闭失败，由[原租约](../../../packages/runtime-pi-durable/src/storage/lease.ts)保留清理入口，同族再开前先完成回滚。 |
| 旧队列旁路 | 仅靠组合根不注入旧存储，误配后仍发生读、写和删除。 | 通过[会话端口](../../../packages/runtime-core/src/runtime-host/session-ports.ts)分别声明模型恢复和队列持久化归属。自持久化队列仍投递事件，但对旧旁路零读、零写、零删除；未声明的后端沿用历史推断与原旁路。 |

**验证证据**：Windows、Node 24.24.0、pnpm 12.29.0。新增 [13 项隔离回归](../../../packages/runtime-pi-durable/test/hardening.test.ts)与 [1 项混合宿主合同](../../../packages/runtime-core/test/runtime-host/execution-mode-turn-boundary.test.ts)。独立复审补充了凭证端异常脱敏、装配回滚连续失败及写入与关闭先后失败的反例，修正后复核通过。`pnpm run test:changed --base d45f5b2` 共 24 文件 196 项通过；另跑旧 Kernel、S1 受管读、S2 集成与租约 5 文件 24 项通过，有重叠不累加。两包构建、`check:types:build-surfaces` 和 `pnpm run check` 通过。

**M1 当时的限制与回退**：未确认物理关闭时继续保锁；进程内清理记录不是跨进程操作恢复机制。收尾前代码对照为 `d45f5b2`；回退时停止隔离入口，保留原库，不交给旧 Kernel。当时维持 [S2 隔离验收](03-durable-backend.md#门禁与停止点)范围，未启动 M2。

## M2 隔离验证与停止点

- **版本**：`feat/durable-agent-runtime`，基线 `da429303d65c31f710e5f082f07ca68d7c2a8d06`，实现 `f352203f4422a801eafbdc2968a33f25df0d7549`。Windows x64，Node 24.24.0、pnpm 12.29.0。`pi-durable`、`pi-ai`、`chord`、`pi-schema` 均为 1.10.0；[原补丁](../../../patches/@earendil-works__pi-durable@1.10.0.patch) SHA-256 `ebbd514a6c4bb741fb39dec887d0f2d942f1258c5ece53e2db45032a3a1d26af`。核对锁文件、安装位置与五个目标，在真实安装路径反向 `git apply --reverse --check` 通过，未修改补丁。
- **S3**：[产品兼容与原始失败位置](04-product-compatibility.md#本轮补验)。旧 Kernel 同步方法和 Desktop IPC 保持不变；可选异步命令等待原 Inbox 确认。原生后台子任务独立持有模型和子会话，按最终提交计数和认领通知。已提交的插件效果按原来源重建，无键续跑不重复消费。四个 preset 和真实安装归档经 Desktop 贡献链进入隔离会话，未修改插件业务或 SDK。
- **S4**：[操作恢复与裁决](05-operation-protocol.md#原插件与混合批次)。原 `remotion-renderer` 在持有旧租约的宿主中执行，按需加载 → 审批 → 运行中强退 Worker → 重开原库 → 订阅原操作并查终态 → 显式继续；核对附件、模型输入、历史和物理效果。另测四调用混合批次、撤权、失去结果门与换代。未知结果不重发、不推进模型，不交给旧后端。
- **回归**：旧合同基线 4 文件 35 项。联合定向 23 文件 257 项通过，包括原 Turn 装配、贡献、Hook、旧子代理恢复和完整隔离后端；其中 Worker 15 项、后台子任务 28 项、协议 46 项、物理操作 30 项。Desktop 定向 4 文件 45 项，包括原包与归档 6 项、真实安装与激活 30 项。四个 preset 原包分组 12 文件 68 项。分组有交集，不相加。
- **独立复审**：队列与子任务各 4 个原反例复核通过；产品和恢复复审补齐来源、无键消费、改参授权、未派发证明、多行投影以及原结果门检查。原包联合复审增加首帧附件、重开路径、唯一模型末项与订阅 ID 断言，由此发现写唤醒信号后重复订阅并修正。首次整分支运行曾命中 Vite 冷加载超时，改为每套件只预载原模块，逐例安装、激活和卸载；未放宽全局门禁。
- **选测**：`c1af2fd`。最初单选 Host 私有导出无关联测试，改用该导出运行同包回环和 IPC 合同。全分支首次跑绿后，单选 Worker 与 Host 夹具出现 `No test files found`；[选测合同](../../../scripts/quality/quality-gates.test.mjs)原第 780 行新增 6 例全部失败。只为这 6 个启动与装配入口补充[明确映射](../../../scripts/quality/test-impact.mjs)，不改变通用选择、去重、失败语义或基线。独立复审后补齐多父用例断言，合同 136 项通过。10 文件 `test:impact` 实跑：Coding Agent 58 项、Desktop 6 项、后端直接 12 项及关联 61 项通过。
- **质量与合同**：`pnpm run test:quality` 38 文件 439 项、`pnpm run verify:runtime-contract` 30 文件 159 项、`pnpm run verify:artifact:installed` 1 文件 14 项通过。后两项是原 CLI 合同与安装制品，不是 Durable 生产制品。
- **限制**：仅验证隔离装配，媒体、计费、模型、审批交互与跨窗口传输受控。未运行真实 Electron/MF、真实 Provider、付费服务、跨平台制品、任意 MCP/嵌套工具矩阵或宿主与 Worker 同时崩溃下的原插件接管。后台通知按认领至多一次，失败后正文仍可查。尚未发起的串行尾项、无法确认的在途模型/普通工具与无原绑定的记录保守阻断。不对外部世界承诺恰好一次。
- **分支门禁**：`check:quick`、`check`、`check:types:build-surfaces` 通过。对照 `origin/dev`（`a9c8ac8d`）的 `test:changed` 预检及实跑均退出 0，313 个变更文件，无 `selectionErrors`。28 个成功批次，4,994 次通过、65 次跳过，含平台条件跳过，批次可能重叠，非独立用例总数。后端直接 9 文件 100 项；关联集排重后为空，[原选测脚本](../../../scripts/quality/test-impact.mjs)取消排除项复核依赖图，8 文件 98 项通过。多父映射补强断言另以 136 项质量合同复验。
- **回退**：代码对照 `da429303`。停止显式隔离准入，排空连接、撤销旧代、按原键核对外部终态，确认 Harness 与存储关闭后交锁。保留原族目录、SQLite 及其相邻文件、Host 收据和父目录身份标记。不得让旧版本接管 M2 未决任务，不迁移、清库或切换默认值。原会话继续由原 Kernel 处理。

复验时只使用隔离夹具。跨包测试可能加载构建产物；在仓库根目录使用 Bash 按顺序执行，避免与分支回归并发：

```bash
pnpm -C packages/runtime-core run build
pnpm -C packages/runtime-node run build
pnpm -C packages/ecosystem-adapter run build
pnpm -C packages/runtime-pi-durable run build
pnpm -C packages/coding-agent run build
node scripts/quality/run-vitest.mjs --run packages/runtime-pi-durable packages/coding-agent/test/durable-backend packages/runtime-node/src/durable-protocol packages/runtime-node/src/durable-operations apps/desktop/src/main/plugins/coding-agent-hook-adapter.test.ts packages/coding-agent/test/runtime-core/turn-capability-session-assembly.test.ts apps/desktop/src/main/plugins/plugin-agent-contribution-service.test.ts packages/runtime-subagents/test/coordinator-recovery.test.ts --maxWorkers=3
pnpm -C apps/desktop run test src/main/plugins/durable-plugin-runtime.test.ts src/main/plugins/plugin-agent-activation.test.ts src/main/ipc/session-queue.test.ts src/renderer/domains/conversation/hooks/useQueueCardModel.test.tsx --maxWorkers=3
pnpm run test:impact packages/coding-agent/test/durable-backend/{operation-worker,operation-host,isolated-host,product-turn}.ts packages/runtime-pi-durable/test/queue-fixture.ts packages/runtime-pi-durable/src/children/recovery-worker.ts packages/runtime-pi-durable/src/{operation,session,verify-batch}.ts apps/desktop/src/main/plugins/durable-plugin-runtime.test.ts
pnpm run test:quality
pnpm run verify:runtime-contract
pnpm run verify:artifact:installed
pnpm run check:quick
pnpm run check
pnpm run check:types:build-surfaces
pnpm run test:changed --dry-run --base origin/dev
pnpm run test:changed --base origin/dev
```

## 进度与决策管理

| 里程碑 | 当前状态 | 谁提供什么证据 | 不通过时 |
| --- | --- | --- | --- |
| M0：S0 | 已验证 | `3a55e2d`，Pi 1.10.0 + `ebbd514a` 补丁：[73 项定向验证、独立复审、跨包回归与 Electron 隔离实验](09-baseline-evidence.md) | 仅证明可行性；排他、压缩中途崩溃、产品接线与正式制品仍待验证。保留原 Kernel 默认路由 |
| M1：S1–S2 | 已验证 | [S1 进程内宿主](02-host-core.md#s1-整体验收)：`fb38521`、`b548cd1`、`c771bb6`，28 文件 360 通过、10 平台跳过。**[S2 隔离验收](03-durable-backend.md#s2-隔离验收记录)**：`6e6081e`，Windows、Node 24.24.0、pnpm 12.29.0，Pi 1.10.0 + `ebbd514a`。RuntimeHost → 模型 → 受管读取 → 模型 → 关闭重开；单队列、争写与交接、存储失败、断连重提。定向 7 文件 72 项通过；两路独立复审、分支回归、CLI 合同与安装包验证通过 | 停止隔离入口、关闭调度并保留原库；代码对照 `e68d8be`，不向 Kernel 转交 Pi 库。未验证真实 Provider、跨平台制品、全部插件和崩溃后未决外部效果的接管。未迁移真实数据，不切换默认路由 |
| M2：S3–S4 | 已验证 | `f352203`、`c1af2fd`，[隔离验收与复验命令](#m2-隔离验证与停止点)：[产品兼容](04-product-compatibility.md)、[协议与恢复](05-operation-protocol.md)。单 Inbox 提交、后台子任务、原插件与跨进程重开通过 | 仅限隔离装配；不承诺任意外部效果可重放。失去证据时停止准入、保留原库与收据。到此停止，不进入 S5 |
| M3：S5–S6 | 待实施 | 平台与存储提供进程、性能、迁移演练 | 不修改默认路由 |
| M4：S7 | 待实施 | 按平台列出实际版本、覆盖面与回退验证 | 暂停放量，按会话格式保留可读性 |

里程碑状态只在本页更新：`待实施 → 进行中 → 已验证` 或 `阻断`。每次更新附提交、依赖版本、测试报告、已知缺口与回退点；长报告独立放置。上游 API、存储和插件风险先由 M0/M1 实测，再按工作包估时，不把早期内核估算当作多进程交付承诺。

**完成标准**：三个目标均在生产宿主可验证；旧会话和存量插件有可用路径；每份执行事实只有一个写者；停止、权限和错误语义不降级；已完成的外部操作不会因自动重试被重复发起。只跑通 Pi 对话、仅拆出包或只把 UI 放到独立进程均不算完成。
