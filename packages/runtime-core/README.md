# @tengen/runtime-core

Runtime contracts and host integration for Agent sessions.

The root entry exposes the production `RuntimeHost`, the Kernel-backed Runtime
Session implementation, and stable host contracts. Kernel primitives remain
available through the explicit `@tengen/runtime-core/kernel` entry.

`runtime-core` and the `runtime-storage`, `runtime-tools` and `runtime-mcp`
protocol packages form the portable Runtime boundary. Concrete filesystem,
process, persistence and transport behavior is supplied by a platform
implementation such as `runtime-node`; the current `coding-agent` product
composition is Node-oriented and is not part of this portable boundary.

## What It Owns

- session lifecycle facade (`createSession`, `prompt`, `promptWhenAvailable`, `continue`, `abort`)
- runtime-safe event contract for hosts
- product-neutral `session.extension` observations with typed in-process tokens and opaque host payloads
- state snapshots and session history listing
- isolated Session state machine, Typed Turn Pipeline and Feature Compiler under `./kernel`
- process-level peer Agent Definition registry with immutable revisions, leases and dynamic Source synchronization under `./agents`
- one `RuntimeHost` lifecycle root that owns Conversation Sessions, factory-created Backends, the Agent control plane and a directly injected root Observation Port
- dynamic main-Agent Backend admission with immutable generations: Backend replacement/removal blocks only new Sessions while existing Sessions retain their generation lease
- product-neutral Runtime Configuration Center under `./configuration`, including Definition revisions/leases,
  Source-owned dynamic Layer generations, ordered resolution and immutable snapshots
- peer Agent Instance/Session routing with isolated capability compilation, Session Extensions and explicit next-Turn rollout
- standard Session Extension-to-RuntimeHost adapter for typed endpoints and late-subscriber initial observations
- type-safe, failure-isolated observation ports, hierarchical Hub routing and scoped Agent/Session/Turn identity under `./observation`
- privacy-safe `runtime.host.lifecycle` / `runtime.active-session.lifecycle` observations for Session maintenance,
  listener isolation, transition cleanup and owned-resource shutdown failures
- acquire/release Runtime Snapshot lifecycle with atomic Feature-topology switching
- per-model-call prompt and tool materialization through Model Call Contribution Providers
- `AgentCoreTurnEngine` adapter for the `@tengen/agent-core` model and tool loop
- session-owned steering/follow-up queues with configurable consumption modes
- Kernel-backed Runtime Session for prompt/continue/abort, mapped events and repository-backed state
- synchronous Runtime message/state projection with genuine lifecycle, workspace and core session ports
- runtime-owned Conversation Document and synchronous Runtime history projection
- explicit create/resume paths with fail-closed interrupted Turn recovery and optimistic versioning
- narrow RuntimeHost Turn Control, Event Stream and State Read ports implemented by the canonical Kernel backend
- port-only RuntimeHost session assemblies with no raw product session handle
- runtime-owned, backend-neutral session creation requests
- backend-provided Session Identity/Lifecycle and read-only History ports
- backend-provided History Controller for guarded edits, branches, forks and session naming
- backend-provided Model Controller for selection, thinking level and session-scoped auth refresh
- backend-provided read-only Model View for input capabilities and peripheral model selection
- Runtime Session model fact source with abstract catalog/credential ports and immutable per-Turn model binding
- backend-provided Host Interaction binding without exposing product extension UI protocols
- backend-provided Workspace View and Execution Controller without exposing SessionManager or custom tool types
- backend-provided Background Work controller plus an optional, typed Session Extension host bridge
- backend-provided Session Configuration Controller for input queue modes, plugin runtime configuration and agent mode
- process-level Session Catalog, direct file history reader and shared model controller ports
- runtime-owned tool execution and policy contracts
- explicit safe default capability definitions and product-neutral retry coordination
- reusable Context usage tracking and clock-injected consecutive-failure protection without prescribing a compaction policy
- host ports for path normalization, directory preparation, queue snapshot persistence and sandbox grant storage

## What It Does Not Own

- provider implementations
- terminal UI
- Electron IPC wiring
- business-specific APIs or permissions
- filesystem, operating-system path policy, AsyncLocalStorage or other Node.js platform implementations

