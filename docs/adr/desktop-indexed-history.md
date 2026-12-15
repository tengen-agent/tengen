# Desktop 会话历史：磁盘定位索引与双向稀疏窗口

状态：采用，作为[完整历史预览](./desktop-history-preview.md)之前的可选快速路径。

## 背景

只将 JSONL 读取移到 Worker，仍然会在打开大文件时把所有工具结果跨进程复制两次。只裁取尾部的记录无法保证分支、工具、重试和模型回填正确；直接向数组头部追加历史会改变虚拟列表已经测量的坐标。模型上下文、持久化文档和 UI 可见历史有不同的生命周期。

## 决策

### 存储与失效

- [原生读取器](../../packages/runtime-node/src/conversation/indexed-history.ts)使用 UTF-8 字节位置，原会话 JSONL 是唯一事实源。索引是可重建缓存，不是 SQLite，也不改变历史格式。由 [ApplicationCacheService](../../apps/desktop/src/main/cache/application-cache-service.ts) 提供命名空间 `conversation-history-index`。会话目录是 `SHA-256(resolve(path))`；`manifest.json` 包含版本、文件身份、头尾摘要、事件版本、文档修订、活动叶和分段引用，`<SHA-256>.idx` 是每段最多 512 个节点的 JSON 数组。临时写出后先发布段，再原子替换清单。
- 缓存不是加密存储。除了记录位置、摘要、父链、消息和工具标识，段中还包含最多 128 个 UTF-16 码元的用户提问摘要、模型、时间戳、工具名和用量。助手全文、工具参数、工具输出、图片和完整差异不写入索引。仅使用本地应用缓存，不上传。删除普通会话时移除对应缓存；[回收器](../../packages/runtime-node/src/conversation/indexed-history-cache.ts)在发布时按访问时间回收受管文件，逻辑字节预算 512 MiB，不递归删除其他文件。
- 首次构建分块扫描完整源文件，规范化 Seed 在完整校验后按子条目建立定位；超大 Seed 的首次解析仍需整行内存。命中缓存仍读取各段的结构元数据。正常追加只解析新增记录并更新受影响的段。检查原文件身份、记录范围、段摘要、文档图和实际读取记录的摘要。源文件替换、截短、版本不匹配、未完整写入和缓存损坏分别走失效、重建或原读路径；不因索引失败修改原文件。

### 快照与传输

- [历史 Worker](../../apps/desktop/src/main/session-history-worker.ts)持有不可变的页面规划和不透明句柄，主进程保存路径、页数及版本，不持有整段正文。Renderer 只传句柄、页号或工具 ID，不能提供字节偏移和缓存目录。发起请求和关闭时检查发送窗口。关闭、重载、线程退出后拒绝迟到结果，同页请求合并，交接期最多保留两份窗口。
- 主聊天先尝试大小至少 1 MiB 的原生 v2 会话。[页规划](../../apps/desktop/src/main/conversations/indexed-window.ts)以可独立投影的用户轮次为单位，按最多 40 展示行和约 1 MiB 源字节预算从尾部装箱。目录含全局逻辑位置、模型、用量和文件审查元数据，超过 512 KiB 时由 Worker 用 gzip 传输，在 Renderer 异步还原。目录未压缩上限为 32 MiB；单页预算不等于电子进程 IPC 或 V8 堆的硬上限。
- [轻量订阅](../../apps/desktop/src/main/conversations/window-attachment.ts)以路径、持久化会话身份、事件版本、文档修订和活动叶共同确认预览。订阅注册、回放和版本采样保持同步；不匹配则撤销临时订阅并丢弃其回放，重新按原合同获取正式历史。不能把序列号当作文件身份。页面刷新和会话切换遵循旧有令牌、版本与事件闸门。
- 只有大于 64 KiB、成功、无额外 details、单段文本的 `read`、`grep`、`glob`、`dir_tree` 结果允许延迟取回。展开时校验工具身份并读取整条结果，收起后释放 UI 正文。图片、错误及特殊展示不能冒充空结果。

### 展示与兼容性

- [窗口控制器](../../apps/desktop/src/renderer/domains/conversation/services/history-window-controller.ts)保留全局轻量行目录，正文只保留尾页、可见页和前后相邻页。以对象身份替换已持久化行，保留运行中的回复、本地草稿和队列。页投影继续使用完整历史同一转换函数，核对行数、身份和顺序。Virtuoso 仍使用原来的全局坐标，补页后只修正首个可见行的残余偏差，用户主动滚动优先。
- 目录的非空检索逐页读取并保留命中预览；完整 HTML 导出显式恢复每页和延迟工具，检查缺页和顺序，不导出占位。两者均不改变当前浏览窗口。导出仍需临时物化整份内容。外部同步读历史插件、同名工具展示槽、旧版、不可独立映射的轮次、多用户同轮、跨轮重试、手动压缩、删除或替换操作、超出预算的单轮等保留完整路径。只读查看器及子代理仍沿用原有订阅。

## 备选方案和后果

未引入新的数据库、原生模块或另一套消息转换器。稀疏行目录保留了全局滚动条和远端定位能力，代价是元数据仍随历史条数增长。单次索引冷建、交互式 Runtime 首次恢复模型文档、全局检索、超大详情展开和完整导出都可能有显著开销。索引不代替 Runtime 模型上下文，不以消息裁剪或对话压缩规避成本。

## 回归验证

[文件索引测试](../../packages/runtime-node/test/conversation/indexed-history.test.ts)对比源文件读量、投影等价和缓存恢复；[Worker 测试](../../apps/desktop/src/main/session-history-worker.test.ts)覆盖生产线程入口和压缩目录往返；[窗口测试](../../apps/desktop/src/renderer/domains/conversation/services/history-window-controller.test.ts)覆盖双向浏览、淘汰、搜索、导出和切换。隔离布局试验和合成基准不能代替用户真实会话的首屏与持续滚动验收。
