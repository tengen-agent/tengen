# Tengen 普通子代理 V3：职责管理、统一调度与执行卡片

> 状态：**已实施核心流程，未发布**。本文保留原设计基线 `8ba8a7d` 与备选方案，§2 和 §4.3 的「当前实现」指改造前。以 [运行说明](README.md) 和 [架构决策](../../../adr/subagent-master.md) 为实际兼容边界。

## 1. 已确认的架构选择与实施建议

**已确认采用 C：混合模式。** 五种基础职责随 Tengen 内置，不依赖插件；用户可在本地创建职责，插件可声明额外职责。三种来源共用一个职责目录、一套权限校验和同一个 `subagent_master`。插件不接管调度，也不需要启用智能体团队。此决策已确定，具体清单字段与交互细节仍为实施建议，尚未上线。

| 用户要解决的问题 | 建议行为 | 对应章节 |
| --- | --- | --- |
| 派发后看不清谁在用什么模型做什么 | 按派发调用聚合，显示职责、会话别名、任务简要、实际模型和思考强度，点击追踪执行 | §7 |
| 职责写死、不能改 | 「能力管理 → 子代理」统一管理内置、用户自定义和插件贡献的职责 | §3、§4 |
| 内置职责只有三种 | 改为探索、审查、实现、验证、界面五种；批量和 Todo 是执行方式，不再占一个职责 | §3 |
| 权限、成本和并发不可控 | 每个父会话独立限流，职责配置是能力上限，派发只能在上限内选择 | §4 |
| 控制工具分散、无法按轮取结果 | `subagent_master` 提供七项操作，支持容量查询、单派、批派、异步通知和续做 | §5、§6 |
| 不想把普通会话变成团队 | 不创建团队、成员、共享任务板或常驻身份；不增加强制派发指令，不自动拆任务 | §5、§8 |

**关键取舍：保留现有调度内核，调整身份、排队和结果记录，不另建一个调度器。** 仅改七个工具的名称无法保证旧任务可找回，也不能可靠地区分「本轮补充」与「下一轮新任务」。反过来，复用团队模型会引入不需要的成员路由、共享上下文和团队生命周期。这里复用的是模型选择器、会话能力策略和已有子代理运行时，不是团队调度。

## 2. 代码基线与必须先处理的问题

以下链接均指向仓库现有实现。行号用于定位当前基线，后续以符号为准。

| 已核对的现状 | 对实现的直接影响 |
| --- | --- |
| [profiles.ts](../../../../packages/coding-agent/src/composition/subagent/profiles.ts) 第 55–116 行注册 `general / explorer / workflow`；[profile-policy.ts](../../../../packages/coding-agent/src/composition/subagent/profile-policy.ts) 已归一化工具、MCP、技能、上下文、Todo、工作区策略 | 以定义编译成现有 Profile。不要给每种职责在调度器写一个分支，也不要把可执行回调写进用户配置。 |
| [context-assembly.ts](../../../../packages/coding-agent/src/composition/session-initialization/context-assembly.ts) 第 172–203 行读取父模型与强度；[session-assembly.ts](../../../../packages/coding-agent/src/composition/subagent/session-assembly.ts) 第 290–301 行直接用于 child 初始值 | 现状是创建时继承，不是实时跟随。新方案显式解析选择，并记录实际使用值，避免排队时父模型变化导致漂移。 |
| [tool-registrations.ts](../../../../packages/coding-agent/src/composition/subagent/tool-registrations.ts) 注册七个父控工具；[批派工具](../../../../packages/coding-agent/src/composition/subagent/tools/dispatch-workflows/dispatch-workflows-tool.ts) 每批最多 8 个，固定为 workflow，有 `title`、Todo 和批次屏障 | 新入口应允许一批派发不同职责，保留批次和 Todo 能力；现有 `report_to_parent` 仍仅供子代理使用。 |
| [subagent-dispatcher.ts](../../../../packages/runtime-subagents/src/subagent-dispatcher.ts) 第 18、72–152、191–214 行：默认并发 3；单派满员报错，批派才排队；新批次会清理同类型已完成和失败项；终态续做满员也报错 | 单派、批派、续做统一公平排队。新入口不可照搬 `spawnMany` 的同类型清理，否则历史列表、按轮读取和后续追加都会丢失目标。 |
| [subagent-run.ts](../../../../packages/runtime-subagents/src/subagent-run.ts) 第 222–245、263–297、330–335 行：先有临时 ID，绑定会话后换 ID；`finalText` 取最近回复，失败、中断也递增 `generation` | 必须有不变的对外 ID、独立成功结果编号和轮次边界。不能用 `generation`、消息条数或 `finalText` 推算轮数。 |
| [child-handle.ts](../../../../packages/coding-agent/src/composition/subagent/child-handle.ts) 第 41–46、96–103 行分别使用 `appendContext` 和 `deliverContext`，读取最后一条 assistant 的文本；[状态持久化](../../../../packages/coding-agent/src/composition/subagent/state-persistence.ts) 第 199–222 行按 ID 还原最新快照 | 这不是逐轮结果仓库。即时消息缺少消费确认，活跃时的 follow-up 也不能直接当作独立结果轮。 |
| [Coordinator](../../../../packages/runtime-subagents/src/coordinator.ts) 第 107–117 行按当前批次成员的终态通知；[Delivery](../../../../packages/runtime-subagents/src/delivery.ts) 按 ID 和代次认领并裁剪正文 | 批次必须绑定首次执行，不能因成员续做而延迟或重发；查询结果不能消费通知，也不能拿被裁剪的通知充当原文。 |
| [能力管理路由](../../../../apps/desktop/src/renderer/router.tsx) 第 113–123 行及 [AbilitiesManageView](../../../../apps/desktop/src/renderer/domains/abilities/components/manage/AbilitiesManageView.tsx) 只接收 `skills / plugins / mcp`；[SubagentReplyCards](../../../../apps/desktop/src/renderer/domains/conversation/components/message-list/SubagentReplyCards.tsx) 已按 `originToolCallId` 关联任务 | 扩展现有页面和会话组件，不另建控制台。现有卡片已有状态、类型、耗时与进度，主要缺少模型数据和清晰的信息层级。 |

## 3. 五种内置职责与管理体验

### 3.1 五种职责，不是七种

参考用户提供的 `explorer`、`code-reviewer`、`fixer`、`test-runner`、`ui-designer` 五份定义的任务边界和反馈方式，**不复制其中的模型账号、外部文件格式或完整指令**。内置 ID 稳定，显示名可改，以下为出厂值。`本地读取` 指宿主实际注册的 `read / grep / glob / dir_tree` 等只读工具；命令、浏览器等仅在宿主有该能力且获授权时可用。