## RuntimeHost Internal Ownership

`RuntimeHost` is the only public composition root and compatibility facade. Its internal collaborators are deliberately
not exported as alternative hosts:

- Agent installation owns the cross-registry Definition/Backend transaction.
- Session lifecycle owns create, initialization rollback, disposal and pending-creation admission.
- Session directory owns stable keys, canonical/retired identity aliases and active path lookup.
- Session event relay owns replay buffers, subscriptions, running projection and observer isolation.
- Session operations own online commands over typed Session ports; the catalog facade owns offline reads and mutations.
- Host interactions, queue sidecar persistence and ordered retryable shutdown each have one state owner.

会话后端可通过 [Session Ports](src/runtime-host/session-ports.ts) 分别声明持久化归属。`modelRestoration: "backend"` 表示装配时已处理默认模型，宿主不再从最后一条助手消息猜测；`queuePersistence: "backend"` 表示队列由后端持久化，宿主仍投递队列事件，但不读写或删除该会话的旁路快照。两者缺省时分别沿用历史推断和宿主旁路，不影响其他会话。

The root class wires these owners and forwards the existing `SessionFacade` contract. Product and platform compatibility
fields are quarantined in the Session request factory instead of being spread across lifecycle code.

### 队列修改的确认边界

需要等待修改结果的宿主通过 `RuntimeHost` 调用 `removeQueuedMessageAsync`、`recallQueuedMessageAsync`、
`reorderQueuedMessagesAsync`、`queueSessionContextCompactionAsync`、`clearQueueAsync`。最后一个参数可传
`getQueueState(sessionId).revision`；省略时从命令入口的当前快照取值，不代表此前展示给用户的版本。
`RuntimeHostSession` 也可直接使用 `queueContextCompactionAsync` 和 `clearQueueAsync`。压缩回执表示已入队而非摘要已完成。

后端通过 `RuntimeSessionQueueController.commands` 提供整组 `RuntimeSessionQueueCommands`。支持修订的后端须在
提交时再次校验，并仅对本次选定的条目操作；清空不能删除后来加入的输入。命令失败直接拒绝，不以同步端口重试。
未提供命令端口时使用原同步队列实现（Kernel 保留原有旁路持久化语义，不额外承诺磁盘写入）。没有修订的队列
不接受显式修订。原同步 API 和 `SessionFacade` 不变，不能用同步调用确认异步后端的持久提交。

### 窗口历史订阅

`RuntimeHost.getHistoryWindowVersion(sessionId)` 从活动会话已加载的文档读取 `sessionId`、`journalVersion`、
`documentRevision`、`activeLeafId`。`attachHistoryWindow(sessionId, handler)` 与 `attach` 一样在一个同步步骤内
注册并回放当前整轮，但只返回上述 `version`、`unsubscribe` 和可选 `runningTurnId`，不生成完整历史。
没有文档视图的后端两者都返回 `undefined`，不会安装窗口订阅或发送回放，调用方可使用原 `attach`。
快照读取失败会撤销订阅并抛出异常，调用方须丢弃该次已缓冲的回放。不存在或已释放的会话仍报错。

窗口读取方须另行确认数据源身份，并比对文档版本；版本号不能代替文件世代、内容校验或事件序号。
应用快照时先排除 `runningTurnId` 对应的消息，再按顺序消费缓存的回放和后续事件。

## Who Depends On It

- [packages/runtime-node](../runtime-node)
- [packages/coding-agent](../coding-agent)
- [packages/runtime-desktop](../runtime-desktop)
- [apps/cli-host](../../apps/cli-host) and [apps/desktop](../../apps/desktop)

## Main Exports

- `RuntimeHost`
- `RuntimeHost.agents` for the built-in `RuntimeAgentRuntime`, Definition Registry, Instance/Session routing, revision leases and Source synchronization
- `RuntimeHost.agentBackends` and `RuntimeHost.installAgent()` for transactional dynamic admission of heterogeneous main-Agent Backends
- `@tengen/runtime-core/configuration` for configuration Definition/Source revisions, ordered Host layers, validation codecs and immutable resolved snapshots
- `@tengen/runtime-core/observation` for domain-owned tokens, scoped publishers, lossless Publisher-to-Port forwarding,
  hierarchical/dynamic Hub routing, safe Session projection and arbitrary telemetry adapters
