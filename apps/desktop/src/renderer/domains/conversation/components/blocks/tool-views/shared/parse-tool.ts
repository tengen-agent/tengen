import { CODEMODE_TOOL } from "@shared/conversation/codemode-details";
import { toCodemodeRun } from "@shared/conversation/codemode-runs";
import { i18n } from "@shared/i18n";
import { languageAtom, pluginAgentToolLabelsAtom, pluginI18nByIdAtom, type ToolCallBlock } from "@shared/store/atoms";
import { isSshProjectUri } from "@tengen/ssh-transport/project-uri";
import { resolvePluginText } from "@tengen-agent/plugin-sdk";
import type { ExecutionIconKind } from "@tengen-agent/theme-ui/chat/ExecutionIcon";
import { getDefaultStore } from "jotai";
import { formatFileName, resolveToolAbsolutePath, shortenPath } from "./format";

/** Collapsed-row icon color: success and error keep a status, pending stays quiet. */
export function toolCallIconColorClass(
	status: ToolCallBlock["status"],
	isError?: boolean,
	uiDetails?: ToolCallBlock["uiDetails"],
): string {
	// A deferred tool called before it was loaded is a normal step, not a failure: it is loaded now.
	if (uiDetails?.toolSearch?.kind === "not_loaded") return "text-muted-foreground/60";
	if (status === "error" || isError === true) return "text-destructive/70";
	if (status === "success") return "text-emerald-400";
	if (status === "cancelled") return "text-muted-foreground/60";
	return "text-muted-foreground/50";
}

/**
 * Duration to show on the collapsed row. Pending uses the live elapsed ticker;
 * completed/error use the recorded duration. Missing timing stays hidden.
 */
export function toolCallDurationMs(
	status: ToolCallBlock["status"],
	durationMs: number | undefined,
	liveElapsedMs: number | null,
): number | null {
	if (status === "pending") return liveElapsedMs;
	return durationMs ?? null;
}

/** Parse MCP tool name: mcp_serverName_toolName */
export function parseMcpTool(name: string): { server: string; tool: string } | null {
	const match = name.match(/^mcp_([^_]+)_(.+)$/);
	return match ? { server: match[1], tool: match[2] } : null;
}

/** 识别显式后台执行或前台超时自动提升为后台任务的交接输出。 */
export const BACKGROUND_HANDOFF_RE =
	/(?:^|\n)(?:Command running in background with task ID:|Command still running after \d+s; auto-promoted to background task )/;

export type ShellExecutionKind = "foreground" | "background" | "promoted";

export function getShellCommand(block: ToolCallBlock): string | null {
	if (block.toolName !== "bash" && block.toolName !== "shell") return null;
	const cmd = block.args.command;
	return typeof cmd === "string" ? cmd : null;
}

/** 区分普通同步命令、显式 `run_in_background` 启动后台任务、以及前台超时自动转为后台任务。 */
export function getShellExecutionKind(block: ToolCallBlock): ShellExecutionKind | null {
	if (block.toolName !== "bash" && block.toolName !== "shell") return null;
	if (block.args.run_in_background === true) return "background";
	if (block.result && BACKGROUND_HANDOFF_RE.test(block.result)) return "promoted";
	return "foreground";
}

export function getToolSkillName(block: ToolCallBlock): string | null {
	if (block.toolName !== "invoke_skill") return null;
	const name = block.args.name;
	return typeof name === "string" && name.trim().length > 0 ? name.trim() : null;
}

export function getStringArg(args: Record<string, unknown>, key: string): string | null {
	const value = args[key];
	return typeof value === "string" ? value : null;
}

function getToolCallDescription(args: Record<string, unknown>): string {
	const description = args.description;
	return typeof description === "string" ? description.trim() : "";
}

/**
 * 工具行的三个位置：`name`（位置一）、`detail`（位置二）、`secondary`（位置三）。
 * 有调用描述时描述占位置二、文件名/命令等主参数退到位置三；没有描述时主参数就在位置二。
 * 样式跟着位置走，字体跟着内容走：命令与匹配模式不论落在哪个位置都标记为代码，用等宽字体。
 */
export interface ToolLabelResult {
	readonly name: string;
	readonly detail: string;
	readonly detailTitle?: string;
	readonly detailIsCode?: true;
	readonly secondary?: string;
	readonly secondaryTitle?: string;
	readonly secondaryIsCode?: true;
}

