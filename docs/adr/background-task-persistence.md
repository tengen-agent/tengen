# 后台任务：按会话持久化输出与快照，沙箱只读放行本会话产物

状态：采用

## 背景

后台任务以前只存在于 runtime 进程内：任务表、读取游标和递增 id（`b1`、`b2`…）都在内存里，输出写在系统临时目录。会话历史里留着 `<task-notification>` 和任务 id，但 Tengen 重启后新 runtime 从 `b1` 重新编号，`task_output b3` 要么找不到任务，要么读到另一个新任务的输出。侧边栏「清除已结束」直接从任务表删除记录，之后模型再按 id 读取同样报 not found。

日志放到 Tengen 数据目录后又遇到沙箱：文件工具拒绝整个 `~/.tengen/agent`，macOS seatbelt 拒绝整个 `~/.tengen`，模型在沙箱模式下照着结果里的路径读取会被直接拒绝。工具完整结果（`tool-results`）本来就有同样的问题。

## 决策

- **存储位置与格式**：后台任务写在 `<agentDir>/background-tasks/<会话目录>/`，与 `tool-results`、`mcp-results` 并排，会话目录名由 [`resolveSessionArtifactDirectory`](../../packages/runtime-node/src/host/result-artifact-storage.ts) 统一计算。每个任务两个文件：`<id>.log` 是原始输出，`<id>.json` 是 `{ version: 1, task: <快照> }`。记录先写临时文件再改名；读取时校验版本和字段，不合格的跳过并告警。实现见 [`background-task-storage.ts`](../../packages/runtime-node/src/coding/host/background-task-storage.ts)。
- **哪些输出会持久化**：只有后台任务，包括 `run_in_background` 启动的、前台等待超时转成后台的，以及接管的 detached 进程组。普通前台命令仍写系统临时目录，因为模型看到的截断结果已经进入会话历史。前台命令转后台时，临时日志被关闭、复制进持久目录、删除，快照里的 `outputFile` 换成持久路径。日志改为同步文件句柄写入，保证搬运和读取时内容已落盘。
- **生命周期**（[`background-command-lifecycle.ts`](../../packages/runtime-node/src/coding/shared/background-command-lifecycle.ts)）：服务创建时读回本会话的记录放进归档，id 计数从记录中最大的编号继续。记录仍是 `running` 且无法重新接管的任务：普通命令改为 `killed`、`endedBy: "dispose"`，[S1C](../agent/durable-runtime/02-host-core.md) 起，无法核实的 detached 进程组改为 `failed`、`endedBy: "dispose"`，不再推断 `completed`。这不改动已保存的历史终态。`get` / `readOutput` 同时查当前任务和归档，`list` 只返回当前运行期的任务，所以重启后侧边栏不显示历史任务。`clearFinished` 只把任务移进归档，不再删除。detached 登记记录增加可选 `taskId`，重新接管时沿用原 id。不提供任务存储的宿主仍得到「清除只影响列表」的行为。
- **清理**：Desktop 与 CLI 的会话产物清理器把 `background-tasks` 与 `tool-results`、`mcp-results` 组合在一起，删除会话时一并删除。
- **沙箱只读放行**：宿主把当前会话的 `tool-results` 与 `background-tasks` 子目录作为 `sessionReadOnlyRoots` 交给沙箱环境。
  - 文件工具层（所有平台）：只读工具（`read`/`ls`/`glob`/`grep`/`find`/`tree`）的请求路径和真实路径边界都在这些目录内时直接执行，不检查拒绝列表、不弹授权。写入类工具不受影响。
  - macOS：在敏感目录拒绝规则之后追加 `allow file-read*`，写仍被拒绝。
  - Linux：对这些目录追加 `--ro-bind`。
  - Windows：不放行。原生 helper 的拒读优先于一切放行，无法在被拒绝的目录里开例外；沙箱 shell 本来也读不到宿主临时目录里的旧日志。模型改用 `task_output` 或沙箱 `read`，`task_output` 的工具说明已写明。
- **SSH 远程项目**：后台任务输出本来就落在本机，同样写进本机的持久任务存储。
- **SDK Node 兼容宿主**：不接入持久存储，保持临时文件。

## 备选方案和后果

只把日志迁出临时目录而不持久化快照和 id 序列，重启后任务 id 会被新任务复用，模型可能读到别的任务的输出，比找不到更隐蔽。把记录放在 `TENGEN_HOME` 根下同样会被 macOS 沙箱整体拒绝，也偏离 `tool-results` 已有的布局，所以选择 agentDir 下并单独放行。把 `agent/` 的拒绝规则拆成逐项列出可以让 Windows shell 也读到，但新增的敏感文件会默认可读，不采用。

后果：沙箱从「`~/.tengen/agent` 完全不可读」放宽为「当前会话的两个产物目录只读可读」，内容都是本会话已经交给模型的输出。长时间运行的任务日志没有大小上限，只在删除会话时清理。Fork 出的会话拿到新的会话目录，读不到父会话的任务。升级前写在临时目录的日志不迁移。重启后无法重新接管的远程或 Windows detached 任务只能读取历史输出。