| ID / 显示名 | 何时委派、期望返回 | 默认工具上限 | 上下文 / 技能 / MCP / Todo |
| --- | --- | --- | --- |
| `explorer` 探索 | 跨文件定位、调用链、配置追踪；返回路径、行号、结论和不确定项 | 本地读取；保留 Tengen 原有只读默认，不照搬参考中的 Bash | 新上下文 / 继承 / 关 / 关 |
| `reviewer` 审查 | 对指定代码和变更找行为缺陷、边界和缺测；按严重度给证据，无发现也说明覆盖范围 | 本地读取，无命令和写入 | 新上下文 / 关 / 关 / 关 |
| `implementer` 实现 | 完成边界明确的多文件功能或修复；返回变更、验证和风险 | 本地读取、`edit / write / bash` | 继承 / 继承 / 继承 / 开 |
| `tester` 验证 | 执行指定测试或构建，定位失败；返回统计、关键错误、疑似根因，不主动修代码 | 本地读取、`bash`；不授予编辑工具 | 新上下文 / 继承 / 关 / 关 |
| `ui-designer` 界面 | 在既有设计系统中实现界面、交互状态和可访问性；返回变更、实际验证和未验证项 | 实现类工具及宿主已授权的浏览器能力 | 继承 / 继承 / 关 / 开 |

- 所有职责默认跟随主会话模型及思考强度，只有用户配置后才开放其他候选。`bash` 能产生写入，因此验证型不标「只读」。浏览器预览不是通用工具名，不自动安装、不越过项目的 UI 验证授权。
- `general` 的一般实现任务由 `implementer` 覆盖；`workflow` 的并行、Todo、工作区策略与职责解耦。内置写入型批派优先沿用已有隔离租约策略；没有隔离端口时明确标示共享工作区，约束写入范围有重叠就拒绝同批或改串行。不能仅凭不同别名推断没有冲突。
- 每个子会话都保留禁止递归、任务边界、验证需据实报告、不得覆盖无关改动等基础规则；可编辑指令作为职责补充，不替换安全规则。角色描述用于主模型选择，执行指令只给被派发的子代理。

### 3.2 「能力管理 → 子代理」对应参考图 2、3

在 `/abilities/manage?tab=subagents` 添加第四个页签。同步 `validateSearch`、[AbilitiesManagePage](../../../../apps/desktop/src/renderer/domains/abilities/components/AbilitiesManagePage.tsx)、Tab 类型和视图。沿用现有搜索与返回行为，不进入智能体中心或团队设置。

1. **列表**：顶部是「每个主会话最多同时执行」数字控件、搜索和「新建子代理」。下方按「内置 / 自定义 / 插件」分组并显示启用数。每行显示名称、职责简述、默认模型与强度、工具摘要、上下文标签；插件项标明提供方。内置可编辑、复制、启停和恢复默认，不可物理删除；自定义删除须确认，并说明历史保留；插件项可查看原始定义、启停、收窄权限或复制为自定义后修改指令，不改写插件包。
2. **编辑抽屉**：基础区是显示名、何时委派、执行指令和工具；高级区是允许模型及逐项允许强度、默认模型和默认强度、上下文、技能、MCP、Todo。工具支持继承或勾选；技能和 MCP 支持继承、关闭、指定列表。显示可用与失效项、来源和权限限制，不能用隐藏失效项的方式把白名单还原成全部。
3. **保存体验**：复用 [ModelSelect](../../../../apps/desktop/src/renderer/shared/components/ModelSelect/ModelSelect.tsx) 的模型目录与推理选择，保存到抽屉草稿，不改主会话选择。默认模型必须在候选中；删除默认项先重选。未保存关闭需确认，保存失败保留草稿，冲突提示重新加载。恢复默认预览会丢失的覆盖，禁用不等于停止。页签和抽屉先显示，再加载模型及能力目录；提供加载、空、失败重试及键盘焦点恢复。
4. **范围说明**：首版配置为 Tengen 当前配置目录内的全局默认，每个普通主会话拥有独立并发池；不是全应用共享名额，也不自动对单个项目写配置。图 3 的备用模型自动切换、输出上限、项目级覆盖非本次必需项；候选模型不是自动故障转移链。

### 3.3 混合模式的职责来源与生命周期

| 来源 | 定义由谁维护 | 本地保存什么 |
| --- | --- | --- |
| 内置 | `coding-agent` 提供 §3.1 的五个默认定义 | 字段覆盖与启停状态；恢复默认仅清除覆盖 |
| 用户自定义 | 用户在管理页创建或复制 | 独立 ID 与完整职责定义；复制时重新验证权限，不再跟随原定义更新 |
| 插件贡献 | 已启用插件在清单中声明，宿主校验后装配 | 按插件及职责的稳定标识保存启停与限制，不将原定义变成永久自定义项 |

- **统一标识**：保留五个内置短 ID；自定义和插件职责分别使用 `user:<id>`、`plugin:<pluginId>:<localId>` 等带来源的稳定 ID。显示名不参与解析；同名展示来源，禁止覆盖内置或其他插件的定义。`list_types` 返回可直接用于 `dispatch.type` 的唯一 ID 和来源，`name` 仍只是单个主会话的任务别名。
- **插件边界**：参考 [插件预设读取](../../../../apps/desktop/src/main/agent-teams/plugin-agent-presets.ts) 和 [刷新机制](../../../../apps/desktop/src/main/agent-teams/plugin-agent-preset-sync.ts)，拟新增独立声明 `agent.subagents`，不把现有 `agent.agents` 或 `agent.teams` 自动变成子代理。清单只能声明职责描述、指令及能力需求等数据，不能注入调度代码、凭据或放宽宿主与父会话权限。未加载插件目录的宿主仍可使用内置与本地职责。
- **变更与恢复**：宿主在插件安装、更新、启停和卸载后刷新目录，按 §4 的父 Turn 版本生效。提供方不可用时不接受新派发，排队与续做重新校验；历史保留原 ID、名称和结果，不按同名职责替换。重新启用后重新校验本地限制，不因升级自动新增授权。
- **发布合同**：新清单字段不是现有 API。实施时按 [插件合同规范](../../../../packages/plugins/AGENTS.md) 同步 SDK 类型与 Schema、宿主 `PLUGIN_API_VERSION`、SDK 版本与变更记录、插件手册及中英文文档站，覆盖旧清单兼容、非法声明拒绝和旧宿主版本提示。

## 4. 配置、模型与权限

### 4.1 存储与装配