function composeToolLabel(
	displayName: string,
	primaryArg: string,
	description: string,
	primaryArgTitle?: string,
	primaryArgIsCode = false,
): ToolLabelResult {
	if (description) {
		return {
			name: displayName,
			detail: description,
			...(primaryArg ? { secondary: primaryArg } : {}),
			...(primaryArg && primaryArgTitle ? { secondaryTitle: primaryArgTitle } : {}),
			...(primaryArg && primaryArgIsCode ? { secondaryIsCode: true as const } : {}),
		};
	}
	return {
		name: displayName,
		detail: primaryArg,
		...(primaryArg && primaryArgTitle ? { detailTitle: primaryArgTitle } : {}),
		...(primaryArg && primaryArgIsCode ? { detailIsCode: true as const } : {}),
	};
}

const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//;
const FILE_EXTENSION_RE = /\.[^./\\\s]{1,16}$/;

/**
 * Resolve a plugin-registered tool UI label (supports `%catalogKey%`).
 * Returns null when no plugin registered a label for this tool name.
 */
function resolvePluginToolLabel(name: string): string | null {
	const store = getDefaultStore();
	const registered = store.get(pluginAgentToolLabelsAtom)[name];
	if (!registered?.label) return null;
	const entry = store.get(pluginI18nByIdAtom)[registered.pluginId];
	const locale = store.get(languageAtom);
	const resolved = resolvePluginText(registered.label, entry?.locales ?? {}, locale, entry?.defaultLocale ?? "zh");
	return resolved.trim().length > 0 ? resolved : null;
}

/**
 * 系统工具名对普通用户不可读（`invoke_skill`、`edit`…），映射到语义别名。
 * 优先用插件 `registerTool({ label })`（含 `%key%` 插件 i18n）；否则回退宿主
 * `chat:toolLabel.alias.*`；都没有则原样返回技术名。
 */
export function toolAlias(name: string): string {
	const fromPlugin = resolvePluginToolLabel(name);
	if (fromPlugin) return fromPlugin;
	const translated = i18n.t(`chat:toolLabel.alias.${name}`, { defaultValue: name });
	return typeof translated === "string" && translated.trim().length > 0 ? translated : name;
}

/** 高频工具使用局部笔画动效，其他工具使用 Solar 线性图标和统一呼吸动效。 */
export function toolIcon(name: string, options?: { readonly isBackground?: boolean }): ExecutionIconKind {
	if (name.startsWith("mcp_")) return "icon-[solar--plug-circle-linear]";
	if (name.startsWith("team_")) return "icon-[solar--users-group-rounded-linear]";
	switch (name) {
		case "invoke_skill":
			return "skill";
		case "read":
			return "read";
		case "write":
			return "write";
		case "edit":
			return "edit";
		case "bash":
		case "shell":
			return options?.isBackground ? "icon-[solar--server-square-cloud-linear]" : "shell";
		case "task_output":
			return "icon-[solar--file-terminal-linear]";
		case "task_stop":
		case "interrupt_agent":
			return "icon-[solar--stop-circle-linear]";
		case "ls":
			return "icon-[solar--folder-open-linear]";
		case "find":
		case "glob":
			return "glob";
		case "dir_tree":
		case "tree":
			return "tree";
		case "grep":
			return "search";
		case "tool_search":
			return "icon-[solar--widget-linear]";
		case CODEMODE_TOOL:
			return "codemode";
		case "todo":
			return "todo";
		case "ask_user_question":
			return "icon-[solar--chat-round-question-mark-linear]";
		case "exit_plan_mode":
			return "icon-[solar--clipboard-check-linear]";
		case "current_time":
			return "icon-[solar--clock-circle-linear]";
		case "memory":
			return "icon-[solar--brain-linear]";
		case "generate_image":
			return "icon-[solar--gallery-add-linear]";
		case "edit_image":
			return "icon-[solar--gallery-edit-linear]";
		case "html_to_pdf":
			return "icon-[solar--file-text-linear]";
		case "spawn_agent":
			return "icon-[solar--bot-plus-linear]";
		case "subagent_master":
		case "dispatch_workflows":
		case "followup_task":
			return "icon-[solar--users-group-rounded-linear]";
		case "list_agents":
			return "icon-[solar--users-group-two-rounded-linear]";
		case "wait_agent":
			return "icon-[solar--hourglass-linear]";
		case "send_message":
			return "icon-[solar--chat-round-line-linear]";
		case "im_send_attachment":
			return "icon-[solar--file-send-linear]";
		case "easy_use_tengenApp":
			return "icon-[solar--widget-linear]";
		case "kb_write_page":
			return "icon-[solar--book-2-linear]";
		case "kb_filter_by_tags":
		case "kb_list_available_tags":
			return "icon-[solar--tag-linear]";
		default:
			return "tool";
	}
}

/**
 * Format the tool header label.
 * @param aliased Work 模式传 true：工具名走语义别名或插件注册 label；始终保留工具名，
 *   `description` 作为主说明、主参数作为宽屏次要预览，避免退化成无法识别工具的纯文本。
 * @param cwd 当前会话工作目录：用于将相对路径解析为悬浮展示的绝对路径。
 */