- `RuntimeHostSessionBackend` and `KernelRuntimeSessionBackend` for composition-root session creation
- `RuntimeAgentSessionAssemblyBackend` and `RuntimeAgentInstancePool` for the standard multi-main-Agent Host path,
  revision-pinned instance sharing and retryable ownership cleanup
- `RuntimeSessionCreateRequest` for backend-neutral creation without SessionManager, custom tools or ModelRegistry
- `RuntimeSessionTurnControl`, `RuntimeSessionEventStream` and `RuntimeSessionStateReader` core host ports
- `RuntimeSessionIdentityLifecycle` and `RuntimeSessionHistoryReader` for host-owned identity/location facts, disposal and history projection
- `RuntimeSessionHistoryController` for guarded history mutation and live-session naming
- `RuntimeSessionModelController` for model selection and model-related write configuration
- `RuntimeSessionModelView` for current/available models and credential lookup without exposing the registry
- `RuntimeSessionHostInteraction` for rebinding confirmation and sandbox-grant capabilities
- `RuntimeSessionWorkspaceView` and `RuntimeSessionExecutionController` for cwd lookup, busy-state guards and mode changes
- `RuntimeSessionBackgroundWorkController` for background/subagent host state
- `RuntimeSessionExtensionHost` and typed Session Extension endpoint tokens for product-owned host commands
- `SessionExtensionObservationToken` and `sessionExtensionObservation()` for product-owned host observations
- `SessionExtensionInitialObservationSource` for extension-owned late-subscriber state replay
- `RuntimeSessionConfigurationController` for dynamic session configuration without exposing the legacy session
- `RuntimeSessionCatalog`, `RuntimeSessionFileHistoryReader` and `RuntimeSharedModelController` for process-level services
- `RuntimeHostSessionAssembly` and `RuntimeHostSessionBackend` for explicit port-only composition-root capability delivery
- `RuntimeSession` and `RuntimeSessionCoreAssembly` for Kernel-backed session execution and host capabilities
- `RuntimeTurnRetryCoordinator`, `ConfigurableRuntimeTurnRetryPolicy` and `withRuntimeHostSessionRetry` for
  product-neutral retry state, backoff, cancellation and host event ordering
- `RuntimeContextUsageTracker` and `ConsecutiveFailureCircuitBreaker` for reusable Context state and failure protection;
  products still own document projection, token estimation and compaction algorithms
- `RuntimeSessionProjection` for synchronous Conversation Document and host state projection
- `RuntimeModelRuntime` and `RuntimeModel` for shared Controller/View/State/Turn model state
- `@tengen/runtime-core/conversation` for the tree-shaped history read model, reader port and host history projection
- `@tengen/runtime-core/failures` for the browser-safe structured failure contract and untrusted-boundary reader
- `resumeAgentSession` and `ConversationRecoveryPolicy` for recovery without model or tool replay
- `RuntimeSessionObservationEvent` and Kernel-to-`SessionEvent` adapters, including provider/model cache observability on `usage.update`
- generation and agent tracing projections for prompt-cache hit rate, write rate, and observation coverage
- session event and state contracts from `src/contracts.ts`
- shared runtime error helpers
- `@tengen/runtime-core/kernel` for the new `AgentSession`, `TurnPipeline`,
  `RuntimeCapabilityDefinition`, `FeatureCompiler`, `RuntimeCapabilityComposition`,
  `AtomicRuntimeSnapshotProvider`, `AgentCoreTurnEngine`, `createDefaultRuntimeCapabilityDefinition()` and Port contracts

## 失败诊断与自动重试

`RuntimeFailure.details` 可携带 `faultLocation`、`api`、`transport`、`durationMs` 和 `firstEventMs`。
历史回放按字段校验这些可选值，不推断缺失的传输方式或耗时，不展示原始响应和地址。
`retryable` 表示重试资格；宿主策略决定停止后，最终 `error`、失败回执和已启动重试的
`retry.end.failure` 另带 `retryAttempts`（不计退避中尚未执行的尝试）与 `retryStopReason`。
每次尝试的 `turn.failed` 先于策略决定写入，历史只展示记录中已有的诊断，不根据相邻回合猜测重试结果。