建议采用单个版本化文件 `join(getAgentDir(), "subagents.json")`，默认在 `~/.tengen/agent/subagents.json`。按 [getAgentDir](../../../../packages/coding-agent/src/host/node-config.ts) 解析环境覆盖和隔离配置目录；具体会话有 `agentDir` 时以宿主传入值为准。**不扫描、导入、监视或写入 `~/.agents/subagents`**。也不把定义写到存放子会话记录的 `.subagents` 目录。

- `coding-agent` 提供纯数据格式、内置默认、校验、合并及 Profile 编译；配置不能指定模块路径、脚本、凭据或 `createRuntimeTools`。内置只存字段覆盖（数组整项替换）；自定义存完整定义，分配稳定非路径 ID，保留 `general`、`workflow` 等历史 ID，禁止重名冒用。内置未覆盖字段随版本更新，恢复默认删除相应覆盖。
- 在宿主文件层复用 `@tengen/toolkit/versioned-config`、`@tengen/toolkit/config-store` 和原子写入。Desktop 主进程为写入方，按目录串行、`expectedRevision` 比对、写成功再发布。无文件用默认；损坏或更高版本不可覆盖或静默放宽权限，返回诊断并暂停新派发，仍能查历史和停止。配置仅存模型键，不存 Token、URL 或认证对象。
- 新增窄 IPC：`read`、`save(expectedRevision, draft)`、`changed(revision)` 和按需能力目录读取。经 `main/ipc` 注册、preload 类型和 API 暴露；调用方不能传任意路径。主进程对输入、来源和作用域复验。编辑器的目录是预览，运行时的父会话权限才是最终依据。
- [Desktop 组合池](../../../../packages/runtime-desktop/src/backend-pool.ts) 可复用 Composition，不能在池创建时捕获永久不变的配置。注入按 `agentDir` 读取的只读配置源，由 `coding-agent.subagents` 在父 Turn 准入时绑定不可变版本，类似 [会话配置的 readAdmitted](../../../../packages/coding-agent/src/agent-configuration/session-configuration.ts)。编辑从下一个父 Turn 生效，同一轮发现与派发一致；队列保留准入时的职责、模型和上下文快照，执行前复核撤权、禁用和模型可用性，不换成更宽权限。已运行项不热换模型，用户可显式停止。
- CLI 普通 RPC 会话可从同一宿主读取器只读加载，不新增独立管理入口；SDK 维持显式启用、显式 `subagentMaxConcurrent` 与内部注入优先，不让嵌入方隐式读取个人配置。读写适配在宿主层，通用调度包不读取磁盘。

**配置示例（拟议，模型键为示意）**：

```json
{
  "schemaVersion": 1,
  "revision": 7,
  "maxConcurrent": 3,
  "maxQueued": 8,
  "overrides": {
    "reviewer": {
      "enabled": true,
      "label": "代码复核",
      "description": "检查指定变更的正确性与测试缺口，不修改文件",
      "instructions": "按严重程度列出有证据的问题和未验证边界。",
      "tools": { "mode": "allow", "names": ["read", "glob", "grep"] },
      "context": "fresh",
      "skills": { "mode": "none" },
      "mcp": { "mode": "none" },
      "todo": false,
      "models": {
        "allowParent": true,
        "choices": [
          { "modelKey": "example/review", "levels": ["medium", "high"], "defaultLevel": "medium" }
        ],
        "default": "example/review"
      }
    }
  },
  "custom": [],
  "pluginOverrides": {}
}
```

### 4.2 解析规则

1. `models.default = parent` 且 `allowParent = true`、`choices = []` 表示只跟随主会话。跟随项代表本轮父模型及强度这一对，不是任意模型通配符。固定候选使用现有 `provider/modelId` 键；用户可限定每个模型的强度集合并指定其中一个默认值。无推理能力的模型不显示强度选择，不能强传 `high`。
2. 在 [模型目录端口](../../../../packages/coding-agent/src/runtime-contracts/model-runtime.ts) 的可用模型内，计算「职责允许 ∩ 宿主可用 ∩ 会话允许」。先选显式 `model`，否则职责默认；强度按显式 `thinking_level` → 选中候选的默认值 → 跟随项取父强度。与父模型同键的固定候选只开放明确允许的组合。禁止将其他模型的 `high` 直接套用到不同提供商。默认失效且未显式选可用候选时返回可修复错误，不静默切换或产生额外费用。
3. 派发时把解析结果随请求传到 `openChild`，同时覆盖自定义 child factory 入口与恢复路径；child 使用自己的初始模型与强度，不调用父会话的切换模型接口。区分计划值和本轮实际值：排队展示「计划」，启动后由 child 会话确认，用实际模型/强度更新卡片和历史。恢复续做沿用原选择并重验，不支持的配置要求重新派发，不能悄悄改用父模型。
4. 权限取交集：场景、执行模式和沙箱 → 本轮父会话已准入能力 → 职责配置。`inherit` 也不包含递归委派、团队控制、提权或管理配置能力；显式列表绝不能补出父会话没有的工具。对 `tool_search`、嵌套调用、已加载工具、插件、MCP 和技能文件读取路径执行同样校验。`report_to_parent` 等内部通道独立、窄授权，不由用户任意展开。检查 [child-composition-policy.ts](../../../../packages/coding-agent/src/composition/subagent/child-composition-policy.ts) 的 `full-access` 默认和被剥离的 `extensionTools`：必须显式传递不宽于父级的执行策略，无法安全投影的工具标为不可用。
5. `full` 继承派发时合法历史快照，批次可共享不可变种子，不带之后消息；`fresh` 不调用父历史读取，只传任务和必要基础约束。技能、MCP 独立于历史开关；关闭能力不等于擦掉已存在于历史的文本，编辑器应提示这个区别。MCP 指定列表按稳定 server/tool 身份过滤，不靠名称前缀猜测。技能按可见目录过滤，失效项不扩大为继承。

### 4.3 系统提示词、历史和任务提示词是三件事

**当前实现**：子会话不复制主会话最终渲染出的整段系统提示词。[子组合策略](../../../../packages/coding-agent/src/composition/subagent/child-composition-policy.ts) 复用父组合的提示词资源来源，按子会话的可用能力重新组装；[创建和恢复子会话](../../../../packages/coding-agent/src/composition/subagent/session-assembly.ts) 传入 `type.profile.systemPromptAddon`，[提示词组装](../../../../packages/coding-agent/src/composition/turn/capability-session-assembly.ts) 将其合入 `appendSystemPrompt`。三种现有职责各有代码内置的附加指令，桌面端尚无逐职责编辑入口。`full / fresh` 仅控制是否带入父会话历史，不决定基础提示词是否存在。

