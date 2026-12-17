# S1 · 将真实系统操作收敛到 Host Core

[总计划](README.md) · 前置：[基线](01-baseline.md) · 下游：[Durable 后端](03-durable-backend.md)、[操作协议](05-operation-protocol.md)

**S1 已完成进程内切片验收。** 选取读文件、带修订写入、前台命令、后台操作四条路径。在原 Kernel 上验证授权与资源行为，不拆进程。后续 [S2](03-durable-backend.md) 仅复用受管只读入口，没有把其他能力迁入新后端。

## 模块去向

| 复用对象 | 调整方式 |
| --- | --- |
| [能力合同与访问控制](../../capabilities/README.md)、[capability-runtime](../../../packages/capability-runtime/README.md) | 复用 Capability ID、Registry、Provider 路由、约束、访问会话和审计；插件 manifest 到能力的映射留在插件适配器。不要再建一套权限 ID 或授权表 |
| [runtime-tools](../../../packages/runtime-tools/README.md) | 保留 Tool Schema、可见性、绑定、模型参数到操作参数的转换。Tool 名不等于 Capability ID；同一工具可以申请不同能力 |
| [runtime-node](../../../packages/runtime-node/README.md) | 保留现有文件、Shell、进程、模型网络、MCP、制品实现；以受限的领域操作接入，禁止从 Agent 直接取底层句柄 |
| [runtime-desktop](../../../packages/runtime-desktop/README.md) 与 CLI 装配 | 注入工作区、用户交互、沙箱和实际 Provider。UI 只返回对指定请求的裁决，不负责最终授权 |
| [SSH 传输](../../../packages/ssh-transport/README.md) | 目标绑定到当前会话的远端身份和根目录。执行失败不得切换到本机同名路径 |

仅当资源准入、释放和审计确实被两个宿主复用时，将通用实现集中为候选 `@tengen/host-core`。不得反向引用 Desktop、Coding Agent 或 Pi。已有工具并发 Gate 管产品逻辑并发，Host 管实际系统资源；不可嵌套占有同一许可证等待自己。

## 一次调用如何通过

1. Runtime 从可信会话取得主体、工作区、授权上限和执行代次。Agent、插件或 RPC 传入的关联 ID 不构成授权。工具 Schema 校验和产品 Hook 在对应产品适配器完成。
2. Host 按最终参数解析目标和操作类型。检查路径归属、链接、远端身份、权限与沙箱。授权范围为提交时上限、当前用户授权、Agent/插件范围、资源策略的交集。设置放宽不追授，明确撤权立即生效。
3. 需要审批时生成绑定主体、目标、规范化参数摘要、有效期和操作身份的请求。等待不占进程槽；唤醒重新检查。改参、换根、换账号或超时不得沿用旧批准。执行前校验实际打开对象及修订；不能验证则拒绝。
4. 按能力类别、会话及全局预算准入。队列有界，可取消，饱和返回明确的忙碌错误；只等待资源，不代替 Durable Inbox。命令退出后收集终态、回收进程组，再释放配额。
5. 返回类型化结果、阶段、可重试性及制品引用。诊断只记录脱敏关联 ID、能力、判定、耗时和拒绝类别；不记录凭据、附件、命令正文和授权材料。

## 提交切片

- **1A 读路径**：从 Desktop 和 CLI 的 `read` 进入同一授权门，验证允许、越界、远端不可用和取消。复用旧工具返回合同，不改变插件签名。
- **1B 写路径**：`edit/write` 绑定原始版本，冲突返回可诊断错误；审批后文件被替换不得覆盖。插件和嵌套工具也要经过同一门。
- **1C 命令路径**：前台、转后台、断连查状态、取消以及退出清理。保留[后台输出与历史 ID](../../adr/background-task-persistence.md)，不把旧 `b1` 等展示 ID 当成全局操作键。
- **1D 覆盖审计**：列出每个入口的实际执行者，包括插件命令、MCP、子代理、Code Mode、SSH、模型网络。标记受支持、拒绝或待迁移；新增入口不得以直连 Node 作为失败兜底。

