# 模型调用失败：保留主错误码，分离诊断与重试决策

状态：采用

## 背景

网关返回 502 及 `upstream_protocol_error` 时，客户端无法判断网关内部是超时、格式异常还是其他故障。把所有这类错误都改判为超时会引导用户排查错误的环节。直接更换主错误码还会使已有的[模型路由回退策略](../../packages/ai/src/runtime/model-router.ts)不再匹配。

## 决策

- [AI 错误合同](../../packages/ai/src/protocol/errors.ts)保留主码。`origin` 表示报告失败的边界；`faultLocation` 表示可观察的网关、服务、网络或上游信号，不推断服务内部根因。请求诊断只在有证据时填入。首事件时间以校验通过的流事件为准，不以 SDK 开始或首个文本为准。
- HTTP 和无状态码的流内错误在 [Provider 边界](../../packages/ai/src/provider-kit/provider-error.ts)统一判定。远端网关错误、`upstream_protocol_error`、损坏或中断的流默认允许有限的会话恢复；只将明确的余额不足、可用额度耗尽识别成计费阻断，不能只看 HTTP 402、429 或每分钟限流。主动取消、本地凭据和请求校验、上下文溢出仍走专用处理。
- `retryable` 表示会话恢复资格，不授权 SDK 重放。WebSocket 已发送请求后不能直接换 SSE 重发。部分文本、思考或未完成工具调用不阻止会话恢复；[Turn Pipeline](../../packages/runtime-core/src/kernel/turn-pipeline.ts) 从当前任务的模型上下文排除失败回复，保留已提交的工具结果和原始历史。远端已收到请求时重新生成可能额外计费，因此沿用单一退避预算和取消入口。
- [Runtime](../../packages/runtime-core/src/runtime-host/session-retry.ts)按策略控制自动重试。退避不计为一次实际调用。策略停止原因和次数仅在决策后附加到实时失败和结果，不回写之前落盘的 `turn.failed`，不把历史重复错误当作实际重试次数。
- [会话记录](../../packages/runtime-storage/src/conversation/record-schema.ts)只增加经过校验的可选字段，不迁移旧会话。新版本可读取旧记录；旧版严格 schema 不保证能读取含新增字段的记录。各宿主与存储包需一起更新。
- Desktop 的[错误卡](../../apps/desktop/src/renderer/domains/conversation/components/blocks/ErrorBlock.tsx)优先依据结构化信号，旧数据才依赖文本。复制使用独立白名单，不复用本地详情原文、请求 ID、模型名、供应商名、地址或原始响应。

## 取舍

不为每个 HTTP 状态建立新主码，也不按错误文案猜测重试策略。传输未暴露时不显示；无请求 ID 时仍需供应商按时间关联日志。需要跨版本降级时应先确认会话读取能力。