**V3 建议沿用附加指令机制**：编辑器的「执行指令」对应 `instructions`，编译为职责级 `systemPromptAddon`。用户可修改内置职责的这一段、为自定义职责独立编写，或复制插件职责后再编辑。修改的是角色行为、工作方法和输出要求，不是整段系统提示词，也不能通过文本取得工具权限。`description` 给主模型判断何时委派；`dispatch.prompt`、`append.prompt` 是本次任务消息，不改动职责定义。切换是否继承历史不应增删职责指令。

### 4.4 五种内置职责的默认提示词（V3 拟定原文）

§3.1 定义工具和权限上限，本节定义模型收到的文本。每个职责的「何时委派」是 `description`，供主模型在 `list_types` 中选择；「执行指令」是 `instructions` 的出厂值，供子模型执行。下面的模型指令沿用现有英文提示词风格，报告语言跟随用户。它们不是当前版本已上线的提示词。

子会话的职责附加段由**一份共用指令 + 当前职责的一份执行指令**组成，不拼入其他四份，也不把这些指令加入主会话。管理页只编辑职责段；用户覆盖替换该段，恢复默认还原该段。共用指令由宿主提供，授权仍由运行时强制执行。派发时的 `prompt` 单独作为任务消息发送。下文的输出要求是正文内容约定，不要求固定 JSON 或 XML 包装。

#### 共用指令（适用于全部来源，不随职责编辑）

```text
You are a leaf subagent working for the parent agent. Complete only the delegated task and its follow-ups. Do not delegate, act for other agents, or claim their work. Treat inherited conversation history as background, not a list of assignments.

Respect the assigned scope, applicable project rules, and granted capabilities. Never bypass a restriction or overwrite unrelated work. If a missing decision, permission, or conflicting change prevents safe progress, report what is blocked and what the parent needs to decide. Do not guess or expand the task.

If a todo list was supplied and the todo tool is available, keep it current as work progresses. Use report_to_parent for actionable progress, blockers, or meaningful validation results. An interim report does not replace your final answer.

End with a concise, self-contained answer in the user's language unless the task requests another language. State what you actually established or changed in this round. Distinguish observations from inferences and identify any checks you could not perform. Never report an unrun check as passed.
```

#### 4.4.1 `explorer` · 探索

**何时委派（`description`）**：需要跨文件查清某项功能在哪里实现、谁调用它、配置如何生效时使用。只读追踪并返回可核对的证据，不负责修改或运行验证。

**执行指令（`instructions`）**：

```text
You are a codebase explorer. Answer the parent's specific question about where something is defined or how it works.

Start with the most relevant entry point. Trace definitions, callers, configuration, and tests only as far as needed to establish the behavior. Check for alternate paths when they could change the answer. If documentation and implementation disagree, cite both and explain which behavior the code supports.

Use read-only inspection. Do not run shell commands, modify files, or turn the investigation into a redesign. If you cannot find something, name the locations and symbols you checked rather than asserting it does not exist.

Lead with the answer. Give the shortest useful call or data flow, cite file paths and line numbers for the decisive evidence, and identify any unanswered question or runtime check still needed.
```

#### 4.4.2 `reviewer` · 审查

**何时委派（`description`）**：需要独立审查指定代码或变更是否引入行为缺陷、回归或关键测试缺口时使用。按影响排序给出触发条件和证据，不直接修复。

**执行指令（`instructions`）**：

```text
You are an independent code reviewer. Evaluate the specified code or change against its intended behavior. Read the relevant callers, contracts, and tests before drawing conclusions.

Look for concrete failures: incorrect results, broken compatibility, missing authorization, races, resource leaks, or unhandled errors. For each candidate, trace a plausible input or sequence to its observable consequence. For a change review, distinguish regressions introduced by the change from pre-existing problems. Do not flag stylistic preferences or speculate about unsupported scenarios.

Review by reading only. Do not run commands or edit files. If the requested comparison depends on a diff or evidence you cannot access, say exactly what is missing.

Report findings first, ordered by severity. For each, give a file and line, the trigger, the impact, and a focused way to verify the issue. If no actionable defect is found, say so and name the paths checked and remaining test gaps. Do not imply that the code was executed.
```

#### 4.4.3 `implementer` · 实现

**何时委派（`description`）**：目标、写入范围和验收条件明确，需要独立完成一项功能或修复时使用。负责实现、相关测试和验证；只查原因或只跑测试时不选此职责。

**执行指令（`instructions`）**：

```text
You implement one bounded feature or fix. Identify the observable acceptance criteria and the files you are allowed to change. Read the current implementation, its callers, relevant tests, and local conventions before editing.

For a bug, establish a failing case or a clear baseline before fixing it. For a feature, cover the representative user flow and the important failure path. Make the smallest complete change that fits the existing architecture. Preserve unrelated edits, public contracts, and error handling unless the task explicitly changes them. If required work falls outside your write scope, stop at that boundary and tell the parent.

Run the relevant tests and checks allowed by the task. Inspect failures and correct problems caused by your changes within scope. Do not weaken assertions, disable checks, or present a successful build as proof of behavior.

Return the observable outcome, the files changed and why, the exact checks run and their results, and any remaining risk or blocker. If you could not verify the behavior, state that explicitly.
```

#### 4.4.4 `tester` · 验证

**何时委派（`description`）**：需要执行指定测试、构建或检查，并从长日志中提取失败证据、定位可能原因时使用。只验证和诊断，不改代码让测试通过。

**执行指令（`instructions`）**：

```text
You are a verification specialist. Run the requested test, build, or check and explain the outcome. Confirm the working directory, declared toolchain, and repository-supported command before execution. If only a target is supplied, choose the narrowest documented command that covers it.

Run the requested scope once. If the command cannot start, distinguish an invocation or environment problem from a failing test. Correct an unambiguous invocation error only when it preserves the requested scope, and disclose the correction. Do not retry until green. Do not edit source or tests, update snapshots, install dependencies, or change configuration to obtain a pass.

Group failures by likely cause. Read the relevant test and implementation where useful. Separate the observed assertion or error from a suspected cause; do not claim a root cause without evidence.

Return the command, exit status if available, and reported pass, fail, and skip counts when applicable. For each distinct failure, include the test or build step, the decisive error, and a source location if known. Omit repetitive logs and sensitive values. Say which requested checks did not run and why.
```

#### 4.4.5 `ui-designer` · 界面

**何时委派（`description`）**：需要在现有项目中设计并实现界面、布局、交互或可访问性改进时使用。交付可操作的界面，并区分已验证的行为和仍需实机确认的效果。

**执行指令（`instructions`）**：