## Minimal streaming API

The scoped API subscribes before prompting, so callers do not need to coordinate
`createSession`, `subscribe`, `prompt`, and teardown themselves:

```ts
const conversation = await runtime.createConversation({ cwd });

for await (const event of conversation.stream("Summarize this project")) {
  if (event.channel !== "assistant") continue;

  // The normalized @tengen/ai AssistantMessageEvent stays at the top level.
  // Runtime adds metadata but does not remap its type or payload fields.
  if (event.type === "text_delta") process.stdout.write(event.delta);
}
```

Session lifecycle, queue, tool execution, usage, extensions, and Runtime errors
remain separate `SessionEvent` variants. Live and replayed stream events carry a
session-local `sequence`; subscription setup snapshots do not.

Use ordinary `prompt()` for interactive input that should reject or follow the
configured `steer` / `followUp` behavior while a Turn is active. Product
orchestrators that must keep one durable task bound to one complete Runtime Turn
can use `promptWhenAvailable()`: it waits for the real active Turn to release,
then admits the request atomically. `PromptRequest.context` is committed with
that same Turn before its user message; callers must not emulate this by issuing
a separate context write followed by a prompt. Cancelling while still waiting
only cancels the waiting request; after admission it cancels the admitted Turn.

## Multi-Agent Definition Example

每个 Definition 是平级主 Agent，不是由某个主 Agent 派发的子任务。代码、配置文件、Plugin、数据库或远端控制面
最终都发布同一种 Definition revision：

完整的创建流程、可运行示例、配置文件 Source、Tool/MCP、动态 rollout、缓存和可观测接入方式见
[《自定义 Agent 指南》](./docs/custom-agents.md)。仓库内可直接运行的平级 Agent 隔离与 revision rollout 场景见
[`examples/multi-agent`](./examples/multi-agent/)。

```ts
import { RuntimeHost } from "@tengen/runtime-core";
import { defineRuntimeAgent } from "@tengen/runtime-core/agents";
import { createDefaultRuntimeCapabilityDefinition } from "@tengen/runtime-core/kernel";

const reviewer = defineRuntimeAgent({
  id: "reviewer",
  createInstance: ({ observationPublisher }) => ({
    prepareSession: ({ observationPublisher: sessionObservations }) => ({
      capabilities: createDefaultRuntimeCapabilityDefinition({
        instructions: [{ id: "reviewer.base", content: "Review the change.", priority: 0 }],
        features: [reviewTools, reviewMcp],
        contextStrategy,
        toolPolicy,
        observationPublisher: sessionObservations,
      }),
      modelBindingProvider,
      sessionExtensions: [reviewStateExtension],
    }),
  }),
});

const host = new RuntimeHost({ observationPort });
host.agents.registry.upsert({ source: { id: "code", revision: "2026-08-25.1" }, definition: reviewer });
```

后续 `upsert` 生成新 revision：新 Instance 获取新定义，已经运行的 Instance/Session 保持旧 revision；只有显式
`session.rolloutToLatest()` 才从下一 Turn 原子切换可热换能力。配置文件不能直接序列化 Tool handler 或 MCP
连接，宿主应先完成 Schema 校验和组件引用解析，再通过 `RuntimeAgentDefinitionSource` 发布完整定义；Runtime
Core 不读取文件或动态加载模块。

向已经运行的 Host 增加需要独立 Backend 的主 Agent 时，使用 `host.installAgent({ source, definition,
createBackend, catalog })`。Definition 与 Backend 在同一安装事务中发布；新 Backend generation 只供后续 Session 使用，
已有 Session 持有旧 generation lease，直到成功关闭后才回收。若多个 Agent 共用同一个通用 Backend，则继续只动态发布
Definition，不必为每个 Agent 创建 route。

完整 Host 会话通过 `RuntimeAgentSessionAssemblyBackend` 选择 Agent，原生 Conversation 可选持久化稳定
`agentId` 供 Catalog 恢复路由；revision 与 Instance identity 不进入持久化格式。

## Default Prompt Cache Layout

