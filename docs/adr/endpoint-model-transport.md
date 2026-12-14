# 由端点配置模型传输偏好，使用 OpenAI SDK 执行请求

## 状态

已采纳。适用于 Desktop 与 CLI 的内置对话模型和宿主内置 OpenAI 图片服务。

## 背景

全局传输设置会覆盖不同端点的能力差异，Agent 默认写入 SSE 又会遮盖端点设置。标准 Responses 的自建 WebSocket 和独立 Codex 适配器各自维护握手、消息与失败处理，难以统一取消和重试边界。

## 决策

- [端点配置](../../packages/coding-agent/src/models/configuration/model-config-schema.ts)使用可选 `transportPreference`。仅端点和最终模型 API 都是 `openai-responses` 时生效。缺省继承协议默认（当前 SSE），`sse` 禁止尝试 WebSocket，`prefer-websocket` 允许在未发送请求时回退。能力增量写入时，省略保留旧值，`null` 恢复默认；这不是持久化值。底层调用显式传入 `transport` 时优先，不再由宿主隐式填入。
- [Responses 适配器](../../packages/ai/src/providers/openai-responses/adapter.ts)复用官方 SDK 客户端。HTTP 和 WebSocket 共享事件处理；WebSocket 只在 `open` 后调用 `send`，不发送 `stream`、`background`。遇到鉴权、限流、取消或已尝试发送的请求，不改用 SSE 重放。挂起的调用保持原快照，下一轮绑定同一端点时读取最新偏好。
- WebSocket 由 SDK 管理握手和消息。宿主负责代理路由；没有等价路由的自定义 Fetch 不能被绕开。按端点、地址、会话、认证和路由隔离连接，忙时临时另建，空闲五分钟回收。配置失效不打断在途请求。
- [内置图片适配器](../../packages/runtime-node/src/image-generation/protocols/openai-image-client.ts)以 SDK 调用生成、编辑和 Responses 生图，仍使用宿主 Fetch 及超时、脱敏策略；不参与对话传输偏好。插件网络授权不变。
- 相关公共包要求 Node.js 24 或更高，开发工具链仍精确固定。Desktop 提供的可选 Node 归档独立于开发环境，更新清单不触发安装，不改变用户系统解释器优先级。

## 备选与迁移

不保留全局设置作为永久回退，否则选择默认后仍会受旧配置影响。Desktop 与 CLI 在启动时先保存已有可编辑端点，再删除已迁移的全局键。显式 `sse` 迁为仅 SSE；`websocket` 和 `auto` 迁为优先 WebSocket；未设置不写入。现有偏好和外部托管端点不覆盖。损坏的配置不得被空文档替换。

不将 `openai-codex-responses` 静默别名到标准 Responses：OAuth、请求头和端点并不等价。旧配置和历史消息仍可读取，旧接入不能发起请求；用户须确认新地址并重新配置凭据。通过标准 Responses 使用的 Codex 模型不受影响。保留显式导出的 OAuth 辅助函数，但不再默认注册独立登录入口。
