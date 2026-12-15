# 模型网络由宿主装配的 Node Runtime 持有

## 背景

Desktop 原先在 ready 后全局替换 fetch，而代理设置修改 undici 全局 dispatcher。两者不能保证作用于同一请求。独立 CLI 和 Windows 正式版 IM 使用 Node，其他 IM 入口经过 Electron。旧路由只看 baseUrl：本地地址被公网 gatewayUrl 覆盖、代理配置无效时，Desktop 适配器没有收到拒绝传输。

## 决策

- [Node 宿主实现](../../packages/runtime-node/src/host/index.ts)持有连接池、代理配置快照、环境变量快照与关闭逻辑。模型请求通过 [AI 传输合同](../../packages/ai/src/provider-fetch.ts)取得请求级 fetch。CLI 使用异步调用作用域；Desktop 一个进程拥有一个默认宿主，独立调用域可以覆盖它。保留既有显式 fetch 和旧 resolver API，不再通过改写全局 fetch、导入时安装全局 dispatcher 来装配模型。
- 应用代理优先于启动时环境；关闭恢复环境策略。应用代理开启时供应商可排除。已识别本地地址直连；实际 HTTP 目标优先，SDK 和 WebSocket 按实际端点选择，不携带代理凭据进入日志。代理不合法或不可达不得降级直连。配置切换不重放推理，池退役不打断在途响应。
- 保留[端点偏好、取消和回退边界](endpoint-model-transport.md)。Google 使用 SDK 的 fetch；Bedrock 使用 SDK HTTP handler。模型探测、目录、媒体按用途共享网络，不共享认证。子进程环境变量保留兼容，OAuth 与浏览器交互分离。
- macOS 系统局域网权限尚不能由 Windows 测试证明。Desktop 仅为已识别的本地目标提供隔离 Chromium 兼容传输，不在 Node 请求失败后重放。HTTP/3 旧偏好只控制 Chromium。系统 PAC、企业 CA 与 Node 环境代理不是同一合同，不能假定等价。

## 备选与验收

拒绝所有请求统一改走 Electron（独立 CLI 无法复用），也不对全进程安装代理（会影响其他安全域）。不改变持久化格式。回退以宿主装配为界，不允许动态跨栈重试。离线验证需覆盖假模型、代理隧道、拒绝直连、流取消和配置切换；发布前另需在 macOS 开发及签名包验证 LAN 授权、在实际企业环境验证 PAC/CA、在各平台安装包验证动态加载与 IM 入口。不得用普通 Node 测试代替这些结果。
