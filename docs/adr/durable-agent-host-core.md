# 以 Pi Durable 执行 Agent，Host Core 管理系统能力

状态：采用长期方向，尚未切换生产后端。日期：2026-12-16。执行入口：[实施总计划](../agent/durable-runtime/README.md)。

## 背景

Tengen 既要保持插件、会话和跨端 API，又需要在 UI 或执行进程重启后可靠地处理等待、取消与已发出的操作。当前 [RuntimeHost](../../packages/runtime-core/README.md) 既管理宿主，也通过 Kernel 后端装配本地 Turn Pipeline。仅在循环里调用另一个有队列、历史和恢复能力的 Harness，会让同一个输入被消费两次。仅拆进程则会把原来的内存调用变成不可靠的跨进程调用，不能自动解决恢复问题。

## 决策

**以 Pi Durable 为持久化 Agent 执行内核，以 Tengen Runtime 为控制面，以 Host Core 为统一系统能力与资源管理层，以 Tengen Agent Platform 为产品和插件生态的所有者。**

三个目标缺一不可：接入 Pi Durable、建设 Host Core、完成运行链路多进程化。本轮只使用现有 TypeScript、Node.js 与 Electron 技术栈；不规划语言迁移。进程隔离是目标部署形态，不是在每个包外套一层 RPC。

| 边界 | 最终决定及持有的状态 | 不得越过的边界 |
| --- | --- | --- |
| Agent Platform | Profile、Mode、Prompt、Skill、Memory、知识、工具及 Hook 的产品语义，插件 SDK、团队规则 | 不调度第二套模型循环，不授予系统访问权 |
| Tengen Runtime | Agent 与 Session 公共身份、配置版本、Turn 准入、后端选择、对外事件和历史视图 | 不独立推进 Durable Run，不另存可消费输入队列 |
| Pi Durable 与 Tengen Backend | Conversation、Submission、Inbox、Run、Generation、Task、等待、提交和恢复；适配层翻译已有合同 | 不决定权限，不直接选用绕过宿主的内置工具，不向 SDK 暴露 Pi 类型 |
| Host Core | 权限强制、资源准入、真实 Operation、进程组、文件、网络、凭据和存储设施生命周期 | 不维护第二份 Agent 执行历史，不决定 Agent 下一步做什么 |

- 接入点是 [RuntimeHostSessionBackend](../../packages/runtime-core/src/runtime-host/session-backend.ts)，不是 `TurnEnginePort`。一条会话只有一个活动后端；迁移期允许不同会话使用不同格式，不允许同一输入双跑。
- Durable 管执行事实与存储事务，Host 管存储位置、访问权、备份与写者交接。产品目录、历史索引、事件缓存都不是第二份执行日志。一个存储同一时间只能有一个写者。
- 逻辑 Task 与物理 Operation 分离。后者可能在 Worker 死亡后仍有效。恢复先核对原操作，再决定等待、取回、报告中断或重新审批；不承诺外部副作用恰好一次。
- 保留 [Turn 一致性](../agent/turn/02-consistency-contract.md) 和 [绑定边界](../agent/turn/08-binding-boundaries.md)。普通更新不改变已准入的 Turn，撤权和资源健康实时生效。失去原绑定不得静默使用最新实现。
- 控制面、Agent Worker 与 Host Core 分进程。UI、宿主专属交互、插件与 MCP 通过受控通道协作。独立进程不等价于 OS 沙箱；不可用的能力应明确拒绝。

## M2 隔离装配的所有权（2026-12-17）

- 父工具需要先交回稳定 ID，子任务又不能依赖已退休的父模型闭包。使用 Pi 的 Conversation 持有后台 Task，Task 持有子会话。派发与关联同事务，后续轮引用原边并独立取得模型与权限。通知认领和结果查询分开；不另建子代理执行队列。证据见 [S3](../agent/durable-runtime/04-product-compatibility.md#本轮补验)。
- 成功 Entry 是插件效果生效的依据。候选效果留在同库产品文档，不能单独推进；恢复核验物理提交顺序、原贡献与策略，不能重新调用插件来猜结果。受管文本作业只替换物理派发，原输入和结果门仍归产品。丢失结果门时阻止调度，不直接交付宿主原文。
- 独立的 `@tengen/runtime-node/durable` 入口提供私有连接和物理收据，不让普通导入默认启动服务。已登记的受管操作以原键查询，整批通过后才接管；不可证明即隔离。代价是必须保留原绑定、收据和相邻存储，旧隔离样本缺少必要证据时不能自动接管。见 [S4](../agent/durable-runtime/05-operation-protocol.md#原插件与混合批次)。这些决定没有切换生产后端或拆分生产进程。

## 备选与取舍

1. **只换 Pi Agent Core**：最易保留自有格式，但仍需长期自研持久化任务、等待和故障恢复，不作为并行实施路线。
2. **直接采用 Pi CLI Session 和扩展系统**：会改变工具权限、原生插件及历史合同，且不等同于 Durable。
3. **让 Host Core 同时管理 Turn、队列和执行存储**：适合无状态循环，不适合拥有原子提交的 Durable。保留 Host 对真实资源的控制，不复制执行状态机。
4. **先全部拆进程再迁移内核**：会先固化一套即将退役的调用协议。先在进程内验证边界，再用真实进程证明故障隔离。

## 后果与修订条件

Pi Durable 的 [公开说明](https://github.com/earendil-works/pi/tree/v1.10.0/packages/durable) 标注为实验性。锁定验证版本不等于承诺其磁盘格式或 API 稳定。引入版本必须有升级、回退和数据兼容证据。若需要改变插件信任级别、现有权限、历史格式兼容承诺或新会话的自动恢复策略，先另作决策，不以适配层细节替代产品决定。

旧 Kernel 的 [中断处理](../../packages/runtime-core/src/kernel/conversation-recovery.ts)、[输入恢复](./conversation-input-recovery.md)、[安全停止](./turn-execution-checkpoints.md) 和 [子代理结果语义](./subagent-master.md) 继续有效。新后端对这些合同的符合性由阶段验收证明；本文不宣称现有实现已改变。
