# S4 · 跨进程协议与外部操作恢复

[总计划](README.md) · 前置：[Host Core](02-host-core.md)、[Durable 后端](03-durable-backend.md) · 下游：[进程拆分](06-process-topology.md)

一个 Durable Task 可能多次进入执行阶段，真实系统操作却不能因此重复发生。协议要能回答三个问题：这是谁的操作、外部效果是否已经发生、当前回调还有没有权提交结果。

## 4A · 先固定最小消息集

下面是内部协议草案，不是已有 SDK。先用同进程回环传输运行合同测试，再对同一夹具使用 Node 子进程 IPC。优先使用由父进程创建的私有通道，不新开公网或本机 HTTP 服务。现有 [Action RPC](../../../packages/action-rpc/README.md) 面向应用能力，不把其调试入口直接交给 Worker。

| 方向 | 最小消息 | 必须明确的结果 |
| --- | --- | --- |
| 控制进程 ↔ 子进程 | `hello`、`ready`、`drain`、`close` | 协议版本、角色、能力、实例代次；不兼容拒绝启动，未 ready 不分配会话 |
| Runtime → Worker | `open`、`submit`、`control`、`observe`、`detach` | 后端归属、已接收与已完成分离、按位置续订或重取快照 |
| Worker → Host | `operation.start/get/cancel`、`output.read` | 已受理、忙碌、等待、运行、终态、状态不明；不可把超时当成未执行 |
| Host → 控制进程 | `approval.request/resolve/retire`、`interaction` | 请求、主体、参数摘要、截止时间与生效代次一致；重复回复不产生第二次执行 |
| Worker / Host → 订阅者 | `progress`、`committed`、`terminal` | 流内序号、事件身份、落盘位置或可恢复引用；慢订阅者不能拖死执行 |

- 请求包含协议版本、请求 ID、方法、截止时间、会话与执行关联、类型化参数。响应在成功或结构化错误中二选一；错误含稳定码、来源、是否可重试和安全摘要。拒绝未知方法、非法字段、超大消息和错误角色。日志走独立通道。
- `requestId` 标识一次可去重的提交；`operationId` 标识一次外部效果；`epoch` 隔离旧进程与旧 handler；三者不可混用。重连保留原操作身份，使用新连接代次。调用主体由可信连接绑定，不相信负载中的角色和路径。
- 流按窗口确认、限速并可取消；进度可合并，终态不可静默丢弃。大二进制、长日志经作用域制品引用和游标读取。序号缺口先取一致快照再续订；事件去重不替代操作去重。

## 4B · 从提交到认领

1. 在发出变更请求前持久化稳定操作键，绑定会话族、Task、逻辑调用、主体、目标及最终参数摘要。用 Pi 公开的任务检查点或可验证的稳定调用身份；不得用随重试变化的 attempt 或 PID 作为幂等键。
2. Host 在首次准入时持久登记该键与资源身份。同键同内容返回现有句柄；同键异内容或跨主体拒绝。执行后保存可验证的终态和受限结果引用，再通知 Worker。操作记录不复制模型对话和调度状态。
3. Worker 以该键在 Durable 提交结果或认领标记，确认提交后才能释放对应恢复资料。不能假设 SQLite 提交和外部 API 调用共享事务。通知丢失由查询补偿，结果重复到达只推进一次。
4. Host 收到断连只撤销该连接，按操作合同决定是否终止真实进程。取消请求不是取消成功；若操作已完成，保留真实结果和取消竞态，不能覆盖为“未执行”。过期回调不得修改新 Turn。

## 4C · 崩溃窗口与裁决

