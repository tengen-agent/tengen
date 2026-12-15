# @tengen/runtime-node

运行要求：Node.js 24 或更高版本。

Tengen Runtime 协议的共享 Node.js 实现层。

本包拥有文件系统、进程、锁、本地持久化及 Node Coding Tool 的具体行为，可由 Desktop、CLI
和服务端 Node Host 复用。产品或平台 Composition Root 负责选择和配置适配器；协议包不包含 Node I/O。

主要入口：

- `@tengen/runtime-node/conversation`：文件/内存 Repository、租约、原子发布、会话服务与 Legacy 迁移
- `@tengen/runtime-node/coding`：具体 Coding Tool、Schema、模型描述、文件/命令/PDF/OCR 实现与 Node Host 原语
- `@tengen/runtime-node/mcp`：文件配置与凭证、stdio/HTTP Client、MCP SDK/OAuth 和 Device Flow 实现
- `@tengen/runtime-node/host`：资源、Knowledge、结果制品、通用文本文件等 Node Host 适配器及模型网络。`createModelNetwork` 为每个宿主快照创建独立的 undici 连接池；传入 `runWithProviderTransport`，退出时 `await network.dispose()`。切换配置先发布新实例，再退役旧实例，不能等待在途流结束才发布。
- `@tengen/runtime-node/image-generation`：OpenAI Images、OpenAI Responses 和 Google Gemini 生图协议。
  宿主使用 `isImageGenerationProtocol` 校验协议名，调用 `getImageProtocolAdapter(protocol).generate(context)`，
  注入 `fetchImpl`、`signal`、已解析的图片和请求凭据。结果为 Base64 图片与 MIME 类型或 `MediaFailure`；
  网络、解析和取消异常向调用方传播。宿主负责端点校验、凭据管理、异常脱敏与产物存储。

网络路由按实际请求目标判定：本机和已识别私网直连，启用应用代理时按供应商排除，未启用时使用启动环境的 `HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`。无效代理不得回落直连。详见[模型网络 ADR](../../docs/adr/model-network-runtime.md)。

`runtime-node` 不拥有 Agent Turn/Session Kernel，也不拥有 Electron IPC、Desktop 生命周期、UI 或产品策略。平台无关编排属于 `runtime-core`，Desktop 生命周期和平台装配属于 `runtime-desktop`。当前
`coding-agent` 的 Node 宿主显式选择本包实现；非 Node 宿主不得依赖本包。
