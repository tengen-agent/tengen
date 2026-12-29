import { getModelReasoningPreset } from "@tengen/ai";
import type { SessionConfig, SessionExecutionMode } from "@tengen/runtime-core";
import type { SubagentTypeDefinition } from "@tengen/runtime-subagents";
import { SUBAGENT_RULES } from "../../runtime-contracts/subagent-builtin-instructions.js";
import type {
	SubagentCatalog,
	SubagentDefinition,
	SubagentSelection,
} from "../../runtime-contracts/subagent-catalog.js";
import type { CodingAgentSubagentProfile } from "../contracts/index.js";

type Model = NonNullable<SessionConfig["model"]>;
type Level = NonNullable<SessionConfig["thinkingLevel"]>;
export interface ManagedSubagentSource {
	readCatalog(): SubagentCatalog;
	readTools(): readonly string[];
	readSkills(): readonly string[] | null;
	readMode(): SessionExecutionMode;
	isPlan(): boolean;
	readModels(): readonly Model[];
	readModel(): Model;
	readThinkingLevel(): Level;
}
const readOnly = new Set(["read", "glob", "grep", "ls", "find", "dir_tree", "current_time"]);
const writeTools = new Set(["edit", "write", "bash", "shell", "builtin_browser"]);
const localTools = new Set([
	...readOnly,
	"edit",
	"write",
	"bash",
	"builtin_browser",
	"task_output",
	"task_stop",
	"invoke_skill",
]);
function intersect(selection: SubagentSelection, available: readonly string[]) {
	return available.filter(
		(n) => selection.mode === "inherit" || (selection.mode === "allow" && selection.names.includes(n)),
	);
}
export function compileRole(
	role: SubagentDefinition,
	source: ManagedSubagentSource,
): SubagentTypeDefinition<CodingAgentSubagentProfile> {
	const available = source.readTools();
	const tools = intersect(role.tools, available).filter((name) => localTools.has(name) && name !== "invoke_skill");
	// bash 是配置里的命令能力名；Windows 宿主或沙箱可能仅公开 shell。
	if (
		available.includes("shell") &&
		!available.includes("bash") &&
		(role.tools.mode === "inherit" || (role.tools.mode === "allow" && role.tools.names.includes("bash")))
	)
		tools.push("shell");
	const skills = source.readSkills();
	const skillPolicy =
		skills === null ? role.skills : { mode: "allow" as const, names: intersect(role.skills, skills) };
	if (role.skills.mode !== "none" && available.includes("invoke_skill") && !tools.includes("invoke_skill"))
		tools.push("invoke_skill");
	if (source.isPlan() && (tools.some((n) => n !== "invoke_skill" && !readOnly.has(n)) || role.mcp.mode !== "none"))
		throw new Error("POLICY_DENIED: plan mode requires read-only tools");
	const writable = tools.some((n) => writeTools.has(n)) || role.mcp.mode !== "none";
	return {
		id: role.id,
		label: role.label,
		description: role.description,
		profile: {
			systemPromptAddon: `${SUBAGENT_RULES}\n\n${role.instructions}`,
			toolPolicy: { mode: "activation", activation: { mode: "explicit", toolNames: tools } },
			contextPolicy: { mode: role.context },
			skillPolicy,
			mcpPolicy:
				role.mcp.mode === "none"
					? { mode: "none" }
					: { mode: "inherit", allowServers: role.mcp.mode === "allow" ? role.mcp.names : undefined },
			workspacePolicy: writable ? { mode: "isolated", fallback: "shared" } : { mode: "shared" },
			todoPolicy: { mode: role.todo && available.includes("todo") ? "enabled" : "disabled" },
		},
	};
}
/**
 * 并行派发时需要声明写入范围的工具。MCP 不计入：是否写文件无从得知，相对路径也约束不了它；
 * 它仍会让 workspacePolicy 保持 isolated，两者不能互相推导。
 */
export function scopedWriteTools({ profile }: SubagentTypeDefinition<CodingAgentSubagentProfile>): string[] {
	const policy = profile.toolPolicy;
	if (policy?.mode !== "activation" || policy.activation.mode !== "explicit") return [];
	return policy.activation.toolNames.filter((name) => writeTools.has(name));
}
export function modelKey(model: Model) {
	return `${model.provider}/${model.id}`;
}
export function choicesFor(role: SubagentDefinition, source: ManagedSubagentSource) {
	const parent = source.readModel();
	const candidates: { model: Model; key: string; levels: Level[]; defaultLevel: Level }[] = [];
	if (role.models.allowParent) {
		const level = source.readThinkingLevel();
		candidates.push({ model: parent, key: "parent", levels: [level], defaultLevel: level });
	}
	const models = source.readModels();
	for (const choice of role.models.choices) {
		const model = models.find((m) => modelKey(m) === choice.modelKey);
		if (!model) continue;
		const supported: readonly Level[] = model.reasoning
			? (getModelReasoningPreset(model)?.levels ?? ["off"])
			: ["off"];
		const levels = supported.filter((l) => choice.levels.includes(l) || (!choice.levels.length && l === "off"));
		const defaultLevel = choice.defaultLevel ? levels.find((l) => l === choice.defaultLevel) : levels[0];
		if (defaultLevel) candidates.push({ model, key: choice.modelKey, levels, defaultLevel });
	}
	return candidates;
}
export function selectModel(
	role: SubagentDefinition,
	source: ManagedSubagentSource,
	key = role.models.default,
	level?: string,
) {
	const choices = choicesFor(role, source);
	const pick = choices.find((c) => c.key === key) ?? choices.find((c) => modelKey(c.model) === key);
	if (!pick) throw new Error(`MODEL_NOT_ALLOWED: ${key}`);
	const thinkingLevel = level === undefined ? pick.defaultLevel : pick.levels.find((l) => l === level);
	if (!thinkingLevel) throw new Error(`THINKING_UNSUPPORTED: ${level}`);
	return { model: pick.model, thinkingLevel };
}
