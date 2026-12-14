# 生图协议由共享 Node 适配器实现

## 状态

已采纳。适用于自定义图片服务的 OpenAI Images、OpenAI Responses 和 Google Gemini 协议。

## 背景

三套协议的请求构造、图片解码和 HTTP 错误映射原先位于 Desktop 主进程。它们使用 Node 的 `Buffer` 和宿主传入的 Fetch 接口，不依赖 Electron。其他 Node 宿主若直接引用这些文件，会让可复用包反向依赖应用。

## 决策

- 由 `@tengen/runtime-node/image-generation` 提供协议标识、校验、适配器选择、请求与响应转换，复用 `@tengen-agent/capability-sdk` 的媒体类型。协议入口不加载 Electron，不自行读取配置、凭据或文件。
- 宿主校验服务地址、选择模型、解析参考图和蒙版，注入网络实现、凭据与取消信号，并负责异常处理、任务状态和产物存储。Desktop 继续使用 Electron 的 `net.fetch` 以遵循应用代理设置。
- `image-gen` 仍通过 `ctx.media` 调用宿主。工具注册、插件权限、已有模型配置和持久化格式不变。

## 备选与影响

在 Desktop 内部拆目录仍无法跨应用复用。单独新建 workspace 则需要再维护一套构建和发布入口。现有 Node 适配器包符合依赖方向，增加子路径即可独立加载，不必让基础能力注册表承担具体 Provider 实现。其他 Node 宿主可按需接入，但不会因此自动获得生图工具。
