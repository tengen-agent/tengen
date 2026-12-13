# 实验性 Codemode：在一次模型调用中组合只读查询

状态：采用

## 背景

逐个读取搜索结果会把所有中间内容带回模型。参考 [Open Vetta 的实验方案](https://github.com/openvetta/open-vetta/blob/v0.6.48/docs/adr/0169-experimental-codemode-tool.md)，Tengen 允许模型用 JavaScript 聚合只读查询；不开放任意工具编排。

## 决策

- `coding.experimental.codemode` 的档位为 `off`、`auto`、`prefer`。默认关闭，不新增模型工具或提示词。旧布尔值按关闭和按需解释。设置在新一轮准入时捕获，同轮模型重试不改变工具面。只有优先档增加固定提示。显式工具列表、未注入策略或会话禁止时不提供此工具。
- [调用帧组合器](../../packages/coding-agent/src/model-context/model-call-frame-composer.ts) 在插件、扩展和 MCP 参与前后校验同名工具的实例身份，再与本轮已披露清单取交集。沙箱限定内置 `read`、`grep`、`glob`、`dir_tree`。不能通过工具探查加载其他能力。每个子调用验证参数、执行原会话的 ToolPolicy 和既有计划模式、扩展及 Hooks 拦截，实际文件访问仍受宿主授权约束。
- [执行器](../../packages/coding-agent/src/features/codemode/codemode-tool.ts) 使用 MIT 许可的 `@earendil-works/pi-codemode` 和 `quickjs-wasi`。每次执行使用独立 Worker 和 QuickJS 实例；进程内最多同时运行两个，等候上限 60 秒。每次执行上限 5 分钟、虚拟机内存 256 MiB、128 个工具子调用。取消沿信号传播，容量在 Worker 实际退出后释放。桌面宿主负责打包 Worker 和 WASM，不向脚本提供文件系统或网络对象。
- 返回脚本选择的文本、图片与返回值。文本正文最多 100,000 字符；子调用记录只保存参数预览和结果摘要。展示的未进入上下文的 token 数是估算，不是账单或节省金额。历史记录缺失估算字段时不显示误导性的节省数据。

## 备选方案和后果

直接在宿主执行脚本会把进程权限交给模型；按工具名透传整个目录会让外部工具、同名插件或未加载工具获得额外调用路径，故不采用。独立 Worker 增加启动成本和打包资源要求。脚本可能失败，失败时不撤销已经完成的查询；普通工具路径不依赖脚本成功执行。关闭功能无需迁移会话。
