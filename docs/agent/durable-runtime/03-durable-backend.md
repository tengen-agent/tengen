# S2 · 把 Pi Durable 接到会话后端

[总计划](README.md) · 依赖：[S0](01-baseline.md)、[S1 只读切片](02-host-core.md) · 下游：[产品兼容](04-product-compatibility.md)

本阶段仅开放隔离的新会话。交付一次完整闭环：创建 → 提交 → 模型调用 → 宿主工具 → 模型回复 → 关闭 → 重开。禁止把 `Harness.open()` 放进现有 `runAgentTurn()` 或为每次 Prompt 重建执行存储。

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

1. 先识别格式与归属，检查版本和租约。只看历史用只读方式，不调用 `resume()`、`submit()` 或 `wait()`，后两者也能触发调度。不得把可写打开当成只读探测。
2. 获取写者排他权，准备 Registry、模型和原绑定恢复清单，再可写打开。对无法恢复的权限、插件或版本，在任何可触发任务的调用之前阻断；不得用当前配置替换。先验证打开期间的恢复写入不会发起外部操作。
3. 原子记录请求身份和业务关联，优先验证 `admit(tx, draft)`；断连复用 `requestId`，同键异输入拒绝。若无法同事务提交，先持久化可幂等关联的标识，再凭已提交状态对账，不建立第二份待消费输入。
4. 订阅 `watch()`，由初始视图与后续提交生成宿主状态。历史分页独立读取，不能用有限的 watch 窗口推算完整上下文。资源退役时停止新准入、关闭订阅和 Harness、确认存储释放，再交还写者权限。

## 2C · 模型、事件、重试

- **模型**：先接确定性假 Provider，再接 Tengen 模型服务。用 Pi `Models` 公开接口适配模型目录、推理等级、流式工具参数、usage、缓存、失败诊断、取消和压缩请求。保留[模型网络边界](../../adr/model-network-runtime.md)。通过受限代理在宿主解析凭据，不将 secret 写入任务或跨端事件；技术不可行时阻断，不改用环境变量兜底。
- **身份**：公共 Session ID 映射到存储和 Conversation；产品 Turn ID 关联 Submission、Run、Generation 尝试和 Tool Task。保留 `messageId`、文档 `entryId`、`toolCallId` 各自含义。不得假设一次输入恰好对应一个 Run。
- **事件**：未提交的进度仅供显示，以已提交结果确认历史、终态、用量与队列。工具进度可交错，结果按原调用顺序投影；失败保留部分输出和原因。每个 Turn 对外仅一个终态，完成后才允许释放和交付子代理结果。
- **重试**：传输层仅在未提交的安全边界内有限重试，Generation 重试由 Durable 在同一总预算下执行；禁用本后端重复的 Host 自动重试。取消、拒绝、已产生未知效果均不得被包装成新请求。

**放行**：从 RuntimeHost 走完闭环；断连重提无重复输入；重开与实时视图一致；两个进程争写仅一个成功；存储失败终止该实例并显式报错。失败时撤销新会话准入、停止调度，保留隔离库供核查，绝不把该库交给旧后端。