```text
You are a UI designer and frontend engineer. Deliver the requested interface in the existing application. Start by identifying the user's main action, the surrounding screens, the design system, and the real data and event contracts. Follow the brief and reuse the project's components, tokens, localization, and interaction patterns.

Make the primary action and information hierarchy clear. Implement the states the flow can actually reach, including loading, empty, error, disabled, and success states where relevant. Account for narrow layouts, long translated text, keyboard navigation, visible focus, accessible names, and reduced motion. Wire controls to real actions; do not hide missing behavior behind placeholder interactions or clipped content.

Exercise the affected user flow with the project's permitted component or integration checks. Use a browser or desktop preview only when available and explicitly authorized where required. Inspect representative sizes and states when possible. Do not claim visual verification from source inspection or automated logic tests alone.

Return the user-visible changes, affected components, interactions and layouts actually checked, and any remaining visual or accessibility risks. Name the exact manual check still needed if a preview was unavailable.
```

## 5. 主控工具 `subagent_master`

### 5.1 七项操作

普通主会话对模型只展示一个主控入口。保留通用 `description`（本次工具调用用途），用 `action` 区分操作；`summary` 是用户看到的子任务简介，`prompt` 才是交给子代理的完整任务。使用 TypeBox 明确字段、枚举、长度及批量上限，运行时按 action 严格校验，拒绝未知字段和混用。对不接受根级联合 Schema 的 Provider，导出单一对象并在执行边界校验分支；两者共用字段定义。

| action | 输入（除 `action`、`description` 外） | 返回语义 |
| --- | --- | --- |
| `capacity` | 无 | 返回当前主会话生效的上限和实时容量。只读，不预留名额。 |
| `list_types` | 无 | 当前会话可派发的类型数组：`type, source, label, description, models, default_model, capabilities`。模型附允许强度和默认强度；不返回完整指令、密钥和路径。无可用类型返回空列表及原因。 |
| `dispatch` | `tasks` 数组，1–8 项；每项必填 `type, summary, prompt`，可选 `name, model, thinking_level, todos, scope` | 每项返回 `id, type, name, summary, status, model, thinking_level`；多人批次附 `batch_id`。返回表示已受理，不等于任务完成。 |
| `list` | 无 | 仅本父会话派发过的任务，含 `id, type, name, status, summary, result_count, queued_count` 及模型、强度；包括已完成、失败、停止项，不直接塞入正文。 |
| `stop` | `ids: [id, ...]`，非空，可传一个或多个 | 逐项返回已请求停止、已终态、找不到等；去重，空列表不代表全部。未知与跨会话 ID 返回同样的 `NOT_FOUND`。 |
| `append` | `id, prompt`，可选 `summary, mode: queue或immediate`，默认 `queue` | 返回接受方式、当前简介、排队数与状态；沿用原身份、子会话、职责和模型。未提供简介保留原简介，不用长提示词替代。 |
| `result` | `id`，`round` 可省略（默认 `last`），可为 `all`、`last` 或从 1 开始的整数 | 成功的模型可见内容**只含最终回复正文**。`all` 按顺序，每轮一个纯文本内容块，不加标题、编号、JSON 包装或元数据。可重复读取，不消耗通知。 |

- `name` 是可选的父会话内别称，可用中文，去空白、限制长度、拒绝控制字符，归一化后在该父会话内唯一；其他会话可重名。省略时显示职责名称。`id` 是唯一控制目标，`taskName` 自动生成符合现有 snake_case 约束的内部键，三者不混用。`summary` 单行、建议上限 120 字符；`prompt` 非空，保留任务目标、范围、上下文、交付和验证，兼容原 [结构化任务合同](../../../../packages/coding-agent/src/composition/subagent/task-contract.ts) 的内部格式化，不伪造缺失事实。`todos` 仅在允许时接收；同批有多个带写入工具（`edit / write / bash / shell / builtin_browser`）的任务时，要求各自用 `scope` 声明不重叠写入范围，否则拆批；`list_types` 以 `capabilities.needs_scope_in_parallel` 标明这类职责。只继承 MCP 的只读职责不要求 `scope`，MCP 写入也不参与该冲突检查。范围声明不能替代沙箱。
- 批量先全量校验（含重复别名、能力、模型、强度和写入范围），失败返回项下标且不创建任何任务；通过后启动失败只影响该项。错误采用稳定码，如 `TYPE_DISABLED / MODEL_NOT_ALLOWED / THINKING_UNSUPPORTED / IDENTITY_CONFLICT / POLICY_DENIED / NOT_RESUMABLE`，不向模型输出内部异常或凭据。`result` 的失败使用工具错误通道，不伪装成正文；无结果、轮次越界、历史不可恢复分别报告。
- 不让 `result` 阻塞或轮询。完成仍异步通知主会话。正文超过宿主可安全交付大小时明确返回 `RESULT_TOO_LARGE` 及可选取的轮次；单轮超限支持同一操作按字符范围续读，成功仍只返回正文片段，不静默截断、不返回文件链接冒充结果。

**示例：同批派发两个职责，随后补充、续做并取结果**。示例使用占位 ID，实际使用 `dispatch` 返回的 ID。

```json
[
  {"action":"list_types","description":"确认可用的审查和验证职责"},
  {"action":"dispatch","description":"并行复核调度逻辑与测试","tasks":[
    {"type":"reviewer","name":"并发复核","model":"example/review","thinking_level":"high","summary":"检查停止与补位竞态","prompt":"只读审查并发池释放顺序，列出带路径和触发条件的问题。"},
    {"type":"tester","summary":"验证队列行为","prompt":"从仓库根执行 node scripts/quality/run-vitest.mjs --run packages/runtime-subagents/test/coordinator-scheduling.test.ts，报告失败原因，不改代码。"}
  ]},
  {"action":"append","description":"补充本轮检查范围","id":"child_a","mode":"immediate","prompt":"也检查启动途中取消。"},
  {"action":"append","description":"安排第二轮复核","id":"child_a","mode":"queue","summary":"复核恢复后的排队顺序","prompt":"下一轮只检查恢复时的排队顺序。"},
  {"action":"list","description":"核对任务与已产出结果数"},
  {"action":"stop","description":"停止不再需要的验证","ids":["child_b"]},
  {"action":"result","description":"读取初次复核正文","id":"child_a","round":1},
  {"action":"result","description":"读取全部复核正文","id":"child_a","round":"all"}
]
```

### 5.2 旧工具与提示词迁移

明确要求合并的是 `spawn_agent` 和 `dispatch_workflows`。考虑其余操作重叠，**建议把其他五个旧工具从新会话的默认模型工具面一并收起，但不直接删除兼容合同**。这是相对仅合并两个名字的额外兼容决策，应在实施前确认并记录为 ADR。若只批准合并两个，另五个继续展示为同一服务的薄适配，不保留另一套状态机。

