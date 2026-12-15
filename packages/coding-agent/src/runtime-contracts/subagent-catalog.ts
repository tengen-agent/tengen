import { z } from "zod";
import { BUILTIN_ROLES } from "./subagent-builtin-instructions.js";

const name = z.string().trim().min(1).max(256);
const selection = z.discriminatedUnion("mode", [
	z.strictObject({ mode: z.literal("inherit") }),
	z.strictObject({ mode: z.literal("none") }),
	z.strictObject({ mode: z.literal("allow"), names: z.array(name).max(1024) }),
]);
const models = z
	.strictObject({
		allowParent: z.boolean(),
		default: name,
		choices: z
			.array(
				z.strictObject({
					modelKey: name.regex(/^[^/]+\/.+$/),
					levels: z.array(name).max(32),
					defaultLevel: name.optional(),
				}),
			)
			.max(128),
	})
	.refine(
		(value) =>
			new Set(value.choices.map((c) => c.modelKey)).size === value.choices.length &&
			value.choices.every((c) => !c.defaultLevel || c.levels.includes(c.defaultLevel)) &&
			(value.default === "parent" ? value.allowParent : value.choices.some((c) => c.modelKey === value.default)),
		"Invalid subagent default model or thinking level",
	);
const userId = z.string().regex(/^user:[a-zA-Z0-9_-]{1,80}$/);
const pluginId = z.string().regex(/^plugin:[^:\s/\\]+:[a-z0-9-]{1,64}$/);
const definition = z.strictObject({
	id: name,
	label: name.max(80),
	description: z.string().trim().min(1).max(2000),
	instructions: z.string().trim().min(1).max(32000),
	enabled: z.boolean(),
	tools: selection,
	skills: selection,
	mcp: selection,
	context: z.enum(["fresh", "full"]),
	todo: z.boolean(),
	models,
});
const DEFAULT_MAX_QUEUED = 8;
const settings = z.strictObject({
	schemaVersion: z.literal(1),
	revision: z.number().int().nonnegative(),
	maxConcurrent: z.number().int().min(1).max(8),
	maxQueued: z.number().int().min(0).max(64).default(DEFAULT_MAX_QUEUED),
	overrides: z.record(
		z.string().refine((id) => BUILTIN_ROLES.some((r) => r.id === id)),
		definition.omit({ id: true }).partial(),
	),
	custom: z
		.array(definition.extend({ id: userId }))
		.max(256)
		.refine((items) => new Set(items.map((item) => item.id)).size === items.length),
	pluginOverrides: z
		.record(pluginId, z.strictObject({ enabled: z.boolean().optional(), tools: selection.optional() }))
		.default({}),
});
export type SubagentDefinition = z.infer<typeof definition>;
export type SubagentSettings = z.infer<typeof settings>;
export type SubagentSelection = z.infer<typeof selection>;
export interface SubagentCatalog {
	settings: SubagentSettings;
	plugins: SubagentDefinition[];
}
export function parseSubagentSettings(input: unknown): SubagentSettings {
	return settings.parse(input);
}
export function defaultSubagentSettings(): SubagentSettings {
	return {
		schemaVersion: 1,
		revision: 0,
		maxConcurrent: 3,
		maxQueued: DEFAULT_MAX_QUEUED,
		overrides: {},
		custom: [],
		pluginOverrides: {},
	};
}
const localRead = ["read", "grep", "glob", "find", "ls", "dir_tree"];
export function builtinSubagentDefinitions(): SubagentDefinition[] {
	return BUILTIN_ROLES.map((role) => {
		const write = role.id === "implementer" || role.id === "ui-designer";
		const tools = [...localRead];
		if (write) tools.push("edit", "write");
		if (write || role.id === "tester") tools.push("bash");
		if (role.id === "ui-designer") tools.push("builtin_browser");
		return {
			...role,
			enabled: true,
			tools: { mode: "allow", names: tools },
			skills: { mode: role.id === "reviewer" ? "none" : "inherit" },
			mcp: { mode: role.id === "implementer" ? "inherit" : "none" },
			context: write ? "full" : "fresh",
			todo: write,
			models: { allowParent: true, default: "parent", choices: [] },
		};
	});
}
const pluginRole = definition
	.pick({ id: true, label: true, description: true, instructions: true })
	.extend({ tools: z.array(z.enum(["read", "grep", "glob", "dir_tree", "edit", "write", "bash"])) });
export function pluginSubagentDefinition(provider: string, raw: unknown): SubagentDefinition {
	const role = pluginRole.parse(raw);
	return {
		...role,
		id: pluginId.parse(`plugin:${provider}:${role.id}`),
		enabled: false,
		tools: { mode: "allow", names: role.tools },
		skills: { mode: "none" },
		mcp: { mode: "none" },
		context: "fresh",
		todo: false,
		models: { allowParent: true, default: "parent", choices: [] },
	};
}
export function resolveSubagentDefinitions(catalog: SubagentCatalog): SubagentDefinition[] {
	const { overrides, custom, pluginOverrides } = catalog.settings;
	const result = builtinSubagentDefinitions().map((role) => ({ ...role, ...overrides[role.id] }));
	for (const plugin of catalog.plugins) {
		const override = pluginOverrides[plugin.id];
		if (!override?.enabled || plugin.tools.mode !== "allow") continue;
		// 插件升级后新增的工具不自动获得授权。
		const granted = override.tools?.mode === "allow" ? override.tools.names : [];
		result.push({
			...plugin,
			enabled: true,
			tools: { mode: "allow", names: plugin.tools.names.filter((n) => granted.includes(n)) },
		});
	}
	return [...result, ...custom].filter((role) => role.enabled);
}
