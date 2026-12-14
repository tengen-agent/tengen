# 工具计时：分离参数生成和执行，随结果有序持久化

状态：采用

## 背景

工具执行结束时会话流中已有执行耗时和阶段，但 Kernel 以前只提交工具结果。对话完成时主动刷新历史，或重新打开会话后，工具行就失去了耗时。写入和编辑还可能花很长时间生成参数；仅展示实际执行时间无法解释用户看见的等待。

## 决策

- [Agent](../../packages/agent/src/engine/run-agent-turn.ts) 在消费工具参数流时，用与执行器相同的毫秒时钟记录 `observedAt`，不依赖异步订阅者收到事件的时间。[Runtime 投影](../../packages/runtime-core/src/kernel/stateless-agent-core-turn-engine.ts) 在单次模型响应内按内容索引记录 `toolcall_start` 或首个 `toolcall_delta`，在 `toolcall_end` 绑定最终调用 ID。进入下一次模型调用时清空，避免重试或复用索引时串用。只有起点时保留起点，不推测生成结束时间；没有流式边界时只记录执行信息。
- `tool.start`、`tool.end` 和历史 `tool_timing` 可带 `generationStartedAt`、`generationEndedAt`。`startedAt` 和 `durationMs` 仍指工具实际执行区间，`phases[].atMs` 仍相对 `startedAt`。展示层可用 `startedAt + durationMs - generationStartedAt` 计算写入和编辑的总等待；生成结束到实际执行之间是调度等待。并行调用会重叠，不按各工具总耗时求和计算整轮耗时。
- 工具完成观测按完成顺序发布，计时和结果一起按原始调用顺序出队。[TurnPipeline](../../packages/runtime-core/src/kernel/turn-pipeline.ts) 将 `message.appended` 与紧随其后的隐藏 `context.appended` 批量追加。隐藏记录使用 `tengen.tool_timing`、空正文、`modelVisible: false` 和 `display: false`；仅保存经过[校验](../../packages/runtime-core/src/tool-timing.ts)的调用标识和计时字段，不复制参数、输出或凭据。没有实际提交工具结果时不单独写计时。
- [历史投影](../../packages/runtime-core/src/conversation/history-projection.ts) 只对匹配父工具结果的隐藏记录恢复 `tool_timing`，忽略损坏或错配的元数据。旧的原生 `tool_timing` 继续可读。新记录复用现有磁盘结构，不批量迁移；旧会话没有记录的时间无法补造。

## 备选方案和后果

仅缓存实时事件无法跨重启恢复。把计时写进工具返回数据会混淆运行时元数据和模型上下文；扩展严格校验的磁盘事件字段还会破坏旧读者。隐藏记录增加一个文档节点和日志序号，分支与续接沿用既有上下文记录机制。工具计时不增加模型消息，也不使工具执行等待界面刷新；旧读者可以解析存储格式，但不一定显示新记录的耗时。