| 故障位置 | 恢复动作 |
| --- | --- |
| Task 已记录意图，Host 尚未接收 | 仅在能证明未执行、权限仍有效且任务可恢复时，用同一键申请 |
| Host 已受理，外部结果未明 | 先查原进程、远端任务或供应商幂等记录。找不到证据即 `unknown`，停止自动推进并提示核实 |
| 操作运行中，Worker 退出 | 仅对声明可接管的操作重订阅。交互型操作无有效交互端时安全等待、超时或中断 |
| 外部成功，Worker 未提交 | 取回原结果。若上游已把非安全工具结算为中断，展示对账信息并要求显式继续，不伪造成功或重写历史 |
| 已提交，确认或 UI 通知丢失 | 按提交位置重建投影，不再调用工具；旧代次的结果由新持有者查询确认 |
| 等待审批时撤权、改参、升级插件 | 旧批准作废，重新校验；资源缺失或撤权时阻止执行，不自动换版本 |

[S0 强退实测](09-baseline-evidence.md)：外部效果已落盘时，Task 仍为 `running`，`LiveDoc` 工具槽可能仍为 `sleeping`。一旦恢复调度，非安全工具可能产生 `interrupted` 错误后继续请求模型，最终 Submission 仍为 `done`。因此在任何会启动调度的入口前完成未决操作对账，不把显示状态当作操作回执。

