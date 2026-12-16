# S3 · 保留产品策略和插件生态

[总计划](README.md) · 前置：[Host Core](02-host-core.md)、[会话后端](03-durable-backend.md) · 并行：[操作恢复](05-operation-protocol.md)

目标是存量插件不改源码、不重新打包、不扩大授权。兼容指同样的用户操作产生相同的可见结果与副作用，不只是 TypeScript 通过。保留 Desktop Plugin SDK、Manifest、Module Federation、原生 Extension 与现有 [Pi 兼容子集](../../../packages/coding-agent/src/extensions/pi-compat/contracts.ts) 的不同入口。升级执行内核不自动扩大 Pi 扩展兼容范围。

## 3A · 按 Tengen Turn 绑定，而非按 Pi 任务阶段重新选插件

1. 在准入时一次取得 [RuntimeSnapshot 与模型绑定](../../../packages/runtime-core/src/kernel/contracts.ts)。持久化可重建的版本引用、策略摘要和身份；句柄、闭包、原始凭据不入库。保留配置与资源版本直到关联的运行和等待全部结算。
2. Pi 的 Registry 可在阶段间刷新。适配器须按原 Turn 的绑定解析工具、MCP、Hook 和 Provider；新版本只用于后续 Turn。进程重启后版本不存在、身份改变或授权撤销，暂停相关工作并给出原因，禁止按同名工具替换。
3. 按[插件合同](../../plugin/conversation-and-agent.md)在 `before_agent_start` 前求值一次系统提示词 Provider；同一 Turn 重放已成功提交的效果。工具 handler 抛错、超时或非法结果不得提交 Prompt/Tool 修改。成功结果与效果需同事务提交，或凭唯一来源事件幂等应用，应用完才可发下一请求。
4. 每次模型请求重新物化可见工具、延迟激活、图片预算、Memory、知识、Skill 和消息投影。`tool_search` 在本 Turn 下一次调用生效；未加载、模式禁止、未授权是不同结果。隐藏上下文不得进入 UI 历史，裁剪不改写原始消息。

## 3B · 必须通过的行为对照

| Tengen 行为 | Durable 接点与实现约束 | 失败判据 |
| --- | --- | --- |
| 发送、排队、撤回、取回附件、暂停、排序 | 用 Inbox 与同一存储内的产品元数据表达；操作按 ID 与修订提交。不能只靠 `whenBusy` 对应同名方法 | 修改已消费输入、丢失附件、暂停时出队或重启重复投递 |
| 指定消息优先、安全停止、再次强停 | 按[执行检查点](../../adr/turn-execution-checkpoints.md)等待整批工具，停止优先于插队；强停绑定目标 Turn，不恢复临时控制意图 | 把首次停止当作 abort；等到下一请求发出才拦截；跳过压缩屏障 |
| Hook 与授权 | `beforeTool`/`afterTool` 调用现有 Hook 聚合与权限门。校验修改后的参数；等待唤醒重入不重复外部效果 | 插件异常改变原降级规则、策略校验异常却放行、审批可跨参数使用 |
| Stop、Todo、插件续跑 | `onYield` 早于最终停止复核；执行产品 Hook 前先检查本轮停止意图和队列优先级；Todo 优先于插件，同一停止点最多一条插件结果，会话内幂等 | 新旧循环都续跑，或错误、取消后错误地触发自然 Stop |
| 压缩、上下文溢出、Fork | Tengen 定预算、保留范围、摘要模型与 Hook；Durable 只提交一份压缩边界。压缩失败保持原可用上下文 | 重复摘要、分支串线、历史被截断或摘要请求计作用户消息 |
| 并发工具、MCP、嵌套执行 | 统一工具门，保留序号、阶段、结构化错误、`isError`、取消及结果引用；不可绕过 Host 直调 | 失效 handler 仍回写、丢失失败结果或并行工具重复落盘 |

[S0 对照](09-baseline-evidence.md) 已证实，直接用 `steer`、`compact()` 和 `terminate` 不能满足原合同。采用[版本化内核扩展](../../adr/durable-inbox-admission.md)，在同库保存修订、排序和屏障引用，由 Pi 唯一放置提交。显式 `continue` 与重置不是队列选择，Backend 必须在准入事务中检查活动压缩屏障；暂停期间的独立续跑不能带走未消费项。手动压缩必须等当前 Turn 结束，任务创建与关联之间发生故障时先核实身份，不重发摘要请求。禁止隐藏控件、第二条循环、直接改写内置状态或撤回后换 ID 重投。

## 3C · 插件执行与子代理

- 已有工具从 [Desktop 贡献服务](../../../apps/desktop/src/main/plugins/plugin-agent-contribution-service.ts) 进入，保留统一注册与撤销。Renderer 重载导致旧 handler 失效；新调用等就绪或明确失败。在途操作按 [S4](05-operation-protocol.md) 核对结果，不补发。无 UI 宿主不得假造成功或默认接受审批。
- [子代理合同](../../adr/subagent-master.md) 中的职责、作用域、并发预算、消息补充、结果序号仍由 Tengen 定义。将持久化父子等待、取消和运行状态映射到 Durable；原调度器不再另启同一任务。父级授权是上限，追加消息不能放大权限。只认最终执行回执，不按 `agent_end` 提前释放名额。
- 区分旧 [子代理恢复](../../../packages/runtime-subagents/src/recovery.ts) 与新 Task 恢复。旧快照中断不代表新提交；新父子关联必须可验证，缺链时不得补建一个子会话重复执行。Agent Team 的成员选择和协作规则不下沉给 Pi。

## 验收与退回

使用原包与假外部服务依次验证：`tengen-ui-design` 的动态工具、Prompt 与历史 Hook；`image-gen` 的一次性外部提交；`content-creation` 的技能与工具联动；`remotion-renderer` 的后台操作停止。另测一个已安装外部插件的授权拒绝、重载和卸载。禁止调用真实付费服务。

检查 [Turn 能力装配测试](../../../packages/coding-agent/test/runtime-core/turn-capability-session-assembly.test.ts)、[插件贡献测试](../../../apps/desktop/src/main/plugins/plugin-agent-contribution-service.test.ts) 与 [子代理恢复测试](../../../packages/runtime-subagents/test/coordinator-recovery.test.ts) 的旧行为，并新增贯穿完整会话的测试。任一已支持入口降级时，不开放对应新会话；保留原宿主路径，不要求作者改插件来绕过缺口。
