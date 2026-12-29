# Runtime Subagents

`@tengen/runtime-subagents` 是与产品和宿主无关的子代理调度内核。

## 职责

- 管理子代理身份、状态、快照和恢复状态；
- 执行 FIFO 排队和并发限制；
- 通过 Child Factory/Handle 驱动创建、继续、打断和释放；
- 执行子代理生命周期钩子；
- 协调 `wait` 与自动通知之间的恰好一次交付。

## 非职责

- 不创建 Coding Agent `RuntimeSession`；
- 不加载模型、Tool、MCP、Skill、知识库或上下文；
- 不持久化 Conversation；
- 不定义 `explorer`、`workflow` 等产品 Profile；
- 不认识 Todo 等产品 Session Extension 的初始化、订阅或投影字段；
- 不生成包含具体工具名的模型可见提示文本。

上述能力由产品组合层和对应 Runtime 包实现。`runtime-subagents` 通过
`SubagentChildFactory`、`SubagentLifecycle` 和观察回调接收这些能力。

## 内部结构

- `SubagentCoordinator`：公开端口门面和依赖组合；
- `SubagentDispatcher`：跨子代理准入、批量派遣和终态补位；
- `SubagentRun`：单个子代理状态、Child Handle 和生命周期的唯一所有者；
- `SubagentPool`：记录索引、并发槽位和 FIFO 队列的统一所有者；
- `recovery`：恢复数据的纯校验与规范化；
- `SubagentDelivery`：generation 交付声明、等待者和通知批次；
- `SubagentTypeRegistry`：运行时可变的子代理类型目录。

子代理执行是长生命周期并发状态机，不是线性管道。无状态的数据投影可以使用管道组合，状态转换则必须由上述单一所有者维护。

架构守卫要求 Coordinator 不得直接操作 Child Handle 或修改 Snapshot 状态，并阻止已退役的 Store/Scheduler/Internal 所有权文件重新出现。

## 稳定身份与追加

- `spawnMany` 可为每项传入 `reservedId`：受理、排队、创建、后续执行保持同一 ID，工厂必须返回同一 `sessionId`。提供预分配身份的批次不再替换同类历史；不传的旧批次仍支持复用已完成任务名。
- `SubagentCoordinator.setMaxConcurrent(n, maxQueued?)` 调整本会话并发与排队上限。省略第二项保留现有排队策略，旧宿主默认不额外限队。`capacity()` 返回实际占槽数、等待任务数及剩余容量；同一个任务的续做进入全局队列后只计一次。增加后立即按 FIFO 补位，降低时不打断在途任务。旧 `spawn` 满员仍报错，带预分配身份的单派满员则进入同一队列。
- `append(id, message, "queue" | "immediate", title?)` 追加任务。`queue` 在当前轮正常结束并交付终态快照之后重新竞争全局名额；`queuedCount` 可选，省略表示无待启动追加。排队期间的标题随对应任务启动更新。终态追加复用既有会话，未曾创建句柄且无可重开记录时拒绝。
- `immediate` 在启动前合并到即将执行的提示词。运行中的 `tryInject` 仅在确认本轮已消费时返回 `true`；返回 `false` 须保证不再消费，内核改为排队。宿主必须在本轮结束时完成确认；不支持确认时直接排队，抛错时交给调用方处理，不盲目重投。旧 `sendMessage` 和 `followUp` 接口保持独立语义。
- 批次自动通知保留各成员首次终态，后续执行不再属于原屏障。失败、中断及恢复时取消未启动的追加，不自动重放。宿主负责读取本轮正文与持久化，不能以 `generation` 代表成功结果数。

- 宿主调用 `retryFailed(id, expectedGeneration)` 恢复有会话记录的最新失败，不能使用任务名或路径替代 ID。受理后沿用 FIFO 预算，等待旧句柄释放再重开；新句柄必须实现 `retry()` 并返回真实执行回执，不会用 `prompt` 模拟重试。自动退避事件只更新 `retryAttempt`，不构成终态。

## 验证

在本包目录运行 `pnpm run test`。仓库质量门禁还会检查本包的 workspace
依赖和工具协议残留，防止产品实现反向进入调度内核。
