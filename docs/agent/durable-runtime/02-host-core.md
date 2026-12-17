# S1 · 将真实系统操作收敛到 Host Core

[总计划](README.md) · 前置：[基线](01-baseline.md) · 下游：[Durable 后端](03-durable-backend.md)、[操作协议](05-operation-protocol.md)

**先改调用边界，不先拆进程。** 选取读文件、带修订写入、前台命令、后台操作四条路径。旧后端也能用同一实现验证授权和资源行为。S2 在只读切片通过后即可启动。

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

**停止点**：S1B 分项完成。接续 S1C 前后台命令及断连清理、S1D 全入口覆盖审计和 S1 整体验收。未启动 S2，M1 仍为进行中。

## 放行与回退

用临时工作区和受控进程验证：拒绝时无文件变化、无子进程、无外部请求；并发满载后仍可取消；超时无孤儿进程；同一授权不能跨会话使用。保留原有错误码到宿主的映射测试。旧调用点逐条切换且每次只执行一次，完成一项就移除被替换的直连入口。

发生越权、双执行或资源泄漏时停止对应能力，先收尾已准入的操作。仅在未开始的调用上回退到经过同等验证的原实现；不在失败时绕过新授权重试。独立 Node 进程或访问合同本身都不能约束拥有原生 Node 权限的任意代码，此类扩展不得据此降低信任要求。
