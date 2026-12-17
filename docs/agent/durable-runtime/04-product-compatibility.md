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

## M2 隔离实施与对照（2026-12-17）

基线 `da429303`，环境、最终门禁和是否放行见[总计划](README.md)。开发与故障试验仅针对隔离会话，不把原包的 SDK 测试当作整个 Desktop 经 Durable 执行的证据。

| 行为 | 核验结果与可复现场景 |
| --- | --- |
| 3A 原代次 | [产品组合](../../../packages/coding-agent/src/composition/turn/acquire-product-turn.ts)从已编译的 Runtime 能力取得原模型和工具声明，后端在原提交事务中用首个 Submission 关联 Turn。Provider、投影与提示词租约在首次异步等待前捕获。实际执行者只取[本轮请求帧](../../../packages/runtime-pi-durable/src/product.ts)，而非按名字重新找当前实现。普通换代只影响下一轮。恢复需要原版本和策略指纹，不能用当前同名对象补位。 |
| 3A 插件与 Hook | [完整产品会话](../../../packages/coding-agent/test/durable-backend/product-turn.test.ts)连接 RuntimeHost、产品 Composer、插件运行时、原生扩展、Todo、Hook 与 Pi SQLite。覆盖 `tool_search`、Prompt、图片/附件、隐藏上下文、卡片、工具错误、改参重验与策略异常、续跑顺序；[效果恢复](../../../packages/coding-agent/test/durable-backend/effect-recovery.test.ts)核对来源、已消费续跑和正常新轮。普通 Kernel 不启用暂存。 |
| 3B 操作控制 | [后端产品会话](../../../packages/runtime-pi-durable/test/product.test.ts)：附件在原 Inbox 的 InputEntry，暂停、按修订取回/排序、过期拒绝、优先点击顺序和定向强停。原生 `abortSubmission` 不接受外层事务；先锁定原 ID 的放置，再判断撤回回执；强退后冻结未决输入。`onYield` 检查停止与积压，续跑幂等键摘要在最终接受边界提交。显式继续不消费暂停项，不能越过压缩或未确认操作。 |
| 压缩与分支 | 同套件覆盖手动屏障、仅剩压缩时停止、溢出成功/拒绝、异步完成 Hook 与新准入互斥。自动摘要由产品给出预算与摘要策略；手动策略切点不符时拒绝，不能走默认摘要兜底。[同族 Fork](../../../packages/runtime-pi-durable/src/fork.ts)由可信目录分配逻辑路径，沿用一个写者和原库，逆序并行工具按物理水位完整继承。另有 [Pi 原生分支](../../../packages/runtime-pi-durable/test/fork/fork.test.ts)验证压缩前后两条支线、跨支拒绝与重开零重发。 |
| 3C 原包矩阵 | 依次从四个 preset 的原 `activate` 入口调用，用 SDK 和外部服务替身：[设计插件](../../../packages/plugins/presets/tengen-ui-design/test/agent-turn.test.ts)动态工具、Prompt、历史 Hook；[生图](../../../packages/plugins/presets/image-gen/src/image-tools.test.ts)一次受理及丢回执；[内容创作](../../../packages/plugins/presets/content-creation/test/runtime.test.ts)技能与读改冲突；[渲染](../../../packages/plugins/presets/remotion-renderer/test/render-cancel.test.ts)查询、取消、收尾。分批 21、20、22、5 项，共 12 文件 68 项，未修改插件业务、清单或 SDK。 |
| 3C 外部归档 | [安装与激活](../../../apps/desktop/src/main/plugins/plugin-agent-activation.test.ts)在隔离目录实际安装归档，验证拒绝、重载、撤权、在途结果和卸载重装。工具、续跑和 Prompt 只用调用期间持续拥有的 effect 权限；[真实 Hook 聚合](../../../apps/desktop/src/main/plugins/coding-agent-hook-adapter.test.ts)在运行时确定终态后释放，不能按单个 Stop 回调释放。 |
| 3C 子代理 | [父子合同](../../../packages/runtime-pi-durable/src/children/children.test.ts)和 [RuntimeHost 闭环](../../../packages/runtime-pi-durable/src/children/backend.test.ts)共 28 项。原生后台 Task 独立绑定；覆盖父级上限、撤权、追加、取消、预算、成功序号、成批通知、子响应先到而提交未到、缺链拒绝。根历史不投影子模型消息。旧恢复器不参与新任务。 |

### 复审反例与放行限制

- 以下行号为修复前测试位置。产品请求第二帧末项原第 76 行为 `user` 而非 `toolResult`，第 83 行合法 void 工具报错，第 129 行非法 Prompt 效果使 Turn 失败，第 186 行策略私有异常进入失败 Hook。模型帧测试原第 135、146 行分别选到了新代、未释放已取得的 handler。修复后逐项复测。
- 真实 Hook 测试原第 35、38 行分别收到 `old,new` 和空释放记录；现续跑仍用 `old`，未订阅 Stop 也能释放。外部安装测试原第 136、137、158、173、192、193 行可复活旧贡献或旧授权；复审再现第 156、184、205、228 行的权限追授、卸载拒绝、复制期间撤权和自有 Prompt 块写权限缺失。
- 后端测试原第 249、254 行分别在只排压缩时未暂停、指定 `C,B` 后仍按 `A,B,C` 消费。撤回附件原在输入恢复第 18 行对 Chord 草稿报 `DataCloneError`；现物化经校验的 JSON。子代理原第 299 行撤权仍执行一次，已在实际调用前再检查。
- 后续复核从两个实际安装入口复现原第 326、333、337 行的二次授权。现在首装用宿主私有的确认信息，升级不在目录返回后按清单重新授予。后端产品测试原第 146 行非法上下文仍进入队列、第 157 行模型预算错误漏释放、第 355 行按逻辑路径离线读取分支失败；修正后 18 项通过，包括暂停中独立继续、分支错误身份和错误路径拒绝。分支预检逐一核对所有者、版本、父边、切点和目录唯一性，投影只加载切点前的父输入。
- 继续前移撤权时刻，在读取与解压前暴露显式授权覆盖（安装测试原第 421 行），并复现原第 447–448、471 行旧写者覆盖同版本或卸载后复活。现于第一次异步读取前捕获原登记，私有暂存后核对安装代次，再发布到用户版本目录。原第 512、523–526 行覆盖错误来源及发布与回滚双失败；后者必须保留旧包并报告位置。该保护只覆盖本进程安装，不能推导出跨进程安装互斥或掉电事务性。