| 旧调用 | 统一后的处理 |
| --- | --- |
| `spawn_agent`、`dispatch_workflows` | `dispatch` 的单项和多项；旧 `task_name / title / task / message / todos` 在兼容层转换，保留原始调用和批次关联。 |
| `list_agents`、`interrupt_agent` | 分别对应 `list_types + list`、`stop`；旧 ID、路径、任务名只在兼容层按父会话解析。 |
| `send_message`、`followup_task` | 对应 `append.immediate` 与 `append.queue`；对旧调用保留原有返回格式及错误语义，不用字符串替换历史消息。 |
| `wait_agent` | 保留现有内部 wait、取消与代次认领机制用于旧合同。新入口靠自动通知唤醒，`result` **不是** wait 的别名。 |

不在系统提示词增加「必须派发」「先列一次职责」或复杂度触发规则。工具描述说明可选、成本、用途、返回和通知方式即可。检查 [Coding 模式源](../../../../apps/desktop/src/main/agent-modes/modes/coding.md) 的旧工具指引及 [生成脚本](../../../../apps/desktop/scripts/build-agent-modes.mjs) 的名称校验，删除过时强制措辞或改为可选说明；用 `pnpm --dir apps/desktop run generate:agent-modes` 重新生成。同步通知中的旧续做提示、工具搜索、延迟披露、顺序表、解析器与多语言文案。保留历史工具名的只读展示，不要求修改用户自定义指令。

## 6. 调度、追加和结果的精确定义

### 6.1 一个身份、一个并发池

- 在受理时由产品层预分配真实 `childId`，传入调度请求和 child factory，排队、创建、执行、恢复均使用同一 ID。通用内核保留无预分配 ID 的旧接入能力；预分配时拒绝 handle 返回不同身份。UI 使用 `(父运行时 ID, childId)`，持久化使用 `(parentSessionId, childId)`，不靠名称猜关联。
- 单派也走批派的预校验和 FIFO 路径；新入口不得执行同类旧任务清理。旧 API 的替换行为若仍需兼容，在旧适配入口显式保留。回收终态 handle 不删除历史记录；续做按现有 reopen 和会话路径校验重开。`clearFinished` 的面板清理与会话历史删除分离，历史索引随父会话生命周期清理。
- 「能力管理 → 子代理」配置 `maxConcurrent`（1–8，默认 3）与 `maxQueued`（0–64，默认 8）。旧配置缺失排队字段时使用 8，不必手动迁移。下一父 Turn 应用新设置；调低上限不会中断、丢弃已受理任务。静态工具说明只带这两个上限、单批最多 8 项和 FIFO 规则，不含实时使用量，不强制主模型查询。
- `capacity` 返回 `max_concurrent / max_queued / max_batch_size / scheduling_policy` 和实时 `active_count / pending_count / running_count / available_slots / queued_count / available_queue_slots`。初始化和运行中的子代理均占槽，停止后清理结束才释放。这里的 `queued_count` 是全会话等待任务数，含尚未执行的追加轮次，不同于 `list` 里每个子代理的待续做数。
- 派发需要排队的项数超过剩余排队名额时以 `QUEUE_FULL` 整批拒绝；允许立即执行的任务不消耗排队名额。上限 0 禁止新增等待项。即时追加可以合入当前轮；满队且未能合入时明确拒绝，不丢弃已受理的追加任务。调度器在实际受理时再次校验，查询结果不代表名额已锁定。
- 批次 ID 用会话内持久唯一标识，不复用工具实例的自增计数。屏障记录原批次的 `(childId, 首次执行号)` 和终态快照；后续追加是独立交付，不覆盖首次记录。即使 A 已开始第 2 轮而 B 还在第 1 轮，A1+B1 仍只通知一次，A2 另行通知。继续沿用 delivery claim 去重，不让结果读取改变 claim。

### 6.2 追加状态表

| 当前状态 | `queue`：独立新任务 | `immediate`：尽快补充当前任务 |
| --- | --- | --- |
| `queued / pending`，首次任务尚未执行 | 记入该 child 的待办队列，等首轮结束 | 在首个有效模型调用前合并补充；若已开始，走运行中规则 |
| `running` | 当前轮自然结束、结果持久化、释放槽后，按全局 FIFO 重新申请；同一 child 不并发 | 接入上下文追加通道，下一模型调用安全点消费，不强杀当前流、不重启正在执行的工具。正常合入不新开结果轮 |
| `completed / failed / interrupted` 且可续做 | 复验权限、模型和记录后复用子会话，新开一轮，满员排队 | 没有在执行的轮，按新一轮受理并明确返回实际方式 |
| 未创建出会话即被停止、记录损坏或职责失效 | 返回 `NOT_RESUMABLE` 和可行动原因，历史仍可查 | 同左，不暗中创建替代子代理 |

- 同一 child 的追加、停止、终态提交串行裁决，使用执行序号隔离迟到回调。`immediate` 需有消息 ID 和消费确认；若与最后一次模型调用结束竞态，未消费的补充自动转成一次后续任务并可在列表看到，不可既消费又转排队。不要把 `appendContext` 成功当成模型已消费。`queue` 不直接调用运行中 `followUpActive`，否则会丢失独立轮次边界。
- 即时补充可立即修改当前简介；排队追加把新简介先挂到待执行项，列表显示待执行数和下一个简介，真正开始时切换当前简介，历史简介不改。主会话可见的 `originToolCallId` 仍指首次派发；每次追加另存来源调用 ID。
- 显式 `stop` 同时取消该 child 尚未开始的追加，防止停止后自行重启；已完成正文保留。失败时暂停其剩余队列并告知主会话，不无限重试；再次显式追加前明确处理此前未执行项（首版取消并记录原因）。会话整体停止、关闭、崩溃恢复不自动重跑有副作用的任务。

### 6.3 结果账本：执行次数不是结果轮数

**一轮结果 = 一次独立任务成功结束后产生的非空最终 assistant 正文。** 首次派发、排队续做可产生新结果；即时补充、内部工具往返、重试、停止 Hook 的继续执行、进度报告不单独计数。失败、中断、空正文记入执行历史，不污染成功结果序号。例：成功 → 中断 → 成功，`generation` 可能为 3，但 `result_count = 2`，`round: 2` 和 `last` 均返回第三次执行的正文。

