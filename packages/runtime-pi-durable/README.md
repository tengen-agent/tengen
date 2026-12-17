# @tengen/runtime-pi-durable

这是 [S2](../../docs/agent/durable-runtime/03-durable-backend.md) 建立、[S3](../../docs/agent/durable-runtime/04-product-compatibility.md) 和 [S4](../../docs/agent/durable-runtime/05-operation-protocol.md) 扩展的私有 Node 会话后端，只用于显式装配的隔离会话。它不是默认后端、通用文件打开器或迁移工具。包不依赖 Coding Agent、应用或 Electron；没有产品路由、入口开关或环境变量自动启用它。

## 宿主合同

- 以 `createDurableSessionBackend({ directory, bind })` 构造 `RuntimeHost` 的 `sessionBackend`。参考[隔离组合根](../coding-agent/test/durable-backend/isolated-host.ts)。不装配旧 Repository 或 Host 自动重试。即使宿主为其他会话配置 `queueSidecarStore`，本后端也只使用 Pi Inbox，宿主不为该会话读写或删除队列旁路。每次传稳定的 `sessionId`、沙箱模式与工作目录。仅首次省略 `sessionPath`；重开必须传回原路径和同一身份。宿主应为会话分配不与其他活动会话重复的 ID，隔离目录须为本机、可信且只有宿主管理。
- `bind` 在取得排他后返回该会话的宿主租约。`revision` 是可信策略与实现的不可变标识，覆盖模型服务、端点/账号、工具和权限上限；不能用密钥、来自请求的版本或路径代替。`read` 必须是已经绑定本会话、拥有独立撤权检查的 S1 沙箱工具。`model` 负责目录、认证与 Turn 快照；`stream` 是宿主 Tengen AI 边界，须使用绑定的凭证和取消信号，不得回退环境凭证、绕过网络策略或重发。凭证不传给 Pi。模型输出和文件内容本身是会话数据，不保证其中没有用户敏感内容。
- 发送时为每个新输入给出唯一的 `messageId`，保留 `pi:` 前缀供后端使用。断连重提应原样携带该 ID 和请求字段。缺失时会分配随机 ID，不能按文本去重。会话级 `selectModel` 更新下一轮默认选择，消息上的模型和推理覆盖只供本轮。按 `conversation.turn.*` 与 `conversation.message.appended` 消费提交事实，流式片段不是存储确认。
- 会话默认模型只保存 `provider/modelId`，不保存端点或凭证。重开时，显式传入的模型优先并成为新的默认选择；否则按 `tengen.owner.defaultModelKey` 恢复。已保存模型无法解析时拒绝静默替换；旧隔离库没有该字段时沿用受信宿主初始值，不从历史助手消息反推。
- 在线从会话读历史。关闭后可调用 `readDurableHistory(directory, sessionId, sessionPath, forks?)`。分支需传入受信的 `forks.resolve`；解析后仍核验原登记、路径、所有者与父切点。读取取得相同排他、在隔离副本执行 SQLite 一致备份，再用逻辑只读 Harness 分页。存储或版本异常不得以可写方式在原目录探测。离线读取需要可用临时空间；不支持复制、改名、共享盘或手工删除锁文件后继续打开。

## 失败与恢复

关闭时即使取消报错也会尝试关闭存储，只有确认关闭才交锁。关闭报错后由宿主重试 `disposeSession` 完成清理，不要重发输入。装配失败且未交付会话时，若关闭重试仍失败，同进程再次取得该族租约前会先重试原清理。底层 SQLite 持续拒绝关闭时不能安全交接，必须保留现场，不能强制接管。

Pi 1.10.0 和[对应补丁](../../docs/adr/durable-inbox-admission.md)是一个版本单元。每个会话族只开一个执行库和一个 Harness。Inbox、Task 和 Entry 由 Pi 独占，零内容锁文件与格式标记不存执行事实。未声明产品与受管操作时保留 S2 沙箱入口。重开不会自动发起新的父轮推理；失败、取消和重开时遗留的用户输入应显式 `resumeQueue()`。已派发、尚未发出请求且归属与授权均可验证的后台子任务可按原 Task 继续。未核实的操作不得交给旧内核或重发。

### 可选隔离装配

- `product.acquire` 原子取得当前 Snapshot 和模型租约，`catalog` 只是声明上限；产品在请求帧内提供真正的执行者和权限。`committedTool` 只在原 Task 成功提交后应用已校验的效果。`takeContinuationKey` 给出产品决定的幂等键，后端仅存摘要。`restore` 须重建原版，不能用当前配置按名代替。宿主只应传入已校验、可持久化的消息附件和产品 metadata，不得放入凭证或授权票据。
- 通过 `RuntimeHost` 的 `removeQueuedMessageAsync`、`recallQueuedMessageAsync`、`reorderQueuedMessagesAsync`、`queueSessionContextCompactionAsync`、`clearQueueAsync` 等待提交。可传读取的 `revision`；过期或失败不得改走同步入口。`attachControl` 向受信宿主提供 `read/change/forceStop/reconcile`。清空中断只核销原 ID 集合。摘要拒绝不产生压缩记录，排队压缩失败回执不阻止后续输入；核销或存储故障不能按摘要拒绝处理。
- `forks` 由可信目录分配和解析逻辑路径；根的一层 Fork 使用同库原生父边和原租约，源和分支串行打开。分支不继承受管操作和子任务绑定。`children` 由原生后台 Task 持有子会话，按独立授权、模型和预算执行。宿主以 `onNotify` 收取已认领批次，可用 `onNotifyError` 处理投递失败；原成功结果可独立查询。重开不重发未核实的子模型或工具。
- `operations` 只接受[受管物理端口](../runtime-node/README.md#隔离-operation-的使用边界)，不是通用执行函数。产品装配还须明确提供 `authorizeOperation`，仅对已激活且通过产品门的声明放行。`wait` 只通知可查询，结果取自 `get`。Worker 在工具结果提交前后退出，仅在身份、原绑定、Task 所属和收据核实后完成原批次并停止。被取消且结果不明时，先 `reconcile()` 查看物理回执，明确确认原 ID 及真实终态后才允许继续；不能改写已中断的工具历史。
- 受管文本插件必须显式声明原贡献和目标，Host 持有真实资源；插件原 Schema 和改参授权仍有效。`restoreOperation` 只能按原代次重建终态结果门，不得重跑调用前 Hook。任一结果门缺失或同批结果未能核实均阻断调度。普通工具效果以原 Task 成功 Entry 为唯一凭据，`stagedTool` 的同库候选不单独生效。显式继续以 `restoreTools` 在原绑定下重建，跳过已消费的续跑；下一条普通消息不开启旧效果。

这里的能力和证据均不等于生产切换，限制与回退见[总计划](../../docs/agent/durable-runtime/README.md)。

## 验证

在仓库根目录，使用锁定的 Node 和 pnpm：

```bash
pnpm exec turbo run build --filter=@tengen/runtime-pi-durable --filter=@tengen/runtime-node
pnpm -C packages/runtime-pi-durable run test --maxWorkers=3
pnpm -C packages/coding-agent run test test/durable-backend
```

测试只创建临时会话，使用录制模型、注入的 HTTP 传输与受控子进程。不要指向用户状态目录。