### 本轮补验

- **异步队列**。[RuntimeHost](../../../packages/runtime-core/src/runtime-host/runtime-host-session-operations.ts)优先等后端的可选命令回执；未声明时才使用 Kernel 同步实现。[原 IPC](../../../apps/desktop/src/main/ipc/session-queue.test.ts)保留 8 个通道；[Renderer](../../../apps/desktop/src/renderer/domains/conversation/hooks/useQueueCardModel.test.tsx)不再提前移除或排序。修复前 IPC 第 82、104 行与 Renderer 第 68、70、72 行失败。首个压缩命令原在产品测试第 148 行抛同步路径不支持。清空只冻结 ID，并逐个验证 `abortSubmission`；[故障用例](../../../packages/runtime-pi-durable/test/queue-recovery.test.ts)在首个真实 SQLite 提交后退出 77，重开只核销原集合，旧历史和新消息保留。
- **队列复审**。以上故障测试原第 31、61、88、127 行分别复现跨压缩屏障错发、摘要拒绝关闭会话、后续绑定失败吞取回草稿、清空后永久暂停。现在提交内核对优先目标，确认摘要拒绝才发 `compaction.end` 失败回执并继续，已撤回的草稿不依赖下一轮准入，在途与遗留未决操作分别处理。原四例独立复核通过。
- **原效果恢复**。[暂存](../../../packages/coding-agent/src/plugins/runtime/tool-effect-commits.ts)把已校验的 Provider 和工具效果作为同库候选，不能据候选执行。显式继续时按原 Turn、Task 所有者、成功 Entry、调用 ID、贡献和策略代次[重新核验](../../../packages/runtime-pi-durable/src/effects.ts)，按物理提交顺序重建。产品测试原第 78 行重开后缺少 `approved-effect`。效果测试原第 29 行请求 7 次而非 4 次，第 69 行接受错源 Provider，第 83 行重复求值。现无键请求依原轮、插件、来源、序号派生键，已消费项按提交摘要跳过，不吞下一条；普通新轮不继承。另在真实 Worker 的普通插件 Entry 刚提交时强退，重开后原工具开关仍生效，进程外记录 handler 只执行一次。
- **后台子任务**。派发同事务建立 Conversation 所有的后台 Task 和它持有的子会话。父工具先返回 ID，子轮按原角色、模型、思考级别、工具和作用域约束独立取得凭证；追加沿原身份，失败清理已排队追加。按成功提交编号，通知先认领再发布，单批发布失败不影响其他批次，正文仍可查询。真实进程分别退出于绑定中、模型在途及认领后；只有归属可证且未发出请求或已结算的路径可以继续。未确认的模型或普通工具不得重发。前驱刚终态的精确窗口用存储记录重放，不冒充进程强退。
- **子任务复审**。父子测试原第 105、266、275、280、575 行分别复现非后台、终态前驱误拒、同一子会话突破排队上限、失败后执行陈旧追加、整条子链缺失仍放行。宿主测试原第 95、136 行是首批回调异常中断发布和等待凭证期间撤权无法收尾。四项独立复审反例修正后已按原条件复核。通知是认领后至多一次，不承诺宿主崩溃后可靠重投。
- **原包会话**。[Desktop 六个流程](../../../apps/desktop/src/main/plugins/durable-plugin-runtime.test.ts)使用原声明入口与实际注册、贡献、授权、调用和释放。设计同轮开闸、下轮 Prompt、历史 Stop；生图按需加载、回执断开、重开同键不重发；内容创作用 `invoke_skill` 激活，验证编辑冲突与回读；原渲染工具取消、查询、清理，另有 [Worker 重开](05-operation-protocol.md#原插件与混合批次)。外部归档实际安装、加载期拒绝、升级、禁用、撤权再授权拒绝迟到回执、卸载。Vite 只预载原模块，逐例激活并检查清理；未改原插件业务、SDK 或全局超时。

**验证环境**：Windows 上有一次在原包临时安装目录发布时 `renameSync` 返回 `EPERM`（目录服务原第 336 行）。相同用例单独重跑成功，后将测试目录移至仓库内更短的独占路径并逐例检查卸载，未加入生产重试。无法据此确认临时文件锁或路径长度是唯一原因。

**适用范围**：以上为隔离装配。窗口传输、模型、媒体和计费等外部边界用替身，不代表实机 Electron/MF 重载、所有 MCP 与嵌套场景、全角色配置和 Todo 面板、多级或跨库 Fork 已验证。旧开发期无原来源证明的记录不自动认领。没有可验证绑定的入口仍走原宿主，不把授权失败转成备用直调。
