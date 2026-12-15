import type { DesktopSubagentCatalog } from "@preload/api";
import type { SubagentDefinition, SubagentSettings } from "@tengen/coding-agent/session-extensions";

export type SubagentCatalog = DesktopSubagentCatalog;
export type SubagentSource = "builtin" | "custom" | "plugin";

export interface SubagentEntry {
	source: SubagentSource;
	base: SubagentDefinition;
	definition: SubagentDefinition;
}

export function getSubagentEntries(catalog: SubagentCatalog): SubagentEntry[] {
	const { builtins, plugins, settings } = catalog;
	return [
		...builtins.map(
			(base): SubagentEntry => ({
				source: "builtin",
				base,
				definition: { ...base, ...settings.overrides[base.id], id: base.id },
			}),
		),
		...settings.custom.map((base): SubagentEntry => ({ source: "custom", base, definition: base })),
		...plugins.map(
			(base): SubagentEntry => ({
				source: "plugin",
				base,
				definition: { ...base, ...settings.pluginOverrides[base.id] },
			}),
		),
	];
}

export function createSubagent(label = "", copy?: SubagentDefinition): SubagentEntry {
	const base: SubagentDefinition = {
		description: "",
		instructions: "",
		enabled: true,
		tools: { mode: "none" },
		skills: { mode: "none" },
		mcp: { mode: "none" },
		context: "fresh",
		todo: false,
		models: { allowParent: true, choices: [], default: "parent" },
		...copy,
		id: `user:${crypto.randomUUID()}`,
		label,
	};
	return { source: "custom", base, definition: base };
}

// 只存与来源定义不同的字段，否则修改名称也会冻结出厂指令或模型策略。
export function saveSubagent(settings: SubagentSettings, entry: SubagentEntry): SubagentSettings {
	const { source, base, definition } = entry;
	const id = definition.id;
	if (source === "custom") {
		const custom = [...settings.custom];
		const index = custom.findIndex((item) => item.id === id);
		if (index === -1) custom.push(definition);
		else custom[index] = definition;
		return { ...settings, custom };
	}
	if (source === "plugin") {
		const pluginOverrides = { ...settings.pluginOverrides };
		// 插件的工具声明是上限。即便全选也要固化本次授权，插件升级后新增工具不能自动放行。
		pluginOverrides[id] = { enabled: definition.enabled, tools: definition.tools };
		return { ...settings, pluginOverrides };
	}
	const overrides = { ...settings.overrides };
	const patch = Object.fromEntries(
		Object.entries(definition).filter(
			([key, value]) => JSON.stringify(value) !== JSON.stringify(base[key as keyof SubagentDefinition]),
		),
	);
	if (Object.keys(patch).length) overrides[id] = patch;
	else delete overrides[id];
	return { ...settings, overrides };
}

export function resetSubagent(settings: SubagentSettings, entry: SubagentEntry): SubagentSettings {
	const source = entry.source === "plugin" ? "pluginOverrides" : "overrides";
	const patch = { ...settings[source] };
	delete patch[entry.base.id];
	return { ...settings, [source]: patch };
}