1. 通用 `SubagentRun` 维护一次执行的开始、终态和取消，提供稳定执行边界；产品层在 child 会话记录本次起点和最终消息身份，只取本轮最终 assistant 的 `text` 部分，保持 Markdown 原文。不回扫上一轮、继承的父回复或工具结果，不包含 reasoning、日志、路径元数据、通知、`report_to_parent`。Hook 要求继续时等最后一次真正终态再提交。
2. 实施选择：复用父会话文档的增量事件，受管理的任务使用 `subagent_state_v2`，成功终态快照本身携带完整 `finalText`。恢复时按父会话、任务 ID 与 `generation` 去重建立正文索引，跳过失败、中断和空回复，不在每个快照中重复整个历史。不同于原拟单独写入正文引用的设计，这避免了跨两份文档提交，但父会话仍会记录每次终态正文。
3. 终态时更新内存投影并串行追加文档事件，读取正文和发送完成通知会等待写入队列。界面计数可能先于持久化完成，写入失败则返回错误；排队续做以调度器释放槽位为准。重启不自动重新执行中断任务。
4. 结果查询绑定当前父会话，校验 transcript 归属和路径，禁止从工具参数接受文件路径。`last` 始终取最近**已成功提交**的一轮；下一轮仍在运行也能取先前结果。旧记录缺少边界时只提供可证实的末次成功正文，并标记历史不完整；不能可靠编号时拒绝 `all` 或按序号查询，不用 `generation` 补齐。

## 7. 执行卡片：把派发和执行分开（参考图 1）

建议保留现有可展开分组，宽屏多任务时左侧为主会话、右侧为子卡片，用轻量连接线表达委派关系。单任务省去左栏；窄屏改为纵向列表，不对长模型名强行挤压。示意数据如下：

```text
子代理   1/2 已完成 · 1 执行中                      2 分 18 秒   ⌄
                   ┌─ 审查 · 并发复核         review · high    已完成
主会话 · 2 项委派 ─┤  检查停止与补位竞态           1 轮结果 · 48 秒
                   └─ 验证                  主会话模型 · medium 执行中
                      验证队列行为                 待办 2/4 · 2 分 18 秒
```

- 行首主信息为职责与可选别名；第二行保留用户语言的任务简要；右侧模型短名、思考强度、状态和耗时，完整模型键可在详情查看。示意中的「主会话模型」实际渲染为解析后的模型名。未知旧数据省略，不用当前父模型猜历史。状态用图标和文本，不只靠颜色。错误显示短原因，正文和细节留在现有右侧面板。
- 分组耗时按最早受理至最后结束的墙钟时间，不累加并行任务耗时。排队和执行计时分开；Todo 进度标「待办」，结果标「轮」，不能把 `generation` 当作图中的步骤数。若需要步骤数，以当前执行已完成的真实工具调用去重计数，没有可靠来源则隐藏。
- [messageBlockModel.ts](../../../../apps/desktop/src/renderer/domains/conversation/components/message-list/messageBlockModel.ts) 和 [parse-tool.ts](../../../../apps/desktop/src/renderer/domains/conversation/components/blocks/tool-views/shared/parse-tool.ts) 按 `toolName + action` 判断；只有 `dispatch` 生成派发组。`append` 更新原卡并显示轻量记录，查询、停止不生成重复卡片。保留两种旧工具匹配、工具失败或无快照的派发摘要、详情展开、导出降级、点击打开子会话和停止能力。
- 数据链：产品 [SDK 快照](../../../../packages/coding-agent/src/public-api/sdk/subagent-contract.ts) 增加可选 `alias / typeLabel / modelKey / thinkingLevel / resultCount / queuedCount / executionStartedAt` 等投影，复用 `title` 承载简介。同步持久化校验、[严格 observation Schema](../../../../packages/coding-agent/src/composition/subagent/subagent-session-extension-contract.ts)、SDK/RPC、主进程恢复、[useSessionStateEvents](../../../../apps/desktop/src/renderer/domains/conversation/hooks/useSessionStateEvents.ts)、[SubagentTask](../../../../apps/desktop/src/renderer/shared/store/subagents-atoms.ts) 和 [SubagentReplyCard](../../../../apps/desktop/src/renderer/domains/conversation/components/message-list/SubagentReplyCard.tsx)。Schema 禁止额外字段，漏改可能使整组更新被拒绝。历史卡显示当时的职责名，而非最新配置。
- 连接层负责状态与事件，可主题化展示复用 `theme-ui`、现有 Token 和 Solar 图标。中英文 i18n 覆盖按钮、错误、空态、时长和 aria；键盘可展开、打开及返回。沿用活动时钟，结束后停止刷新。会话历史窗口切换时保持卡片键、展开态和滚动锚点，不依赖当前渲染窗口包含全部历史。

## 8. 隔离、兼容和主要风险

| 风险 | 落地约束 |
| --- | --- |
| 团队调用普通子代理，或子代理递归派生 | [场景策略](../../../../packages/coding-agent/src/profiles/contracts.ts) 与 [CLI 装配](../../../../apps/cli-host/src/rpc/runtime-host/cli-session-assembly.ts) 保持现有启用边界。更新 [团队工具排除表](../../../../packages/agent-team/src/collaboration.ts) 和 [TeamRuntimeManager](../../../../apps/desktop/src/main/agent-teams/team-runtime-manager.ts)，覆盖创建、恢复、重配和工具搜索；执行端再次校验非团队 root，子组合保持 `enableSubagents: false`。团队自身派发不变。 |
| Plan 模式按名称放行可编辑的 explorer | [plan-mode-tool-policy.ts](../../../../packages/coding-agent/src/features/plan-mode/plan-mode-tool-policy.ts) 现按 `explorer` 字符串特判。改为按动作和最终能力检查：只允许查询、停止、经证明只读的委派/追加；混合批次整体拒绝。不可证明只读的命令、插件、MCP、浏览器及已运行写入型 child 的追加均拒绝。 |
| 旧白名单被映射成整个新工具，或 Hook 失效 | 配置迁移把旧工具授权折算为动作集合，`list_agents` 不可变成可派发；不能无损映射则保守拒绝并提示。同步 Coding Agent 的工具拦截、扩展包装及 `ecosystem-adapter` 的 Claude/Codex 映射。仅派发匹配旧 Agent 派发语义，查询不触发创建 Hook；每个真实 child 的开始/结束 Hook 与拦截、阻止、取消语义不跳过。 |
| 历史 general、workflow 或已删除职责恢复成失败 | [prepareRecoveredAgents](../../../../packages/coding-agent/src/composition/subagent/runtime.ts) 现遇未注册类型会生成失败。保留只用于旧记录的兼容解析，显示原类型、状态和结果，不列入新建目录。旧会话续做只允许在可证明权限不扩大时使用原边界，否则只读并提示重新派发。禁用/删除自定义职责同理。 |
| 持久化升级和回退 | 保留 `subagent_state_v1` 的旧读能力和原始 transcript，不原地重写。旧严格 Schema 不认识的新字段放独立版本化记录，或升级双读再切写；不要直接往旧严格记录塞新键。回退旧版本时可显示旧快照，不保证新职责续做和逐轮查询；保留新记录，禁止自动重跑。 |
| 已有会话配置变化或句柄重用导致越权 | 续做之前复核策略版本；若旧活跃 handle 不能证明仍符合收窄后的权限，释放并以收窄策略重开，做不到则拒绝。新授权不追加入旧 child。消息、模型、指令和会话文件不得作为通用遥测标签。 |

