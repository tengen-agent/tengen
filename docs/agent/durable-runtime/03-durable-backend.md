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
