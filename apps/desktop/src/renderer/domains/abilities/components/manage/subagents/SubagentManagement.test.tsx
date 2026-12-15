// @vitest-environment jsdom
import { i18n, initI18n } from "@shared/i18n";
import type { SubagentDefinition, SubagentSettings } from "@tengen/coding-agent/session-extensions";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SubagentManagement } from "./SubagentManagement";

const model = vi.hoisted(() => ({
	provider: "local",
	modelId: "thinking",
	key: "local/thinking",
	displayName: "Thinking model",
	reasoning: true,
	reasoningLevels: ["low", "high"],
	defaultReasoningLevel: "low",
}));
vi.mock("@shared/store/model-catalog", () => ({ modelCatalog: { revalidate: vi.fn(async () => undefined) } }));
vi.mock("@shared/components/ModelSelect/useModelOptions", () => ({
	useModelOptions: () => ({
		options: [model],
		grouped: new Map([[model.provider, [model]]]),
		iconFor: () => undefined,
		labelFor: () => model.provider,
	}),
}));

const builtin: SubagentDefinition = {
	id: "explorer",
	label: "探索",
	description: "查找调用关系",
	instructions: "依据代码回答。",
	enabled: true,
	context: "fresh",
	todo: false,
	tools: { mode: "allow", names: ["read"] },
	mcp: { mode: "none" },
	skills: { mode: "inherit" },
	models: { allowParent: true, choices: [], default: "parent" },
};
const plugin = { ...builtin, id: "plugin:example:audit", label: "审计", enabled: false };

function fixture() {
	let settings: SubagentSettings = {
		schemaVersion: 1,
		revision: 0,
		maxConcurrent: 3,
		maxQueued: 8,
		custom: [],
		overrides: {},
		pluginOverrides: {},
	};
	const snapshot = () => ({
		settings,
		builtins: [builtin],
		plugins: [plugin],
		tools: ["read", "grep"],
		skills: ["lookup"],
		mcp: ["docs"],
	});
	let notify: ((revision: number) => void) | undefined;
	const api = {
		read: vi.fn(async () => snapshot()),
		save: vi.fn(async (revision: number, draft: SubagentSettings) => {
			if (revision !== settings.revision) throw new Error("CONFLICT");
			settings = { ...draft, revision: revision + 1 };
			notify?.(settings.revision);
			return settings;
		}),
		onChanged: (listener: (revision: number) => void) => {
			notify = listener;
			return () => {
				notify = undefined;
			};
		},
	};
	vi.stubGlobal("tengen", { subagents: api });
	const user = userEvent.setup();
	const mount = () =>
		render(
			<I18nextProvider i18n={i18n}>
				<SubagentManagement />
			</I18nextProvider>,
		);
	return {
		user,
		mount,
		api,
		snapshot,
		updateElsewhere: () => {
			settings = { ...settings, maxConcurrent: 7, revision: settings.revision + 1 };
			notify?.(settings.revision);
		},
	};
}

