# @tengen/runtime-node

运行要求：Node.js 24 或更高版本。

Tengen Runtime 协议的共享 Node.js 实现层。

本包拥有文件系统、进程、锁、本地持久化及 Node Coding Tool 的具体行为，可由 Desktop、CLI
和服务端 Node Host 复用。产品或平台 Composition Root 负责选择和配置适配器；协议包不包含 Node I/O。

主要入口：

- `@tengen/runtime-node/conversation`：文件/内存 Repository、租约、原子发布、会话服务与 Legacy 迁移。
  `openIndexedHistory(path, cacheDir)` 为原生 v2 文件提供活动分支的只读记录定位；不支持的格式或操作返回 `undefined`，I/O 错误由调用方处理。`read(start, endExclusive)` 按记录序号取半开区间，默认拒绝源文件变化。展示端可指定 `deferToolText` 先跳过标记的工具大正文，之后不带该选项读取原记录；`allowAppendedSuffix` 只允许继续读取经校验的旧边界内数据，不包含新增记录。追加校验检查文件身份、头尾样本和实际读取记录的摘要，不证明所有未访问字节未变。`removeIndexedHistory(path, cacheDir)` 仅删除派生索引。缓存含用户问题摘要，须使用私有缓存目录，详见[索引与双向窗口 ADR](../../docs/adr/desktop-indexed-history.md)。
- `@tengen/runtime-node/coding`：具体 Coding Tool、Schema、模型描述、文件/命令/PDF/OCR 实现与 Node Host 原语
- `@tengen/runtime-node/mcp`：文件配置与凭证、stdio/HTTP Client、MCP SDK/OAuth 和 Device Flow 实现
- `@tengen/runtime-node/host`：资源、Knowledge、结果制品、通用文本文件等 Node Host 适配器及模型网络。`createModelNetwork` 为每个宿主快照创建独立的 undici 连接池；传入 `runWithProviderTransport`，退出时 `await network.dispose()`。切换配置先发布新实例，再退役旧实例，不能等待在途流结束才发布。
- `@tengen/runtime-node/durable`：仅供 [M2 隔离装配](../../docs/agent/durable-runtime/05-operation-protocol.md)的内部私有通道与受管操作收据。独立入口依赖 `node:sqlite`，不由默认应用导入。
- `@tengen/runtime-node/image-generation`：OpenAI Images、OpenAI Responses 和 Google Gemini 生图协议。
  宿主使用 `isImageGenerationProtocol` 校验协议名，调用 `getImageProtocolAdapter(protocol).generate(context)`，
  注入 `fetchImpl`、`signal`、已解析的图片和请求凭据。结果为 Base64 图片与 MIME 类型或 `MediaFailure`；
  网络、解析和取消异常向调用方传播。宿主负责端点校验、凭据管理、异常脱敏与产物存储。

网络路由按实际请求目标判定：本机和已识别私网直连，启用应用代理时按供应商排除，未启用时使用启动环境的 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`。无效代理不得回落直连。详见[模型网络 ADR](../../docs/adr/model-network-runtime.md)。

### 隔离 Operation 的使用边界

先用 `createDurableLoopback` 或 `createDurableIpc` 建立专用通道；`createDurablePeer` 的主体、会话族、角色与正整数代次来自可信装配。握手完成前不接收业务调用。换代要撤销旧连接，读取收据及取消时传递请求 `signal`。缓存的敏感回执没有 `authorizeReplay` 授权不得重发；用新请求 ID 查询原 Operation，不得重发物理操作。

`createOperationHost` 只在宿主明确确认全新私有目录时使用 `provision: true`；重连、重启不得传入该值。保留父目录身份标记与原数据库。`execute` 只连接已受宿主管理的领域能力，`lookup` 只能查同一资源，`cancelExternal` 不能替换目标。授权回调按连接的主体、资源版本和最终参数复核，执行者仍须在实际副作用前检查撤权。超时、失联、缺库或身份不符都不是重试依据。收据正文限 16 KiB 短文本，大结果应使用受控引用，不传任意日志、凭证或二进制。`close()` 退休连接，不能证明外部操作已停止。

### 受管会话命令

`createNodeHostSessionCommandEnvironment` 为同一个会话的前台、后台和沙箱提供 `commandSession`。入口为注册的 `bash` / `shell`，不是向后台服务直接传一组 `env` 和 `cwd`。宿主用 `FOUNDATION_COMMAND_CAPABILITIES.RUN` 授权最终命令与工作目录；未提供会话身份的独立目录也使用宿主生成的独占主体。沙箱命令仅前台，须在平台完成准备后、实际 `spawn` 前调用 `beforeSpawn` 复核许可。诊断通道 `tengen.runtime-node.command` 不含命令、路径、环境或许可材料。

每个宿主进程最多运行 16 个受管命令，每个会话环境最多 4 个。最多再排队 64 / 8 个，满额或排队满 10 秒返回 `command_busy`；排队可取消。文件 I/O 使用同一调度算法但独立计数。软等待默认 45 秒，提升不重新启动；显式前台硬超时不提升，显式后台按原合同忽略 `timeout`。进程槽随接管组移交而非随工具返回释放；重新接管时先计入已有组。进程组身份或终止回执无法核实时不推断成功。以上限制不是跨进程、操作系统进程总数或日志磁盘大小上限。

### 受管文件写入

`createNodeFileReadSession` 创建的宿主文件会话同时约束读写。工具在审批前绑定目标，`runWrite` 在同一主体下通过 `WRITE_FILE` 校验路径和内容，持有共享文件配额执行一次提交。已由独立 Capability 授权的 Provider 使用 `writeManagedLocalFile` 提交本机文件，远端用 `runProviderFileIO` 准入，不能在占用配额时再次排队申请同一配额。沙箱授权由会话宿主负责，这些端口不直接交给插件或模型。

新建使用独占发布；覆盖在同目录暂存，复核父目录、目标身份、原字节与暂存文件后再替换。`file_revision_conflict` 不自动重试，须重新读取；多硬链接或无法核实身份的目标拒绝写入。发布前校验不是与任意外部写者之间的原子比较交换。`tengen.runtime-node.file-write` 只记录匿名主体、能力 ID、判定、类别和耗时。

`runtime-node` 不拥有 Agent Turn/Session Kernel，也不拥有 Electron IPC、Desktop 生命周期、UI 或产品策略。平台无关编排属于 `runtime-core`，Desktop 生命周期和平台装配属于 `runtime-desktop`。当前
`coding-agent` 的 Node 宿主显式选择本包实现；非 Node 宿主不得依赖本包。