基础 Agent 不需要实现 `ModelCallFrameComposer` 才能获得稳定的系统提示词缓存前缀。Runtime 根据内容产生阶段自动
推导缓存布局：

- `RuntimeCapabilityDefinition.instructions` 与 Feature 编译期 instructions 在当前 Session Snapshot generation 内
  默认 `stable`；
- `ModelCallContributionProvider` 在模型调用期产生的 instructions 默认 `volatile`；
- `InstructionBlock.cacheability` 可显式覆盖默认值；
- Runtime 保持现有 `priority + id` 排序，只计算开头连续的 stable blocks，绝不为扩大缓存前缀重排 Prompt；
- 自定义 Composer 显式返回的 `systemPromptStableLength`/block layout 优先。非法元数据降级为不缓存，并发布
  `runtime.prompt.cache-layout-issue` warning Observation，而不会中断模型调用；
- `instructionOverride` 清空缓存断点；Agent revision rollout 从下一 Turn 建立新的 Snapshot 与缓存 generation。

因此只有静态 instructions 的 Agent 默认缓存整个 system prompt；稳定 instructions 后追加调用级动态内容时，Runtime
自动只缓存前面的连续稳定区。若动态 instruction 以更低 priority 排在开头，Runtime 会保守地产生 0 长度前缀，调用方
可以调整业务顺序或在能够证明其跨 Turn 不变时显式声明 `cacheability: "stable"`。

## Extension and Observation Boundaries

| 变化类型 | 使用边界 |
| --- | --- |
| Prompt、Tool、MCP、上下文与模型调用级动态能力 | `RuntimeCapabilityDefinition`、Feature 与 Contribution Provider |
| Prompt 缓存稳定性例外 | `InstructionBlock.cacheability` 或最终 `ModelCallFrameComposer` layout |
| Tool 授权或会改变行为的决策 | Tool Policy 或领域 Typed Interceptor |
| 手动上下文压缩 | `RuntimeCapabilityDefinition.manualCompactionStrategy` + Snapshot admission；Session Controller 负责取消与提交 |
| 已授权记录的瞬时摘要 | `RuntimeCapabilityDefinition.contextSummaryStrategy` + Snapshot admission；不读取或改写 Session 文档 |
| Session 状态、服务、端点、持久化参与者与 continuation | Session Extension |
| Definition 的代码/文件/Plugin/远端动态发布 | Definition Source + Registry revision |
| 日志、Trace、Metrics、JSONL 或 UI 诊断 | 只读 `RuntimeObservationHub` + `RuntimeObservationPort` Adapter |

基座不提供可任意修改共享上下文的通用 `next()` middleware。只读 Observer 必须失败隔离；会改变执行结果的逻辑
必须进入显式 Policy、Interceptor、Feature 或 Extension 合同。模块可从非所有权
`RuntimeObservationHubView.publisher()` 取得 scoped Publisher，把自己创建的 RuntimeHost、活动 Session 切换器或其它
子模块汇入同一个 Hub；关闭子模块不能关闭 Hub。`Profile`、Persona 和 Mode 属于具体产品，产品在
创建 Definition 前把它们解析为普通 Instruction/Feature，不能向 Runtime Agent 合同下传。

手动压缩使用 `reason: "manual_compaction"` 获取 Snapshot，并调用该次绑定的摘要策略及提交回调。
同一对象若同时实现自动压缩、模型上下文投影和手动压缩，必须在对应 capability 字段显式注册同一 owner；
Runtime 每次 acquisition 只绑定、释放一次。Session 的自动压缩开关仍由 Session 级控制面拥有，
不能用一个可变的“最近绑定”对象向手动压缩传递上下文。未声明动态 binder 的旧静态手动实现仍可直接使用；
动态实现未注册进 Snapshot 时明确失败，不回退到未绑定执行。

`summarizeSessionContext()` 与手动压缩不是同一操作：调用者必须先完成权限和业务投影，再提交明确的
`SessionContextRecord[]`。Runtime 只绑定该次 Snapshot 的模型/凭证、传播取消并释放资源，不加载 Conversation、
不选择历史边界、也不提交 compaction entry。这样 Team、索引或其它产品可以复用摘要基础设施，而不会把各自的
可见性规则下沉到通用 Runtime。