beforeAll(async () => {
	initI18n();
	await i18n.changeLanguage("zh");
});
beforeEach(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

const button = (name: string) => screen.getByRole("button", { name });
const input = (name: string) => screen.getByRole("textbox", { name });

describe("普通子代理管理", () => {
	it("先渲染页面外壳，首读失败可重试，修改会话上限并切换职责后重开仍可见", async () => {
		const { mount, user, snapshot, api } = fixture();
		const timeline: string[] = [];
		api.read.mockImplementationOnce(async () => {
			timeline.push("read");
			throw new Error("read failed");
		});
		const view = mount();
		timeline.push(screen.getByRole("status").textContent ?? "");
		await user.click(await screen.findByRole("button", { name: "重试" }));
		const field = await screen.findByRole<HTMLInputElement>("spinbutton", { name: "每个主会话的并发上限" });
		expect(timeline).toEqual(["正在加载子代理…", "read"]);
		fireEvent.change(field, { target: { value: "2" } });
		await waitFor(() => expect((field as HTMLInputElement).value).toBe("2"));
		await user.click(screen.getByRole("switch", { name: "启用「探索」" }));
		expect(snapshot().settings.overrides.explorer).toEqual({ enabled: false });
		view.unmount();
		mount();
		expect((await screen.findByRole("switch", { name: "启用「探索」" })).getAttribute("aria-checked")).toBe("false");
		expect(screen.getByRole<HTMLInputElement>("spinbutton", { name: "每个主会话的并发上限" }).value).toBe("2");
	});

	it("支持多位排队上限和关闭排队，越界值不落盘，重开后并发设置不变", async () => {
		const { mount, user, snapshot } = fixture();
		const view = mount();
		const queue = () => screen.findByRole<HTMLInputElement>("spinbutton", { name: "排队上限" });
		async function typeLimit(value: string) {
			const field = await queue();
			await user.clear(field);
			await user.type(field, value);
			await user.tab();
		}
		await typeLimit("16");
		await waitFor(() => expect(snapshot().settings.maxQueued).toBe(16));
		await typeLimit("65");
		expect((await queue()).value).toBe("16");
		await typeLimit("0");
		await waitFor(() => expect(snapshot().settings.maxQueued).toBe(0));
		view.unmount();
		mount();
		expect((await queue()).value).toBe("0");
		expect(snapshot().settings.maxConcurrent).toBe(3);
	});

	it("编辑内置职责的指令、工具与默认模型强度，保存后确认还原覆盖", async () => {
		const { mount, user, snapshot } = fixture();
		mount();
		await user.click(await screen.findByRole("button", { name: "编辑「探索」" }));
		expect(document.activeElement).toBe(input("名称"));
		fireEvent.change(input("执行指令"), { target: { value: "仅列关键证据" } });
		await user.click(screen.getByRole("checkbox", { name: "grep" }));
		await user.click(screen.getByText("高级设置：模型、上下文与能力"));
		await user.click(screen.getByRole("switch", { name: "继承主会话历史" }));
		await user.click(button("添加候选模型"));
		await user.click(await screen.findByRole("menuitem", { name: /Thinking model/ }));
		await user.click(screen.getByRole("radio", { name: "将「local/thinking」设为默认模型" }));
		await user.selectOptions(screen.getByRole("combobox", { name: "默认强度" }), "high");
		await user.click(screen.getByRole("checkbox", { name: "low" }));
		await user.click(button("保存"));
		expect(snapshot().settings.overrides.explorer).toEqual({
			instructions: "仅列关键证据",
			tools: { mode: "allow", names: ["read", "grep"] },
			context: "full",
			models: {
				allowParent: true,
				default: "local/thinking",
				choices: [{ modelKey: "local/thinking", levels: ["high"], defaultLevel: "high" }],
			},
		});
		expect(screen.getByText("local/thinking · high")).toBeTruthy();
		await user.click(button("编辑「探索」"));
		await user.click(button("恢复默认"));
		const confirm = screen.getByRole("dialog", { name: "恢复默认" });
		expect(confirm.textContent).toContain("执行指令");
		await user.click(within(confirm).getByRole("button", { name: "恢复默认" }));
		expect(snapshot().settings.overrides).toEqual({});
	});

	it("插件只允许收窄原声明，复制后可独立编辑、搜索与删除", async () => {
		const { mount, user, snapshot } = fixture();
		mount();
		await user.click(await screen.findByRole("switch", { name: "启用「审计」" }));
		expect(snapshot().settings.pluginOverrides[plugin.id]).toEqual({
			enabled: true,
			tools: { mode: "allow", names: ["read"] },
		});
		await user.click(button("编辑「审计」"));
		expect((input("执行指令") as HTMLTextAreaElement).readOnly).toBe(true);
		expect(screen.queryByRole("checkbox", { name: "grep" })).toBeNull();
		await user.click(screen.getByRole("radio", { name: "关闭" }));
		await user.click(button("保存"));
		await user.click(button("复制「审计」"));
		fireEvent.change(input("名称"), { target: { value: "独立复核" } });
		await user.click(button("保存"));
		expect(snapshot().settings.custom[0]).toMatchObject({
			id: expect.stringMatching(/^user:/),
			label: "独立复核",
			tools: { mode: "none" },
		});
		await user.type(screen.getByRole("searchbox"), "独立");
		expect(screen.queryByText("探索")).toBeNull();
		await user.click(button("编辑「独立复核」"));
		await user.click(button("删除子代理"));
		await user.click(
			within(screen.getByRole("dialog", { name: "删除子代理" })).getByRole("button", { name: "删除子代理" }),
		);
		expect(screen.getByText("未找到匹配的子代理。")).toBeTruthy();
		expect(snapshot().settings.custom).toEqual([]);
	});

	it("新建职责时分别配置技能、MCP 和待办，不扩大其他工具范围", async () => {
		const { mount, user, snapshot } = fixture();
		mount();
		await screen.findByText("探索");
		await user.click(button("新建子代理"));
		fireEvent.change(input("名称"), { target: { value: "资料检索" } });
		fireEvent.change(input("何时委派"), { target: { value: "检索文档" } });
		fireEvent.change(input("执行指令"), { target: { value: "列出证据" } });
		await user.click(screen.getByText("高级设置：模型、上下文与能力"));
		for (const [group, name] of [
			["技能", "lookup"],
			["MCP 服务", "docs"],
		]) {
			const field = within(screen.getByRole("group", { name: group }));
			await user.click(field.getByRole("radio", { name: "仅允许所选项" }));
			await user.click(field.getByRole("checkbox", { name }));
		}
		await user.click(screen.getByRole("switch", { name: "允许维护待办清单" }));
		await user.click(button("保存"));
		expect(screen.getByText("资料检索")).toBeTruthy();
		expect(snapshot().settings.custom[0]).toMatchObject({
			tools: { mode: "none" },
			skills: { mode: "allow", names: ["lookup"] },
			mcp: { mode: "allow", names: ["docs"] },
			todo: true,
			context: "fresh",
		});
	});

	it("失效的默认模型不可静默替换，显式移除后修订冲突仍需确认刷新", async () => {
		const { mount, user, snapshot, api } = fixture();
		snapshot().settings.overrides.explorer = {
			models: { default: "local/missing", allowParent: true, choices: [{ modelKey: "local/missing", levels: [] }] },
		};
		mount();
		await user.click(await screen.findByRole("button", { name: "编辑「探索」" }));
		expect(screen.getByRole("alert").textContent).toContain("思考强度不可用");
		expect((button("移除模型「local/missing」") as HTMLButtonElement).disabled).toBe(true);
		await user.click(screen.getByRole("radio", { name: "将「跟随主会话模型与强度」设为默认模型" }));
		await user.click(button("移除模型「local/missing」"));
		api.save.mockRejectedValueOnce(new Error("SUBAGENT_CONFIG_CONFLICT"));
		await user.click(button("保存"));
		expect(screen.getByRole("alert").textContent).toContain("配置已在其他位置更改");
		await user.click(button("重新加载"));
		await user.click(
			within(screen.getByRole("dialog", { name: "重新加载" })).getByRole("button", { name: "重新加载" }),
		);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(screen.getByText("local/missing")).toBeTruthy();
	});

	it("新建时保存失败与其他窗口的修订都不覆盖草稿，放弃前要求确认", async () => {
		const { mount, user, api, updateElsewhere } = fixture();
		mount();
		await screen.findByText("探索");
		await user.click(button("新建子代理"));
		expect((button("保存") as HTMLButtonElement).disabled).toBe(true);
		fireEvent.change(input("名称"), { target: { value: "草稿" } });
		fireEvent.change(input("何时委派"), { target: { value: "验证时" } });
		fireEvent.change(input("执行指令"), { target: { value: "执行检查" } });
		api.save.mockRejectedValueOnce(new Error("write failed"));
		await user.click(button("保存"));
		expect(screen.getByRole("alert").textContent).toContain("保存失败");
		await act(async () => updateElsewhere());
		expect(screen.getByRole("alert").textContent).toContain("配置已在其他位置更改");
		expect((input("名称") as HTMLInputElement).value).toBe("草稿");
		expect((button("保存") as HTMLButtonElement).disabled).toBe(true);
		await user.click(button("取消"));
		await user.click(
			within(screen.getByRole("dialog", { name: "放弃修改" })).getByRole("button", { name: "放弃修改" }),
		);
		expect(screen.getByRole<HTMLInputElement>("spinbutton", { name: "每个主会话的并发上限" }).value).toBe("7");
	});
});
