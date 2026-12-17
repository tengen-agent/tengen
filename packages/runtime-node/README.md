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
- `@tengen/runtime-node/image-generation`：OpenAI Images、OpenAI Responses 和 Google Gemini 生图协议。
  宿主使用 `isImageGenerationProtocol` 校验协议名，调用 `getImageProtocolAdapter(protocol).generate(context)`，
  注入 `fetchImpl`、`signal`、已解析的图片和请求凭据。结果为 Base64 图片与 MIME 类型或 `MediaFailure`；
  网络、解析和取消异常向调用方传播。宿主负责端点校验、凭据管理、异常脱敏与产物存储。

网络路由按实际请求目标判定：本机和已识别私网直连，启用应用代理时按供应商排除，未启用时使用启动环境的 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`。无效代理不得回落直连。详见[模型网络 ADR](../../docs/adr/model-network-runtime.md)。

### 受管文件写入

`createNodeFileReadSession` 创建的宿主文件会话同时约束读写。工具在审批前绑定目标，`runWrite` 在同一主体下通过 `WRITE_FILE` 校验路径和内容，持有共享文件配额执行一次提交。已由独立 Capability 授权的 Provider 使用 `writeManagedLocalFile` 提交本机文件，远端用 `runProviderFileIO` 准入，不能在占用配额时再次排队申请同一配额。沙箱授权由会话宿主负责，这些端口不直接交给插件或模型。

新建使用独占发布；覆盖在同目录暂存，复核父目录、目标身份、原字节与暂存文件后再替换。`file_revision_conflict` 不自动重试，须重新读取；多硬链接或无法核实身份的目标拒绝写入。发布前校验不是与任意外部写者之间的原子比较交换。`tengen.runtime-node.file-write` 只记录匿名主体、能力 ID、判定、类别和耗时。

`runtime-node` 不拥有 Agent Turn/Session Kernel，也不拥有 Electron IPC、Desktop 生命周期、UI 或产品策略。平台无关编排属于 `runtime-core`，Desktop 生命周期和平台装配属于 `runtime-desktop`。当前
`coding-agent` 的 Node 宿主显式选择本包实现；非 Node 宿主不得依赖本包。
