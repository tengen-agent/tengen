// @vitest-environment happy-dom
import type { PluginContext } from "@tengen-agent/plugin-sdk";
import { expect, it, vi } from "vitest";
import plugin from "../src/index";
import { DESIGN_ONLY_TOOLS } from "../src/vetd/tool-gate";

it("空工作区创建设计后同轮启用工具，Stop 只提交新设计，下一轮获得设计 Prompt", async () => {
	const session = { id: "isolated", cwd: "/workspace" };
	const files = new Map<string, string>();
	const commits: unknown[] = [];
	const fs = {
		stat: async () => null,
		createDirectory: vi.fn(),
		writeFile: async (path: string, content: string) => files.set(path, content),
		readFile: async (path: string) => ({ content: files.get(path) ?? "null" }),
		listFilesRecursive: async () => [...files.keys()].map((path) => ({
			name: path.split("/").at(-1), path, relPath: path.slice(session.cwd.length + 1),
		})),
	};
	const active = new Set<string>();
	const enable = (name: string) => active.add(name);
	const context = { session, host: { fs }, actions: { tools: { enable } } };
	type Handler = (input: typeof context & { event?: { prompt?: string }; trigger?: { input: object } }) => unknown;
	const registered = new Map<string, Handler>();
	type Registration = { id: string; name?: string; eventName?: string; handler: Handler };
	function register({ id, name, eventName, handler }: Registration) {
		const key = eventName ?? name ?? id;
		if (registered.has(key)) throw new Error(`Duplicate registration: ${key}`);
		registered.set(key, handler);
		return { dispose: () => registered.delete(key) };
	}
	const ctx = {
		plugin: { id: "tengen-ui-design" }, fs,
		agent: { registerHook: register, registerSystemPromptProvider: register, registerTool: register },
		conversation: { on: vi.fn() }, fileExplorer: { registerContextMenuAction: vi.fn() },
		ui: {
			registerActivityTab: vi.fn(), registerHeaderAction: vi.fn(), registerNewSessionContext: vi.fn(),
			registerGlobalSlot: vi.fn(), registerTurnCard: vi.fn(), registerCardRenderer: vi.fn(),
			registerWorkspaceView: vi.fn(), registerFilePreview: vi.fn(), setActivityTabVisible: vi.fn(), openActivityTab: vi.fn(),
		},
		// 模拟已安装的历史 runner。仅记录宿主命令的载荷，不触碰真实 Git 或用户目录。
		command: {
			async run(_file: string, [program, payload]: string[]) {
				if (program === "-p") return { exitCode: 0, stdout: "/isolated" };
				if (program === "-e") return { exitCode: 0, stdout: "yes" };
				commits.push(JSON.parse(payload));
				return { exitCode: 0, stdout: JSON.stringify({ ok: true, committed: true, commit: { sha: "test" } }) };
			},
		},
	} as unknown as PluginContext;
	const invoke = (key: string, input: Parameters<Handler>[0] = context) => {
		const handler = registered.get(key);
		if (!handler) throw new Error(`Missing registration: ${key}`);
		return handler(input);
	};
	// 禁用异步目录刷新，插件去激活负责清掉它的定时器。
	vi.useFakeTimers();
	try {
		await plugin.activate(ctx);
		await invoke("UserPromptSubmit", { ...context, event: { prompt: "制作海报" } });
		expect(await invoke("vetd-tool-gate")).toEqual(
			DESIGN_ONLY_TOOLS.map((toolName) => ({ type: "setToolEnabled", toolName, enabled: false })),
		);
		expect(await invoke("vetd-core-principles")).toEqual([]);
		const trigger = { input: { name: "cover", product: "poster" } };
		expect(await invoke("vetd_create", { ...context, trigger })).toMatchObject({ ok: true });
		expect(active).toEqual(new Set(DESIGN_ONLY_TOOLS));
		for (const name of DESIGN_ONLY_TOOLS) expect(registered.has(name)).toBe(true);
		expect(commits).toEqual([]);
		await invoke("Stop");
		expect(commits).toEqual([{ cmd: "commit", dir: "/workspace/cover.vetd", title: "制作海报", skipManifestOnly: true }]);
		expect(await invoke("vetd-core-principles")).toMatchObject([
			{
				type: "addBlock",
				block: { id: "plugin.tengen-ui-design.core-principles", content: expect.stringContaining("Core principles") },
			},
		]);
		await invoke("SessionEnd");
	} finally {
		await plugin.deactivate?.();
		vi.useRealTimers();
	}
});
