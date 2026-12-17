# @tengen/runtime-pi-durable

这是 [S2](../../docs/agent/durable-runtime/03-durable-backend.md) 的私有 Node 会话后端，只用于显式装配的隔离会话。它不是默认后端、通用文件打开器或迁移工具。包不依赖 Coding Agent、应用或 Electron；没有产品路由、入口开关或环境变量自动启用它。

## 宿主合同

- 以 `createDurableSessionBackend({ directory, bind })` 构造 `RuntimeHost` 的 `sessionBackend`。参考[隔离组合根](../coding-agent/test/durable-backend/isolated-host.ts)。不装配旧 Repository 或 Host 自动重试。即使宿主为其他会话配置 `queueSidecarStore`，本后端也只使用 Pi Inbox，宿主不为该会话读写或删除队列旁路。每次传稳定的 `sessionId`、沙箱模式与工作目录。仅首次省略 `sessionPath`；重开必须传回原路径和同一身份。宿主应为会话分配不与其他活动会话重复的 ID，隔离目录须为本机、可信且只有宿主管理。
- `bind` 在取得排他后返回该会话的宿主租约。`revision` 是可信策略与实现的不可变标识，覆盖模型服务、端点/账号、工具和权限上限；不能用密钥、来自请求的版本或路径代替。`read` 必须是已经绑定本会话、拥有独立撤权检查的 S1 沙箱工具。`model` 负责目录、认证与 Turn 快照；`stream` 是宿主 Tengen AI 边界，须使用绑定的凭证和取消信号，不得回退环境凭证、绕过网络策略或重发。凭证不传给 Pi。模型输出和文件内容本身是会话数据，不保证其中没有用户敏感内容。
- 发送时为每个新输入给出唯一的 `messageId`，保留 `pi:` 前缀供后端使用。断连重提应原样携带该 ID 和请求字段。缺失时会分配随机 ID，不能按文本去重。会话级 `selectModel` 更新下一轮默认选择，消息上的模型和推理覆盖只供本轮。按 `conversation.turn.*` 与 `conversation.message.appended` 消费提交事实，流式片段不是存储确认。
- 会话默认模型只保存 `provider/modelId`，不保存端点或凭证。重开时，显式传入的模型优先并成为新的默认选择；否则按 `tengen.owner.defaultModelKey` 恢复。已保存模型无法解析时拒绝静默替换；旧隔离库没有该字段时沿用受信宿主初始值，不从历史助手消息反推。
- 在线从会话读历史。关闭后可调用 `readDurableHistory(directory, sessionId, sessionPath)`，它取得相同排他、在隔离副本执行 SQLite 一致备份，再用逻辑只读 Harness 分页。存储或版本异常不得以可写方式在原目录探测。离线读取需要可用临时空间；不支持复制、改名、共享盘或手工删除锁文件后继续打开。

## 失败与恢复

关闭时即使取消报错也会尝试关闭存储，只有确认关闭才交锁。关闭报错后由宿主重试 `disposeSession` 完成清理，不要重发输入。装配失败且未交付会话时，若关闭重试仍失败，同进程再次取得该族租约前会先重试原清理。底层 SQLite 持续拒绝关闭时不能安全交接，必须保留现场，不能强制接管。

Pi 1.10.0 和[对应补丁](../../docs/adr/durable-inbox-admission.md)是一个版本单元。一个会话族只有一个执行库、一个 Harness 和一个 Inbox；零内容锁文件只用于操作系统排他，格式标记不是执行记录。S2 每族只认一个根，未知子会话、非终态任务、未证实的摘要写回或绑定不符均阻断可写重开。正常关闭先取消尚在执行的工作。强退后不可核实的外部效果需要人工核查，不能通过删除任务、重投或转到 Kernel 恢复。

重开不触发推理。失败、取消留下的输入保持原 ID，`resumeQueue()` 显式放行；`continue()` 只在没有待消费项且存在未回答的 Run 时可用。同步撤回、重排、后台命令、扩展、可变历史树和产品上下文等不属于此隔离切片，不要在生产宿主用它替代原会话。其他限制见[分册](../../docs/agent/durable-runtime/03-durable-backend.md)。

## 验证

在仓库根目录，使用锁定的 Node 和 pnpm：

```bash
pnpm exec turbo run build --filter=@tengen/runtime-pi-durable --filter=@tengen/runtime-node
pnpm -C packages/runtime-pi-durable run test --maxWorkers=3
pnpm -C packages/coding-agent run test test/durable-backend
```

测试只创建临时会话，使用录制模型、注入的 HTTP 传输与受控子进程。不要指向用户状态目录。