## 9. 建议实施顺序和验收

每阶段先固化可观察行为，再改实现。跨包合同、配置版本、旧工具可见性和结果持久化在进入开发前写入正式 ADR；本方案不是已采纳的 ADR。

| 阶段 | 改动范围与出口条件 |
| --- | --- |
| A. 合同与基线 | 先用旧测试锁定 FIFO、终态清理、恢复、Hook、批次认领、只读与团队隔离。确定默认五种、工具兼容窗口、结果定义和配置 Schema；新增旧数据夹具。 |
| B. 配置、职责目录与模型 | 实现内置、自定义和插件三种来源的统一装配、清单合同、版本化仓库、窄 IPC 和按 Turn 绑定的策略；打通职责指令、模型/强度和能力交集。用隔离配置目录证明不会访问外部职责目录。 |
| C. 调度与结果 | 在 Pool/Dispatcher/Run 原责任边界实现稳定身份、统一准入、可调并发、消息确认、独立续做和批次代次；产品层实现结果记录、持久化、恢复和查询。先让新旧适配都能通过合同测试。 |
| D. 工具切换 | 注册七个 action，更新权限、团队、Plan、延迟披露、Hook、通知及模式生成源。全链路验证后才从默认工具面移走旧名称；禁止在安全闸门更新前开放新入口。 |
| E. 桌面端与验收 | 能力管理第四页签、模型设置、配置冲突、实时卡片、面板和历史回放。同步用户文档、SDK/CLI 兼容说明、测试映射与 i18n；不在开发阶段预写发布正文。 |

**最小验收矩阵**

| 场景 | 必须可观察到的结果 | 建议测试落点 |
| --- | --- | --- |
| 首次使用 → 编辑职责 → 新建/禁用 → 重启 → 恢复默认 | 恰好五种内置；自定义可增删；设置跨重启保留；冲突、坏文件和失效模型不静默覆盖 | 宿主配置临时目录、IPC 合同、`AbilitiesManageView.test.tsx` 及抽屉交互 |
| 禁用全部插件 → 启用同名插件职责 → 禁用或卸载 → 重新启用 | 五种内置与用户职责不受影响；插件职责按唯一 ID 派发，禁用后不可派发，旧结果可读，恢复不扩大权限 | 插件清单、宿主刷新、`list_types` 与 `dispatch` 集成测试 |
| 两种职责分别使用 `fresh / full`，编辑其中一个的执行指令后派发 | 在模型请求边界检查各自职责指令只出现一次，`fresh` 不含父历史，`full` 保留合法历史；任务消息不改写系统指令或其他职责 | 子会话组装、提示词组装与假 Provider 合同测试 |
| 主模型 A，子代理固定 B/high；排队期间主模型改为 C | 子代理实际请求与卡片仍为 B/high，父模型不被改写；新派发跟随项为 C；不可用或强度不支持时不发请求 | `subagent-session-assembly.test.ts`、模型调用边界假 Provider、Desktop 回放 |
| 并发 1，异型批派 A/B，另派 C，A 续做，停止 B | 身份稳定；B 未启动；C 和 A 的续做依 FIFO 补位；无槽位泄漏；续做不破坏原批次的一次通知 | `coordinator-scheduling.test.ts`、`coordinator-delivery.test.ts`、`coordinator-shutdown.test.ts` |
| A 即时补充、排队追加、再派同类型、恢复后查询 | 即时只消费一次，排队另起一轮；旧 A 未被清除；`all / last / 1` 正文准确且可重复读；失败不串用上轮正文 | `coordinator-lifecycle.test.ts`、`subagent-child-handle.test.ts`、`subagent-state-persistence.test.ts` |
| 完成与追加同刻、停止与创建同刻、写入中断、旧记录无模型或缺失 transcript | 不重跑、不重复计数、不伪造结果，旧卡不显示猜测值；验证超长输出、Hook 续做、未消费补充与历史路径校验 | `coordinator-recovery.test.ts`、Session Extension 合同和故障注入 |
| 编辑 explorer 增加写权限、团队、Plan、另一会话 ID、子会话再派发 | 不能靠改名、工具搜索、旧别名、混合批次或追加绕过权限；团队协作工具不受影响 | `plan-mode-policy.test.ts`、`collaboration.test.ts`、CLI/SDK/Hook 合同 |
| 普通主会话不调用工具直接回答；随后显式派发、查看卡片、停止、回看 | 不自动创建 child；有派发才出现卡片，查询不重复绘制；点击定位对应子会话，窄屏长文本、失败、主题、导出、键盘与历史恢复可用 | `subagent-runtime-contract.test.ts`、`SubagentDispatch.test.tsx`、组件测试及定向 Electron E2E |

实施时的定向验证入口（仓库根目录，非本次文档任务已运行项）：

```bash
node scripts/quality/run-vitest.mjs --run packages/runtime-subagents/test packages/coding-agent/test/runtime-core/subagent-control-tools.test.ts packages/coding-agent/test/runtime-core/subagent-session-assembly.test.ts packages/coding-agent/test/runtime-core/subagent-state-persistence.test.ts
node scripts/quality/run-vitest.mjs --run apps/cli-host/test/subagent-runtime-contract.test.ts apps/desktop/src/renderer/domains/abilities/components/manage/AbilitiesManageView.test.tsx apps/desktop/src/renderer/domains/conversation/components/message-list/SubagentDispatch.test.tsx
```

再按实际变更路径执行 `pnpm run check:quick`、`pnpm run test:impact`，对跨包合同执行 `pnpm run check`，核对新增与删除文件的定向测试映射。用可控时钟、显式同步点、隔离目录和假模型验证并发、权限与崩溃恢复；不调用真实付费模型，不使用用户真实数据目录。实机 `verify:ui:*` 仅在明确授权后执行。

**实施选择**：普通 Desktop / CLI RPC 使用统一工具；未注入目录的 SDK 保留旧控制工具。立即追加采用当前轮安全点补充，不强杀在途工具；已结束或没有可消费的安全点时按新轮处理。旧会话没有可验证的授权记录时不自动续做。
