# S0 · 冻结行为基线，验证 Pi Durable 的接入条件

[总计划](README.md) · [本机实验、差距与复现](09-baseline-evidence.md) · 下一阶段：[Host Core](02-host-core.md)

本阶段回答一个问题：能否用公开 API 接入 Durable，同时保住现有 Tengen 合同？只产出测试夹具、隔离实验和差距记录，不注册生产路由。验证失败就暂停对应能力的推广，不改走另一套内核。

## 先标出需要解开的耦合

| 现状证据 | 迁移约束 |
| --- | --- |
| [Desktop 共享 Runtime](../../../apps/desktop/src/main/runtime.ts) 与 [Agent 装配](../../../apps/desktop/src/main/agent-runtime/composition.ts) | 会话 IPC、定时和批量任务共享宿主；拆进程后不得分别创建同一会话的控制者 |
| [产品组合](../../../packages/coding-agent/src/composition/runtime-composition.ts) | 除后端工厂，还直接按路径绑定 ownership、读文档、创建子会话和装配重试；逐个改为按后端取得服务 |
| [Kernel 工厂](../../../packages/runtime-core/src/runtime-host/composed-runtime-factory.ts) 与 [执行适配](../../../packages/runtime-core/src/kernel/stateless-agent-core-turn-engine.ts) | 旧实现同时负责帧、队列、错误、流和工具顺序；先抽取可观察合同，不能直接复制整条 Pipeline |
| [会话端口](../../../packages/runtime-core/src/runtime-host/session-backend.ts) 与 [目录服务](../../../packages/runtime-core/src/runtime-host/session-services.ts) | 在线命令、离线读取、历史修改、恢复和后台服务都要路由，不能只改 `prompt` |
| [插件 Renderer 生命周期](../../../apps/desktop/src/main/plugins/plugin-tool-renderer-host-lifecycle.ts) | 注册记录可跨页面刷新存活，旧 handler 不会；无界面执行不能假定插件一定可用 |

## 工作包 0A：同一套输入，两类证据

1. 从 `RuntimeHost` 发起真实会话。固定模型流、时钟、临时工作区和假外部服务，使用真实工具校验、权限和存储。记录消息身份、顺序、事件、错误、usage、取消结果、磁盘重开结果与外部调用次数。用稳定别名替换随机 ID，不删除因果关系。
2. 覆盖普通问答、两次模型请求中间并行工具逆序结束、插队后停止、插件拒绝、压缩后分支、子代理终止。每个场景保存输入、预期和负向断言，禁止用两套实现同时执行真实操作。
3. 以 [引擎合同](../../../packages/runtime-core/test/kernel/agent-core-turn-engine.test.ts)、[会话队列](../../../packages/runtime-core/test/kernel/session-input-queue-management.test.ts)、[磁盘恢复](../../../packages/runtime-node/test/conversation/turn-recovery.test.ts) 为起点。旧实现测试只是基线，不能替代后端公共入口的差分测试。

## 工作包 0B：隔离验证，先测最难的差异

固定 [Pi Durable 1.10.0](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/README.md) 及匹配的直接依赖。只使用公开导出。先用 `MemoryStorage` 验证行为，再用 `openNodeSqliteStorage` 在两个独立进程中依次打开临时库。不要访问真实凭据、现有数据目录或付费模型。

| 实验 | 必须拿到的证据 | 阻断信号 |
| --- | --- | --- |
| 模型桥 | 用 [HarnessOptions.models](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/src/harness/types.ts) 接受的 `Models` 走一次受控流，含工具、结构化失败、取消及摘要请求 | 只能改写全局网络或把长期密钥交给 Worker；不能把 `StreamFn` 断言成 `Models` |
| 输入与身份 | 相同 `requestId` 断连后重提只产生一份提交；忙时 steer、follow-up、撤回和压缩屏障有可观测的顺序 | 需要另一份可消费队列，或安全停止后仍发下一模型请求 |
| 恢复前置 | 只读打开不调度；测试可写打开、`resume()`、提交和等待各自的触发点，未完成重绑时外部调用为零 | 读历史就执行、上次身份不可还原却继续，或同库存活两个写者 |
| 工具与等待 | `beforeTool` 等待审批后重入；外部操作成功但回执丢失；验证如何认领结果及何时只能报告中断 | 非安全工具被重放，或需篡改 Pi 私有 Task 行才能恢复 |
| 读路径与分发 | 验证 `watch()` 的初始窗口、历史翻页、重连缺口；在 Node 和实际目标 Electron 运行环境核对 SQLite 模块可用性 | 截断窗口被误当成全量历史，或生产包无法打开存储 |

## 输出与退出条件

按能力登记 `原有可观察行为 / 上游版本与入口 / 直接支持、需适配或阻断 / 责任模块 / 失败用例 / 复测结果`。已知差异不得只写“后续兼容”。普通流程和安全语义无未裁决阻断项才进入对应实现；可以先进行与阻断项无关的 Host 收敛。

实验依赖只进入隔离的验证范围。正式建包按[工作区规则](../../monorepo-new-package.md)接入，不创建第二套工程。停止实验时关闭存储、释放租约、清除本次临时数据，默认运行路径保持原样。
