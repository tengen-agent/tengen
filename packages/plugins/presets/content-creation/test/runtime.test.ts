import { readFileSync } from "node:fs";
import type { PluginAgentToolRegistration, PluginContext } from "@tengen-agent/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import plugin from "../src/index";
import { ContentCreationPluginRuntime } from "../src/plugin/runtime";

function createPluginContext() {
	const mediaSubscriptionDispose = vi.fn();
	const setPromptAttachment = vi.fn();
	const context = {
		media: {
			listProviders: vi.fn(async () => []),
			onProvidersChanged: vi.fn(() => ({ dispose: mediaSubscriptionDispose })),
		},
		ui: {
			notify: vi.fn(),
			setActivityPanelWidth: vi.fn(),
			setPromptAttachment,
			registerShortcutScope: vi.fn(() => ({ dispose: vi.fn() })),
		},
		i18n: { t: (key: string) => key },
		network: {},
		jobs: {},
		fs: {},
		storage: {
			readFile: vi.fn(async () => null),
			writeFile: vi.fn(async () => ({ revision: "test", changedPaths: ["settings.json"] })),
		},
		secrets: { get: vi.fn(async () => undefined), set: vi.fn(async () => undefined) },
		artifacts: {},
		ai: {},
	} as unknown as PluginContext;
	return {
		context,
		mediaSubscriptionDispose,
		setPromptAttachment,
	};
}

describe("ContentCreationPluginRuntime", () => {
	it("按照原包 Skill 查找操作、检查项目、编辑再回读，过期修订不重复落盘或启动生成", async () => {
		const { context } = createPluginContext();
		const tools = new Map<string, PluginAgentToolRegistration>();
		const jobs: unknown[] = [];
		const versions: { path: string; content: string }[] = [];
		const subscriptions = new Set<() => void>();
		const cleanup = await plugin.activate({
			...context,
			agent: { registerTool: (tool: PluginAgentToolRegistration) => tools.set(tool.name ?? tool.id, tool) },
			media: {
				...context.media,
				submit: async (input: unknown) => jobs.push(input),
				onProvidersChanged(listener: () => void) {
					subscriptions.add(listener);
					return { dispose: () => subscriptions.delete(listener) };
				},
			},
			fs: {
				stat: async () => null,
				writeFile: async (path: string, content: string) => versions.push({ path, content }),
			},
			ui: {
				...context.ui,
				registerActivityTab: vi.fn(),
				registerWorkspaceView: vi.fn(),
				registerGlobalSlot: vi.fn(),
				openActivityTab: vi.fn(),
			},
		} as unknown as PluginContext);
		const call = async (name: string, input: object) => {
			const tool = tools.get(name);
			if (!tool) throw new Error(`Unregistered tool: ${name}`);
			const session = { id: "isolated", cwd: "/project" };
			return await tool.handler({ session, trigger: { input } } as Parameters<typeof tool.handler>[0]);
		};
		try {
			const manifest = JSON.parse(readFileSync(new URL("../plugin.json", import.meta.url), "utf8")) as {
				agent: { skillPaths: string[] };
			};
			const skillPath = `../${manifest.agent.skillPaths[0]}/operate-content-workflow/SKILL.md`;
			const skill = readFileSync(new URL(skillPath, import.meta.url), "utf8");
			const names = [...tools.keys()];
			expect(names).toEqual(["content_creation_search", "content_creation_execute"]);
			for (const name of names) expect(skill).toContain(`\`${name}\``);
			const search = await call("content_creation_search", { operations: ["inspect", "edit.add_node"] });
			expect(search).toMatchObject({ executeTool: "content_creation_execute", operations: [
				{ id: "inspect", executeOperation: "inspect", inputSchema: expect.any(Object) },
				{ id: "edit.add_node", executeOperation: "edit", inputPlacement: "input.operations[]" },
			] });
			const execute = (operation: string, input: object) => call("content_creation_execute", { operation, input });
			const project = await execute("inspect", { view: "project" }) as { revision: number };
			expect(project).toMatchObject({ revision: 0, nodes: [] });
			const edit = {
				expectedRevision: project.revision,
				operations: [{ type: "add_node", id: "idea", kind: "prompt", prompt: "Campaign" }],
			};
			expect(await execute("edit", edit)).toMatchObject({ ok: true, status: "applied", revision: 1, nodeCount: 1 });
			expect(await execute("edit", edit)).toMatchObject({ ok: false, error: expect.stringContaining("revision conflict") });
			expect(await execute("inspect", { view: "summary" })).toMatchObject({ revision: 1, counts: { nodes: 1, jobs: 0 } });
			expect(versions).toEqual([{ path: "/project/content-creation.json", content: expect.stringContaining("Campaign") }]);
			expect(jobs).toEqual([]);
			expect(subscriptions.size).toBe(1);
		} finally {
			if (typeof cleanup === "function") await cleanup();
			else cleanup?.dispose();
		}
		expect(subscriptions.size).toBe(0);
	});

	it("keeps overlapping hot-reload activations isolated when the previous one is disposed", async () => {
		const firstContext = createPluginContext();
		const secondContext = createPluginContext();
		const first = await ContentCreationPluginRuntime.create(firstContext.context);
		const second = await ContentCreationPluginRuntime.create(secondContext.context);
		const firstGeneration = first.generation;
		const secondGeneration = second.generation;
		second.runApprovals.request("new-activation-run");

		first.dispose();

		// The old mounted tree remains render-safe until React commits the replacement.
		expect(first.generation).toBe(firstGeneration);
		expect(second.generation).toBe(secondGeneration);
		expect(second.runApprovals.getSnapshot()).toEqual(["new-activation-run"]);
		expect(firstContext.mediaSubscriptionDispose).toHaveBeenCalledOnce();
		expect(secondContext.mediaSubscriptionDispose).not.toHaveBeenCalled();

		second.publishPromptAttachment(null);
		expect(secondContext.setPromptAttachment).toHaveBeenCalledWith(null);
		second.dispose();
	});
});