export function toolLabel(block: ToolCallBlock, aliased = false, cwd?: string | null): ToolLabelResult {
	const mcp = parseMcpTool(block.toolName);
	const args = block.args;
	const description = getToolCallDescription(args);

	if (mcp) {
		const filePath = getStringArg(args, "file_path");
		const rawPath = filePath ?? args.path ?? args.uri ?? args.url;
		if (typeof rawPath === "string" && rawPath.trim().length > 0) {
			const trimmed = rawPath.trim();
			const isUrl = URL_SCHEME_RE.test(trimmed) && !isSshProjectUri(trimmed);
			if (isUrl) {
				return composeToolLabel(mcp.tool, shortenPath(trimmed), description, trimmed);
			}
			const fileName = formatFileName(trimmed);
			const looksLikeFile = filePath !== null || FILE_EXTENSION_RE.test(fileName);
			const display = looksLikeFile ? fileName : shortenPath(trimmed);
			const resolved = resolveToolAbsolutePath(trimmed, cwd);
			const tooltip = looksLikeFile || resolved !== display ? resolved : undefined;
			return composeToolLabel(mcp.tool, display, description, tooltip);
		}
		return composeToolLabel(mcp.tool, "", description);
	}

	const name = block.toolName;
	let displayName = aliased ? toolAlias(name) : name;
	let detail = "";
	let detailTitle: string | undefined;
	let detailIsCode = false;
	const toolSearch = block.uiDetails?.toolSearch;

	if (toolSearch?.kind === "not_loaded") {
		detail = i18n.t("chat:toolLabel.notLoaded");
	} else if (name === "subagent_master") {
		const action = getStringArg(args, "action");
		if (
			action === "dispatch" ||
			action === "append" ||
			action === "capacity" ||
			action === "list_types" ||
			action === "list" ||
			action === "stop" ||
			action === "result"
		) {
			if (aliased) displayName = i18n.t(`chat:subagentCard.actions.${action}`);
			detail = action === "append" ? (getStringArg(args, "summary")?.trim() ?? "") : "";
			if (!aliased) detail = [action, detail].filter(Boolean).join(" · ");
		}
	} else if (name === "tool_search") {
		const loaded = toolSearch?.kind === "loaded" ? toolSearch.activated.map((tool) => tool.name) : [];
		const query = getStringArg(args, "query");
		detail = loaded.length > 0 ? loaded.join(", ") : (query ?? "");
	} else if (name === "invoke_skill") {
		const skillName = getToolSkillName(block);
		const skillArgs = getStringArg(args, "args")?.trim() ?? "";
		// Work 模式里技能名已经在标签上，行内只放参数。
		detail = aliased ? skillArgs : [skillName, skillArgs].filter(Boolean).join(" · ");
	} else if (name === CODEMODE_TOOL) {
		displayName = i18n.t("chat:toolLabel.codemode");
		const calls = block.uiDetails?.codemode?.calls.length;
		if (calls !== undefined && block.status !== "pending")
			detail = i18n.t("chat:toolLabel.codemodeCalls", { count: calls });
		return composeToolLabel(displayName, detail, description || toCodemodeRun(block).title.slice(0, 100));
	} else if (name === "read" || name === "write" || name === "edit") {
		const path = args.file_path ?? args.path;
		if (typeof path === "string" && path.trim().length > 0) {
			detail = formatFileName(path);
			detailTitle = resolveToolAbsolutePath(path, cwd);
		}
		if (name === "edit" && detail && block.uiDetails?.firstChangedLine !== undefined) {
			detail += `:${block.uiDetails.firstChangedLine}`;
		}
	} else if (name === "bash" || name === "shell") {
		const shellKind = getShellExecutionKind(block);
		if (aliased && shellKind === "background") {
			displayName = i18n.t("chat:toolLabel.shell.startBackground");
		} else if (aliased && shellKind === "promoted") {
			displayName = i18n.t("chat:toolLabel.shell.promotedBackground");
		}
		const cmd = args.command;
		if (typeof cmd === "string") detail = `$ ${truncateFirstLine(cmd, 48)}`;
		detailIsCode = true;
	} else if (name === "task_output" || name === "task_stop") {
		const taskId = getStringArg(args, "task_id")?.trim();
		if (taskId) {
			detail = taskId;
			detailIsCode = true;
		}
	} else if (name === "grep") {
		const pattern = args.pattern;
		if (typeof pattern === "string") detail = `/${pattern}/`;
		detailIsCode = true;
	} else if (name === "glob") {
		const pattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
		const path = typeof args.path === "string" ? args.path.trim() : "";
		// 只有匹配模式按代码显示；只传了目录时就是普通路径。
		detailIsCode = pattern.length > 0;
		if (pattern && path && path !== ".") {
			detail = `${shortenPath(path)} · ${pattern}`;
			const resolved = resolveToolAbsolutePath(path, cwd);
			if (resolved !== path) detailTitle = resolved;
		} else if (pattern) {
			detail = pattern;
		} else if (path) {
			detail = shortenPath(path);
			const resolved = resolveToolAbsolutePath(path, cwd);
			if (resolved !== detail) detailTitle = resolved;
		}
	} else if (name === "find" || name === "ls" || name === "dir_tree" || name === "tree") {
		const path = args.path ?? args.pattern;
		if (typeof path === "string" && path.trim().length > 0) {
			detail = shortenPath(path);
			if (typeof args.path === "string" && args.path.trim().length > 0) {
				const resolved = resolveToolAbsolutePath(args.path, cwd);
				if (resolved !== detail) detailTitle = resolved;
			}
		} else if (name === "dir_tree" || name === "tree") {
			detail = ".";
			if (cwd) detailTitle = resolveToolAbsolutePath(".", cwd);
		}
	} else if (name === "html_to_pdf") {
		const input = args.input;
		if (typeof input === "string" && input.trim().length > 0) {
			detail = formatFileName(input);
			detailTitle = resolveToolAbsolutePath(input, cwd);
		}
	} else if (name === "im_send_attachment") {
		const path = args.path;
		if (typeof path === "string" && path.trim().length > 0) {
			detail = formatFileName(path);
			detailTitle = resolveToolAbsolutePath(path, cwd);
		}
	} else if (name === "ask_user_question") {
		const questions = args.questions;
		if (Array.isArray(questions) && questions.length > 0) {
			const first = questions[0] as { header?: unknown; question?: unknown };
			const head =
				typeof first.header === "string" ? first.header : typeof first.question === "string" ? first.question : "";
			detail = questions.length > 1 ? `${head} +${questions.length - 1}` : head;
		}
	} else if (name === "easy_use_tengenApp") {
		const actionId = args.actionId;
		if (typeof actionId === "string") detail = actionId;
	} else if (name === "kb_write_page") {
		displayName = i18n.t("chat:toolLabel.knowledgeBase.writePage");
		const title = args.title ?? args.path;
		if (typeof title === "string") detail = title;
	} else if (name === "kb_filter_by_tags") {
		displayName = i18n.t("chat:toolLabel.knowledgeBase.filterByTags");
		const parts: string[] = [];
		for (const key of ["all", "any", "none"] as const) {
			const tags = args[key];
			if (Array.isArray(tags) && tags.length > 0) {
				const op = key === "all" ? "且" : key === "any" ? "或" : "非";
				parts.push(`${op} ${tags.filter((t) => typeof t === "string").join("/")}`);
			}
		}
		detail = parts.join("，");
	} else if (name === "kb_list_available_tags") {
		displayName = i18n.t("chat:toolLabel.knowledgeBase.listTags");
	} else if (name === "todo") {
		const action = args.action;
		if (typeof action === "string") {
			detail = action;
			if (action === "update") {
				if (typeof args.id === "number") detail += ` #${args.id}`;
				if (typeof args.status === "string") detail += ` → ${args.status}`;
			} else if (action === "create" && Array.isArray(args.items)) {
				detail += ` (${args.items.length})`;
			}
		}
	}

	return composeToolLabel(displayName, detail, description, detailTitle, detailIsCode);
}

export function truncateFirstLine(cmd: string, maxLen = 40): string {
	const first = cmd.split("\n")[0] ?? "";
	return first.length > maxLen ? `${first.slice(0, maxLen - 1)}…` : first;
}

export function bashHeaderLabel(
	status: ToolCallBlock["status"],
	cmd: string,
	mode: ShellExecutionKind = "foreground",
): string {
	const short = truncateFirstLine(cmd);
	if (mode !== "foreground") {
		if (status === "pending") return i18n.t("chat:bashHeader.backgroundPending", { short });
		if (status === "error") return i18n.t("chat:bashHeader.backgroundError", { short });
		if (status === "cancelled") return i18n.t("chat:bashHeader.backgroundCancelled", { short });
		return mode === "promoted"
			? i18n.t("chat:bashHeader.backgroundPromoted", { short })
			: i18n.t("chat:bashHeader.backgroundSuccess", { short });
	}
	if (status === "pending") return i18n.t("chat:bashHeader.statusPending", { short });
	if (status === "error") return i18n.t("chat:bashHeader.statusError", { short });
	if (status === "cancelled") return i18n.t("chat:bashHeader.statusCancelled", { short });
	return i18n.t("chat:bashHeader.statusSuccess", { short });
}