## 接续验证记录

2026-12-16，Windows 工作树 `dedb151`，Node 24.24.0 / pnpm 12.29.0。保持原 Kernel 和会话格式，不新建 Host 包。先在原宿主内复用能力注册、访问会话和文件工具，避免为同一权限再设一套状态。

- **基线复核**：Pi Durable 1.10.0 补丁 `ebbd514a` 与锁文件匹配，17 文件 73 项通过。跨包首次选测在[原生扩展测试](../../../packages/coding-agent/test/pi-extension-compat.test.ts)原第 62 行失败：真实 `pi-ai` 开发依赖可解析，首先缺失的变成 `pi-coding-agent`。独立复核后改成同一扩展分别从自带模块和显式 Pi 兼容入口加载，未改生产加载器或插件权限。
- **文件和目录**：[受管读取](../../../packages/runtime-node/src/coding/tools/read/file-read-session.ts)对沙箱目标绑定授权、校验文件描述符、复核撤权。独立评审发现的[产物目录](../../../packages/runtime-node/src/sandbox/node-sandbox-host.test.ts)和 [SSH 本机例外](../../../packages/runtime-ssh/src/ssh-tool-environment.test.ts)替换反例原第 119、293 行分别误放行和返回标记内容；另测根别名改指、延迟建目录、同名远端项目。现均通过。远端仍按[既有登录账号权限](../../../apps/docs-site/content/docs/reference/security-and-data.mdx#ssh-远程项目)运行；工作区用于定位目标，并非远端 OS 沙箱。
- **审批与扫描**：[实际工具路由](../../../packages/coding-agent/test/runtime-core/session-execution-runtime.test.ts)原第 239、250、312 行在应拒绝时返回目录。统一 `dir_tree` / `tree` 分类后，按纠正后的目标审批，两次扫描均复核。原[目录测试](../../../packages/runtime-node/test/coding-suite/tree/tree-runtime-contract.test.ts)第 256 行取消未通知子进程，第 134 行缺失目录只返回 ENOENT；已复测终止及原有提示。沙箱审批的 Hook 与宿主共享两分钟期限，过期按拒绝处理，主动取消保留原原因；[过期反例](../../../packages/coding-agent/test/runtime-core/sandbox-permission-policy.test.ts)原第 52 行信号未撤销。
- **传输**：[受管读取](../../../packages/ssh-transport/README.md#helper-文件读取与取消)等待 helper 回执有界，迟到不交付，通道未决配额只随原回执或断连释放；不关闭共享终端。执行器在 `exit` 到 `close` 之间仍响应取消和超时，关闭本机管道不等于远端已停止。
- **验证**：`pnpm run check:quick`、`pnpm run check`、`git diff --check`、`pnpm run test:changed --dry-run --base origin/dev` 和 `pnpm run test:changed --base origin/dev` 通过。定向集成 15 文件、214 通过、1 个 POSIX 进程组用例在 Windows 跳过；与跨包选测重叠，不加总。跨包有环境跳过及 jsdom 未实现 Canvas、滚动的提示。未验证真实 SSH、Unix 实机沙箱、正式制品或 UI。

- **远程会话的本机资料**：[Desktop 用例](../../../packages/runtime-desktop/src/remote-local-read.test.ts)区分本机路由和授权。只自动读取可核实的技能资源、当前会话附件及产物。未核实的旧附件或临时引用逐次确认，不缓存；无交互端、敏感路径和其他会话的产物拒绝，不转发远端。`fb38521` 用原请求 ID 清理过期提示。
- **只读工具闭环**：[RuntimeHost 回归](../../../packages/coding-agent/test/durable-runtime/host-read.test.ts)在旧 Kernel 上通过受控模型调用真实 `read`，关闭重开不重复读取。原第 28、76、87 行分别复现沙箱缺失仍可选回共享工具、硬撤销后仍返回内容和宿主看不到授权。修复后连同旧后端及工具目录合同 4 文件 46 项通过。这是原宿主的证据，不是 Pi 后端的验收。
- **字节预算**：[大文件回归](../../../packages/runtime-node/test/coding-suite/read/large-read.test.ts)覆盖 32 MiB 以上普通文本分段扫描、UTF-8 和 GB18030、行号及续读。图片、PDF、必须完整读取的指令文档和二进制超限时拒绝。普通 SSH 和 WSL 单次流式读取，helper 分段最多 1 MiB；大小一致不能证明远端没有等长改写。32 MiB 是整文件原始字节上限，不是进程峰值内存承诺。
- **续接与写入**：[任务归属](../../../packages/runtime-node/test/coding-suite/command/background-task-persistence.test.ts)原第 91 行新任务日志误入旧目录；现按启动身份固定存储和进程组登记。SSH 断连原本重复写入并误报成功，现不补发；[无 helper 回环](../../../packages/runtime-ssh/src/ssh-edit-conflict.test.ts)验证过期修订拒绝、重读后成功，临时文件过早 EOF 不发布。不能据此宣称跨连接或任意外部写者的原子比较更新。

### S1B 写路径（2026-12-17）

在 `fb38521` 后已有工作树上接续，Windows、Node 24.24.0 / pnpm 12.29.0、Go 1.25.3。仅验收写路径，不切换后端、会话格式或插件签名。

- **会话与审批**：[RuntimeHost 写入](../../../packages/coding-agent/test/durable-runtime/host-write.test.ts)原第 163、185、230 行分别复现同名插件或会话工具绕过审批、撤销后仍列出写工具、缺少写能力记录；追加反例原第 121 行同名替换物被旧许可覆盖。`edit/write` 现在由会话宿主独占，复用 `WRITE_FILE`、读写共享配额和脱敏审计。会话许可跟随实际发布的文件身份，不跟随替换物。真实子会话不能借用父会话的批准；[扩展刷新与 SDK 覆盖](../../../packages/coding-agent/test/runtime-core/extension-tool-runtime.test.ts)原第 44 行可接管同名工具，现拒绝接管。Code Mode 仍只读。
- **本机与插件**：[受管提交](../../../packages/runtime-node/test/coding-suite/write/local-file-mutation.test.ts)原第 137、161 行分别复现回调结束仍能使用许可和父目录替换误报读取拒绝。复核原始字节、实际打开对象、父目录及暂存对象，冲突返回 `file_revision_conflict`，不自动重试。[Desktop 插件](../../../apps/desktop/src/main/capabilities/foundation-filesystem-provider.test.ts)原第 96、108、148 行复现同内容替换误写、撤销仍建目录、SSH 写忽略冲突。`fs.writeFile` 以插件激活会话而非伪造的 Agent 身份授权，复核项目根、规范目标及撤销；插件冲突映射到 `CONFLICT`。不改变普通 UI 保存入口。
- **远端**：[工具回环](../../../packages/runtime-ssh/src/ssh-edit-conflict.test.ts)原第 60、72、78 行复现等内容替换或改链误写、保护策略漏检和原始祖先替换。工具与插件共用[连接上的目标快照和条件提交](../../../packages/ssh-transport/src/ssh-mutation.test.ts)，变更或无法核实时不直写、不切本机；[helper](../../../apps/ssh-helper/internal/server/fs_write_test.go)原第 44、92 行复现删除、类型变化和暂存后换文件漏检，现发布前复核。SSH 沿用登录账号权限，不引入远端 OS 沙箱。
- **验证**：16 个定向测试文件，269 项通过，3 项环境跳过（csh、Unix helper）；`check:quick`、`check`、`check:types:build-surfaces`、`git diff --check` 及分支选测预检通过。Go 文件级 `test -race` 9 个场景及 Linux/amd64、Darwin/arm64 全包 `vet` 通过。Windows 缺少 `make` 且无法编译全包 POSIX 进程 API；未运行 Unix 实机 helper、真实 SSH、UI 或制品测试。最终复核与发布不是针对任意外部写者的原子 CAS；不能用该结果宣称原生扩展已被隔离。
- **跨包复核**：首次 `pnpm run test:changed --base origin/dev` 在未改动的 [Marketplace 套件](../../../apps/desktop/src/main/abilities/open-marketplace/marketplace-bundle-service.test.ts)第 75 行触发 10 秒超时。该测试模拟了压缩包，但安装前仍走默认清单请求。单独选测 9.4 秒通过，禁用外部 HTTPS 后 1.2 秒通过；离线 Desktop 关联 40 个文件、230 项通过、2 项跳过。未修改该测试或放宽超时；恢复默认环境后完整重跑 `pnpm run test:changed --base origin/dev` 通过（含平台跳过项）。

### S1C 命令路径（2026-12-17）

起点 `fb38521` 的多会话工作树已作为 `b548cd1` 单独提交。沿用原有后台服务、v1 记录和展示 ID，不创建另一套任务表、调度器或操作日志。以下行号指修复前的测试位置。

- **准入**：[命令能力](../../../packages/capability-sdk/src/foundation/command.ts)只接收最终命令、cwd、是否后台及可选正数秒级硬期限。`RUN` 通过原有 Hub、AccessSession、精确 Grant 和调用约束路由；进程句柄、宿主环境与远端连接不作为可序列化输入。会话装配生成匿名主体，执行前复核当前会话、本机根身份和撤销信号。未给插件新增默认 Grant。诊断通道 `tengen.runtime-node.command` 不记录命令、输出、路径、原始会话 ID 或审批材料，既有会话日志与快照不等于诊断日志。
- **资源**：[有界调度](../../../packages/runtime-node/src/coding/shared/host-capacity.ts)一次取得宿主进程及会话环境两个名额。命令运行 16 / 4，等待 64 / 8，排队上限 10 秒，队满或超期为可重试的 `command_busy`；文件池沿用各自限额。审批在队列外；停任务和查输出不依赖启动槽。默认前台 45 秒软等待，超时只移交原任务及输出；显式前台超时为硬期限，显式后台仍忽略 `timeout`。任务、接管组及重连中的已有组均计入，停止意图不等于退出。关闭服务时，普通已接管组仍按旧约定保留并解除观察；已请求停止的组等待收尾。
- **宿主和沙箱**：[受管命令](../../../packages/runtime-node/test/coding-suite/command/managed-command.test.ts)原 45、70、81、93 行复现身份/根/释放/预取消误放行、跨会话查询、无退出码误报成功和接管时超额准入。[原 Kernel 命令](../../../packages/coding-agent/test/durable-runtime/host-command.test.ts)原 37、39、196、212 行复现审批期间换参、换会话、临启动撤权或过期仍执行/缓存。现在按修正后的命令和写根审批，三平台在最后一次异步准备后同步检查，过期不发布许可。原[任务控制](../../../packages/coding-agent/test/runtime-core/session-execution-runtime.test.ts)第 355 行可用另一会话读取 b1；现读、停、事件和归档均按启动主体隔离。硬撤销作用于已转后台的原绑定；禁用后台不再只隐藏控制工具。
- **进程收尾**：[Windows 真实受控进程](../../../packages/runtime-node/test/coding-suite/local-command-host.test.ts)原 134 行取消返回时仍能探活；[清理屏障](../../../packages/runtime-node/test/coding-suite/process-tree.test.ts)原 52、82、124、157、182、256 行覆盖过早交付、重复终止、迟到强杀、硬期限遗留同组进程及无界等待。当前 Windows 同时等待 taskkill 和 shell；POSIX 检查进程组，已接管组先 TERM 再升级，确认有界。失败明确返回未核实，不能证明所有外部后代消失。无法重新接管的历史 detached 组不再推断为成功。
- **断连**：[SSH 监督](../../../packages/runtime-ssh/src/ssh-command-supervision.test.ts)按原 helper 任务 ID、启动时间、PID、命令、目录和输出偏移核对。派发前取消不启动；启动回执等待 60 秒，停止等待 10 秒，迟到启动回执只尝试清理，不覆盖失败；每通道最多 16 个未决启动。原 77、92、116 行复现日志读错即失去管理权、仅关通道误报终止和补查时断线；[连接测试](../../../packages/ssh-transport/src/ssh-connection.test.ts)原 257 行首次重连失败后永久不可用。现在可再次重连，丢失 kill 回执后只查询，不重复执行。无 helper 时没有远端退出证据则按未核实失败处理。
- **远端组**：[helper 测试](../../../apps/ssh-helper/internal/server/proc_test.go)及隔离反例原 313、321、324 行发现只看 wrapper 退出文件会提前成功并删除记录。现在同时检查组消失与退出码，组长身份不符不发信号。Linux 检查原日志句柄，Darwin 核对 wrapper 与唯一退出路径。新 wrapper 捕获 TERM 以保留升级 KILL 所需的身份；不会追溯修改旧进程。真实宿主崩溃后只有本地历史和可核实的原有接管组；网络断线重连不是宿主重启后重新获得远端任务所有权。

### S1D 入口覆盖审计（2026-12-17）

范围是旧 Kernel 中模型、插件、子会话和宿主可达的**执行入口**，不是按工具名统计进程。下表「受管」指经过本阶段的会话宿主，「独立」指保留原有专用执行者、待统一治理，「拒绝」指没有可用的等权路径时不执行。独立入口不是受管操作失败后的备选执行器。动态工具按其注册来源归类。

| 入口 | 实际执行者与授权上限 | 结论及失败语义 |
| --- | --- | --- |
| Desktop、CLI、SDK 的 `read` / `edit` / `write` | [会话执行运行时](../../../packages/coding-agent/src/execution/session/runtime.ts)绑定原工具目录；本机 [文件会话](../../../packages/runtime-node/src/coding/tools/read/file-read-session.ts)和 SSH 文件端口共用 Foundation 精确授权。沙箱另需目标许可；完全访问仍受会话、修订、受保护路径和预算约束 | **受管**。主体、根、许可、对象或修订不符即拒绝；不换共享实现、不降为无条件写 |
| `ls` / `find` / `glob` / `grep` / `dir_tree`（旧名 `tree`） | [共享工具路由](../../../packages/coding-agent/src/composition/tool-surface/runtime-tool-surface.ts)找到本会话后，由 Node 文件系统、fd/rg 或远端对应端口扫描；沙箱守卫复核路径、递归根、输入与授权 | **受管路由**。缺会话、缺沙箱或命中拒绝列表则拒绝；辅助扫描进程不是用户命令，不计作已统一的命令配额 |
| `bash` / `shell`，显式后台、前台提升、`task_output` / `task_stop`、侧栏任务控制与通知 | [命令会话](../../../packages/runtime-node/src/coding/shared/command-session.ts)在同一槽上绑定最终命令和 cwd；[任务服务](../../../packages/runtime-node/src/coding/shared/background-command-lifecycle.ts)持有进程、日志和通知。沙箱仅前台；禁用后台也禁止自动提升。查询和停止定位到原会话服务，不另起进程 | **受管**。没有启动许可不能直接调用受管服务的 `spawn`；未确认的停止不报成功。任务控制不申请启动槽 |
| 模式切换、显式选择、插件和 Extension 重名、SDK 自定义工具及会话私有工具 | [保留名](../../../packages/coding-agent/src/tool-policy/platform-tool-declarations.ts)和[会话工具合并](../../../packages/coding-agent/src/composition/turn/capability-session-assembly.ts)统一保护以上七个执行名，`bash` / `shell` 表示同一平台槽。插件仍可提供策略和独立名称的工具 | **拒绝替代**。即使没有后端、绑定已换代或被硬撤销也不能接管；不修改插件包、调用签名、普通工具的冲突顺序或旧会话格式 |
| [Code Mode](../../../packages/coding-agent/src/features/codemode/codemode-tool.ts) | 隔离脚本只得到调用帧允许的 `read`、`grep`、`glob`、`dir_tree`；子调用仍校验参数、调用策略及原工具守卫 | **受管转交**；命令、写入、递归、插件替身与 MCP 不进入脚本能力表 |
| `subagent_master`、旧派发/续跑/等待/停止/汇报工具 | [子会话装配](../../../packages/coding-agent/src/composition/subagent/session-assembly.ts)按角色、父工具选择和技能范围创建独立会话。托管与非托管入口都传递父执行模式和后台限制，子会话单独审批，关闭清许可 | **受管转交**。不得借父身份或在模式缺失时默认提权；宿主自定义 Child Factory 仍属于可信实现 |
| 远程项目、WSL、SSH helper、普通通道 | [Desktop resolver](../../../packages/runtime-desktop/src/ssh-connection-resolver.ts)固定目标连接，[SSH 工具](../../../packages/runtime-ssh/src/ssh-tool-environment.ts)固定远端 cwd，无本机环境透传；本机技能、附件和产物例外见 S1A | **受管**。沿用登录账号权限，非远端 OS 沙箱；无远程实现的 CLI、Node 兼容宿主拒绝 SSH。仅在派发前 helper 不可用时选同一远端的普通通道，不在失联后换执行器 |
| 用户直接 Bash（SDK / RPC），原生 SDK 注入 Operations | [SDK](../../../packages/coding-agent/src/host/coding-agent-sdk-bash-adapter.ts)与 [RPC](../../../packages/coding-agent/src/rpc/rpc-bash-capability.ts)按启动会话目录执行；默认 Node Bash 复用本机前台执行器，显式 Operations 由受信调用者提供 | **独立**。不是模型工具或沙箱降级路径；本机执行器拒绝 SSH URI，注入失败不补跑本机。未将用户直接命令套入模型授权或预算 |
| 插件工具、命令、Action、服务、离屏页面和 CLI Provider | 现有 Renderer/主进程桥；[插件 IPC](../../../apps/desktop/src/main/ipc/plugin-execution.ts)从激活会话解析 `command.run/spawn` 所有者，[run](../../../apps/desktop/src/main/plugins/command-runner.ts) 和 [spawn](../../../apps/desktop/src/main/plugins/command-spawner.ts)检查启用、声明和已授予权限，再按 cwd 选本机或远端。Action 调用者不转授权 | **独立**。插件命令不等于 Agent 的命令授权。CLI Provider 使用 pluginId、已启用的声明和 ready 状态，并非逐次 Agent 授权；探测/安装及原生代码仍须信任，不按受管命令宣传 |
| 插件文件、存储、网络、Gateway、密钥、模型/设置和媒体等领域调用 | [能力目录](../../capabilities/catalog.md)及各自 Adapter → AccessSession → Provider；[Desktop 文件提交](../../../apps/desktop/src/main/capabilities/foundation-file-write.ts)有单独写许可。扩展、Hook、Skill 脚本和原生依赖的执行权属于加载宿主 | 文件写入**受管**，其余**独立**；不因新增命令 Token 自动扩展任何 manifest 权限，目录和进程隔离不能替代原生代码信任 |
| MCP 工具、资源、OAuth、长任务与插件 MCP | [Supervisor](../../../packages/runtime-node/src/mcp/supervisor.ts)使用全局、项目或动态服务器配置和[平台范围过滤](../../../apps/desktop/src/main/agent-runtime/mcp-supervisor.ts)，按服务器客户端走 stdio 或 HTTP；[模型工具](../../../packages/runtime-mcp/src/tools/mcp-runtime-tool.ts)为 `mcp_<server>_<tool>` | **独立**。现有服务器配置、凭据、交互与生命周期生效，项目级 stdio 可启动宿主进程，不视为已逐次审批或受 OS 沙箱限制；失败不改用 Agent shell |
| 模型、压缩、补全、嵌入、图片等网络 | [模型网络](../../../packages/runtime-node/src/host/model-network.ts)由平台选择 Provider、凭据、连接池与代理；媒体、插件自有网络依各自端口 | **独立**。明确的直连配置、私网或代理排除不是失败回退；无效代理不转直连。不宣称覆盖第三方原生网络或验证真实 Provider |
| `builtin_browser`、终端、UI 保存、文件树、Git、预览、端口转发及系统操作 | [浏览器宿主](../../../apps/desktop/src/main/builtin-browser/agent-tool.ts)按会话和工作区绑定页面，其余由对应 Desktop 主进程服务、SSH 或 PTY 执行 | **独立**。页面导航、CDP、用户交互和终端不是模型命令的替代执行器；不把 UI 权限当成会话批准 |
| IM/Mobile、知识加工、记忆、技能、历史、结果制品 | 会话请求走已有 Runtime/RPC；[IM 附件发送](../../../packages/coding-agent/src/features/im-send-attachment/tool/im-send-attachment-tool.ts)交给网关；[知识写页](../../../packages/runtime-knowledge/src/writer/knowledge-page-writer.ts)由领域 Writer 执行；其余由各自资源或存储端口执行 | **独立**。场景启用、绝对路径检查、页面规范化都不等于 S1 文件许可。IM 外发范围、知识目录物理边界和独立存储治理待迁移，未据此授予通用文件能力 |
| 计划模式、追问、工具搜索、时间、进度、Todo、Goal、报告和会话控制 | Agent Platform / 原 Runtime 的状态、已加载目录、通知和交互端口；派生系统操作仍按上方实际入口处理 | **独立**。状态工具本身不取得进程、文件或网络句柄；审批端只返回裁决 |

新增入口必须指明执行端、可信主体、允许的资源和失败语义。在宿主拒绝、撤权、超时或回执不明后，不得补调共享工具、本机 Shell、直接 `fs` 或默认网络实现。上述「独立」项仅完成覆盖审计，未开始全面进程迁移。

## S1 整体验收

2026-12-17，Windows，Node 24.24.0 / pnpm 12.29.0 / Go 1.25.3。基线 `b548cd1` 保留既有 S1A/B；S1C/D 实现 `c771bb6`。使用隔离工作区、录制模型、受控子进程、回环与传输替身，无真实会话迁移。Pi Durable 仍为 S0 试验依赖 1.10.0，不作为本次验收执行器。

- **独立复审**：先复审进程收尾与断连，再由两路只读复审分别检查宿主组合、命令资源与恢复；复核修正后的源码和回归用例，原阻断项均已消除。复审本身不计为测试。重点修正硬期限下的同组残留及无界等待、重接管预占、SSH 日志故障/二次断线/进程组归属、平台异步准备后的临启动撤权、子会话限制与清理、命令别名。未以删除校验、降低守卫或延长测试期限处理失败。
- **反例**：[扩展刷新与 SDK 替换](../../../packages/coding-agent/test/runtime-core/extension-tool-runtime.test.ts)原 44 行、[模型工具列表](../../../packages/coding-agent/test/durable-runtime/host-command.test.ts)原 97 行同名 `read`、命令或任务控制替换物仍可见；[未托管子代理](../../../packages/coding-agent/test/runtime-core/subagent-session-assembly.test.ts)原 189 行丢失沙箱模式；[真实子会话](../../../packages/coding-agent/test/durable-runtime/host-child.test.ts)原 42、46 行分别允许后台启动、关闭后保留读许可；[命令切槽](../../../packages/coding-agent/test/runtime-core/session-execution-runtime.test.ts)原 460 行只选 `shell` 时命令消失。SDK / RPC 旧用例原 15、30 行未传入会话工作目录。初次分支回归与 CLI 合同在 [CLI 组合合同](../../../apps/cli-host/test/runtime-composition-contract.test.ts)原 218 行仍要求空闲列表展示已无法调用的替代命令；现同时断言模型、可用工具和空闲列表不提供该命令。
- **用户流程**：原 Kernel 的模型→文件读取/写入/命令→模型→关闭重开，父子会话不同授权，前台软提升和显式后台、查询、取消、硬撤销、日志归档及不重复通知；Windows 真实受控父子进程、三平台受控启动拦截、SSH 断连/迟到回执和禁止重发。CLI 与 Desktop 的续接夹具由直调 `spawn` 改为同时验证直调拒绝、错误主体拒绝、真实注册入口启动和读取输出。
- **门禁**：`pnpm run check:quick`、`pnpm run check`、`pnpm run check:types:build-surfaces`、`git diff --check`、能力目录生成及校验、`pnpm run test:changed --dry-run --base origin/dev` 和 `pnpm run test:changed --base origin/dev` 均通过，分支回归含平台跳过。`pnpm run verify:runtime-contract` 30 文件 159 项通过；`pnpm run verify:artifact:installed` 14 项通过（隔离安装 CLI，不是正式 Desktop 包）。定向 28 文件与分支回归并行时，SSH 回环、子会话各有一例触发 5 秒超时；分支回归完成后用仓库包装器 `--maxWorkers=4` 原期限重跑，**28 文件 360 项通过、10 项跳过**（7 项 POSIX 进程组、3 项 Unix helper）。各套件重叠，不累计。
- **Go 与平台**：helper 的 Linux、Darwin × amd64、arm64 交叉编译和 `vet` 通过；Windows 隔离的 Go `-race` 逻辑反例及 Git Bash 下直接/间接忽略 TERM 的受控 PID、用户 TERM 处理回执通过。Windows 无法原生运行 `Setsid` 等 POSIX API，未执行 Unix 原生全包 `go test -race`。未实测 Linux/macOS 沙箱、真实远端 helper/sshd、真实 WSL、真实 Provider、Desktop UI 或正式 Desktop 制品。
- **放行边界**：全局计数限定在当前进程，配额计受管命令而非其每个后代；不限制后台日志累计磁盘占用。主动脱离进程组、系统权限不足、Windows 根进程先退出、旧 wrapper、PID 验证与发送信号之间的竞态均不能承诺无残留。失联或终止确认超限时按不可核实处理，人工核对后再操作。既有 v1 普通任务的 `killed/dispose` 是宿主中断标记，不是远端已停止的证明。未实现跨宿主崩溃的 Operation 协议、原生扩展隔离或全部独立入口迁移。

**S1 当时的停止点**：S1A–D 完成，S2 尚未启动。保留原 Kernel、会话格式及插件签名，不切换默认后端、不迁移真实数据。`b548cd1` 是命令变更前的代码对照点，而非授权失败时的运行时兜底。当前里程碑以[总计划](README.md)为准。

## 放行与回退

用临时工作区和受控进程验证：拒绝时无文件变化、无子进程、无外部请求；并发满载后仍可取消；超时无孤儿进程；同一授权不能跨会话使用。保留原有错误码到宿主的映射测试。旧调用点逐条切换且每次只执行一次，完成一项就移除被替换的直连入口。

发生越权、双执行或资源泄漏时停止对应能力，先收尾已准入的操作。仅在未开始的调用上回退到经过同等验证的原实现；不在失败时绕过新授权重试。独立 Node 进程或访问合同本身都不能约束拥有原生 Node 权限的任意代码，此类扩展不得据此降低信任要求。
