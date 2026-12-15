import { describe, expect, it } from "vitest";
import { compileRole, type ManagedSubagentSource, selectModel } from "../../src/composition/subagent/managed-policy.js";
import {
	builtinSubagentDefinitions,
	defaultSubagentSettings,
	parseSubagentSettings,
	pluginSubagentDefinition,
	resolveSubagentDefinitions,
} from "../../src/runtime-contracts/subagent-catalog.js";

describe("普通子代理职责目录", () => {
	it("内置定义可覆盖、恢复且不和同名插件及用户职责混淆", () => {
		const settings = defaultSubagentSettings();
		const { maxQueued, ...legacy } = settings;
		expect(maxQueued).toBe(8);
		expect(parseSubagentSettings(legacy)).toEqual(settings);
		expect(parseSubagentSettings({ ...legacy, maxQueued: 0 }).maxQueued).toBe(0);
		for (const invalid of [-1, 1.5, 65])
			expect(() => parseSubagentSettings({ ...legacy, maxQueued: invalid })).toThrow();
		const defaults = builtinSubagentDefinitions();
		expect(defaults.map((d) => d.id)).toEqual(["explorer", "reviewer", "implementer", "tester", "ui-designer"]);
		const plugin = pluginSubagentDefinition("sample", {
			id: "explorer",
			label: "探索",
			description: "检查",
			instructions: "检查文件",
			tools: ["read", "write"],
		});
		const catalog = { settings, plugins: [plugin] };
		settings.overrides.explorer = { enabled: false };
		settings.custom.push({ ...defaults[0], id: "user:example" });
		expect(resolveSubagentDefinitions(catalog).map((d) => d.id)).toEqual([
			"reviewer",
			"implementer",
			"tester",
			"ui-designer",
			"user:example",
		]);
		settings.pluginOverrides[plugin.id] = { enabled: true, tools: { mode: "allow", names: ["read", "bash"] } };
		expect(resolveSubagentDefinitions(catalog).find((d) => d.id === plugin.id)?.tools).toEqual({
			mode: "allow",
			names: ["read"],
		});
		delete settings.overrides.explorer;
		expect(resolveSubagentDefinitions({ settings: parseSubagentSettings(settings), plugins: [] })[0]).toEqual(
			defaults[0],
		);
		expect(() => parseSubagentSettings({ ...settings, maxConcurrent: 0 })).toThrow();
		expect(() => parseSubagentSettings({ ...settings, custom: [defaults[1]] })).toThrow();
		expect(() => pluginSubagentDefinition("a", { ...plugin, id: "agent", tools: ["subagent_master"] })).toThrow();
	});
	it("执行指令和工具按职责装配；Plan 不按名字授予写入，不能指定未授权模型", () => {
		const role = builtinSubagentDefinitions()[0];
		const source: ManagedSubagentSource = {
			readCatalog: () => ({ settings: defaultSubagentSettings(), plugins: [] }),
			readMode: () => "full-access",
			readTools: () => ["read", "write", "subagent_master"],
			readSkills: () => ["s"],
			isPlan: () => true,
			readModels: () => [],
			readModel: () => ({ provider: "test", id: "m" }) as ReturnType<ManagedSubagentSource["readModel"]>,
			readThinkingLevel: () => "off",
		};
		const { profile } = compileRole(role, source);
		expect(profile.systemPromptAddon).toContain(role.instructions);
		expect(profile.toolPolicy).toMatchObject({ activation: { toolNames: ["read"] } });
		expect(profile.skillPolicy).toEqual({ mode: "allow", names: ["s"] });
		expect(() => compileRole({ ...role, tools: { mode: "inherit" } }, source)).toThrow("POLICY_DENIED");
		expect(selectModel(role, source).thinkingLevel).toBe("off");
		expect(() => selectModel(role, source, "parent", "high")).toThrow("THINKING_UNSUPPORTED");
		expect(() => selectModel(role, source, "other/id")).toThrow("MODEL_NOT_ALLOWED");
	});
});