按 [Pi 工具恢复合同](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/README.md#tools)，普通工具中途崩溃默认可能结算为 `interrupted`。首选把长操作变成可查询的受管任务，先验证持久等待和唤醒；仅当整个入口可重复进入且 Host 可防重时才允许 `replay: "safe"`。禁止对任意 Shell、插件或外部计费接口一律声明安全。

**放行**：在上述每个窗口注入退出、超时、重复请求、错序和撤权；核对真实操作计数、Host 终态、Durable 提交和用户所见结果。未知结果必须可见且不自动重放。不能证明操作归属或无法限制旧连接时，停止新准入、隔离未决操作，禁止回退成直连调用。

## M2 隔离实施与故障记录（2026-12-17）

基线 `da429303`，平台与门禁见[总计划](README.md)。以下是独立测试进程，不是生产进程拓扑。`@tengen/runtime-node/durable` 单独导出 Host 与协议实现，正常宿主不因导入原入口而启用 SQLite 或进程服务。

### 4A 合同

[请求与响应校验](../../../packages/runtime-node/src/durable-protocol/contract.ts)和[连接生命周期](../../../packages/runtime-node/src/durable-protocol/peer.ts)固定版本、方向、握手能力、截止和交换身份。主体、角色、会话族和 epoch 由父进程的私有通道装配；旧代必须撤销，不能采信负载中的权限。`requestId` 是一次请求，交付敏感缓存结果仍需实时授权，不等于物理键。帧 128 KiB；窗口 1–32；按连接限制流量、并发、去重键数和回执缓存。过期回执不能触发第二次启动。观察代次与 ACK 独立，进度可合并，出现缺口必须重取快照。[流控制](../../../packages/runtime-node/src/durable-protocol/stream.ts)不保存第二份历史。`output.read` 传作用域引用和游标，具体制品读取仍须 Host 校验。无调试或 HTTP 入口。

[同夹具](../../../packages/runtime-node/src/durable-protocol/protocol.test.ts)先回环后 Node IPC，各 3 项；连同[故障注入](../../../packages/runtime-node/src/durable-protocol/faults.test.ts)和[独立复审回归](../../../packages/runtime-node/src/durable-protocol/review.test.ts)共 3 文件 46 项。初版预备快照时取消原第 79 行返回了过期快照；复审原第 55、99、139、141 行分别验证了缓存绕过撤权、迟到 detach、旧键误拆新流和同位置终态丢失。二审原第 257、295、300 行验证了同名观察逆序、应答前窗口溢出以及快照与事件顺序。另测 64 个普通请求满载、72 个查询超时和 drain/close 被拒绝或悬挂。只读等待收尾不等于真实操作取消。二审四个原场景已独立静态复核。

### 4B 身份与裁决

1. [受管工具](../../../packages/runtime-pi-durable/src/operation.ts)只在激活且授权时进入，普通工具仍为 `unsafe`。以会话、Agent、主体、版本、原 Task 与逻辑调用构造稳定 ID，目标和**最终**参数摘要同键校验。执行前用 Task memo 固定身份，并在同库控制文档保留待认领引用。后者不含输入正文、结果或调度状态，解决 Task 终态删除 memo 后取消仍未核实的窗口。
2. [Host 准入](../../../packages/runtime-node/src/durable-operations/index.ts)以物理键和逻辑调用双重约束去重。只允许显式 `provision: true` 首建；重开核对私有父目录标记、文件身份及库内随机标识。丢失或替换库不能当空库接管。[收据](../../../packages/runtime-node/src/durable-operations/receipts.ts)只记录物理关联、取消意图和终态短结果，不能据此推进模型。读取受连接、请求信号与 30 秒上限约束，过期返回未知；真实停止仍须等待原执行者的证据。
3. [重开](../../../packages/runtime-pi-durable/src/recovery.ts)在可写打开前核对[原批次](../../../packages/runtime-pi-durable/src/verify-batch.ts)、归属、原绑定和收据。挂起用原生 park 与 signal，唤醒只查原收据；已提交的结果核验原 Entry。恢复到工具检查点后停止，下一次推理由用户显式继续。中断工具的历史不改写；[对账](../../../packages/runtime-pi-durable/src/queue-control.ts)先展示物理状态，只有明确确认同一 ID 与真实终态才逐项解除未决引用。新输入、继续、队列释放及分支不得越过未决效果。

### 4C 证据

| 故障 | 预期及观察 |
| --- | --- |
| 发出前退出 | 原 Task 已写意图，未到 Host。物理计数 0，重开不能将 `not_found` 解释为可补发。 |
| 已受理、结果不明 | 物理端只执行一次。等待者得到 `operation_unknown:<id>`；重开拒绝推进，未重发或伪造结果。 |
| 运行中失联 | 带附件输入 → 真实 `CodingAgentToolDisclosureRuntime` 首帧只列 `tool_search` → 第二帧加载并调用 `render` → Worker 经私有 IPC 请求 `operation.start` → Host 回环 `approval.request/resolve` → 获准后启动作业 → `sleeping` 提交后退出 → 新代重订并再次查收据 → 显式继续后回答。核对三次模型请求、搜索与渲染各一条结果、一次批准、一次物理执行。`render` 是隔离受管声明，交互和外部作业是替身，未加载真实 Renderer。 |
| 外部成功、Worker 未提交 | 强退后撤权、目标改变和产品版本变化均不能接管；原绑定恢复只查询收据。另测 `continue` 中途强退、调用丢回执、产品门拒绝零启动。 |
| 已提交后强退 | 分别在工具 Entry 已提交但 Generation 未收尾、整轮提交但 UI 未确认时退出。原结果只有一条，重提不启动第二次；覆盖模型传数字字符串、最终以数字执行。 |
| 审批、取消与错序 | 等待时取消、调整目标、权限或代次，过期或重复裁决不再启动；挂起时请求取消但物理端仍在运行，关闭重开禁止继续，终态成功只能显式对账，不改写中断记录。 |

[实际 Worker 与 Host IPC](../../../packages/coding-agent/test/durable-backend/operation.test.ts)使用受控模型、带附件的隔离输入与独立 Node 进程，实际作用次数由进程外记录。首轮 9 项中，原第 94 行工具 Entry 已提交时仍阻断；原第 122 行未知结果只见 `Harness is closed`。追加撤权与重开组合时，原第 144 行在工具 Entry 已提交但 Generation 未结算时向已撤权的新代返回了历史；第 178 行重开只有泛化错误。现在接管前还要用原键通过 Host 查询权限，核对终态、错误标志与已提交正文；不能核实则拒绝并显示已验证的操作 ID。

[Host 单机](../../../packages/runtime-node/src/durable-operations/host.test.ts)与[进程竞争和退出](../../../packages/runtime-node/src/durable-operations/recovery.test.ts)共 2 文件 30 项。原第 155、210、243 行分别是审批期间取消仍派发、删除整个收据目录后派发两次、查询挂起不释放。请求级超时原第 231、248 行未结束；补测后通过。套件间有交集，不相加。

### 原插件与混合批次

- [原包联合流程](../../../apps/desktop/src/main/plugins/durable-plugin-runtime.test.ts)以真实 `remotion-renderer` 注册原激活代次，宿主保持原 Handler 租约；不持租约时真实贡献服务拒绝调用。首帧验证附件标记，`tool_search` 后才显露 `render_remotion_video`。Worker 通过私有 IPC 请求 `operation.start`，Host 经控制端回环审批后才调用原 handler。媒体作业已受理、Pi 持久挂起后进程退出 77。新 Worker 从原库读取附件记录，首次查询仍在运行，重订后第二次查询才允许原 handler 完成。模型收到的唯一匹配项必须是原调用、原操作 ID、成功摘要及最后一条消息。记录 3 次模型请求、1 次审批、1 次受理、1 次产物交付、1 条渲染工具结果。
- [隔离 Host](../../../packages/coding-agent/test/durable-backend/operation-host.ts)使用 SQLite 物理收据，宿主和无窗口 Renderer 在 Worker 退出期间存活。附件验证元数据和视图，不读取用户文件。审批交互、媒体、文件和通知源是替身；没有真实渲染、付费或窗口。原订阅测试第 32 行及 Desktop 原第 409 行因同键重复 `wait` 报 `Session is closed`；写信号也会再发布 `sleeping`。现同轮按原 Task 认领一次订阅，终态与取消信号一起释放。重开不复跑 PreToolUse 或物理 handler。
- [Worker 15 项](../../../packages/coding-agent/test/durable-backend/operation.test.ts)包括前述首轮 9 项。混合批次同时存在明确拒绝、已提交、已执行未提交、仍等待；三次物理启动。先注入单项 `unknown` 阻断全部推理，再按原键逐项核对，按四个调用的原序各交付一次。旧单键路径原第 133/182 行超时；加入无键拒绝后原第 187 行误阻断。现在区分 Pi `blocked` 诊断、产品 `notIssued` 身份与已派发收据，不能把没有证据的任务当作未执行。
- [原产品门](../../../packages/coding-agent/src/composition/turn/acquire-product-turn.ts)核验插件、工具、激活代次及目标；按产品 Schema 校验，改参或类型转换后复核授权。已受理不等于成功，[结果 Hook](../../../packages/coding-agent/src/interception/tool/pipeline.ts)只处理终态，宿主收据和产品投影分别核验。产品用例原第 115、117、118、146 行分别复现无效输入被派发、Hook 看到 `running`、脱敏输出丢失、转换后未授权。Worker 原第 214 行合法 2100 行短文本被裁剪后误拒；现同为 16 KiB 上限，另用隔离插件的 `item` / `quantity` 声明经真实校验链先拒绝非法输入、再提交多行投影，重开只交付合法调用一次。
- 原第 193 行发现缺失原结果门、同名换代直到启动后才失败。现在激活身份纳入策略指纹，整批未交付结果门须在 `Harness.open` 前恢复，缺失时不更改原等待，原代仍能接管。已独立静态复核并以进程退出用例验证。普通插件仅已提交事实可恢复，未声明的调用不获得 `safe`。

**限制及回退**：不对任意 Shell、插件原生代码、计费 API 或远端身份承诺恰好一次。未实际创建 Task 的串行尾项、未确认的普通调用、身份/版本/结果门缺失、无法核验的分支或子任务均阻断；每种真实插件并未逐窗口交叉测试。停止新准入，退休旧连接并保留执行库、相邻文件、私有身份标记及 Host 收据；不能清库、改任务、重发或交给 Kernel。
