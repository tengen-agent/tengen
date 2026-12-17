import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type {
	PluginContext,
	PluginDefinition,
	PluginMediaComposeRequest,
	PluginMediaProviderHandlerContext,
	PluginMediaProviderJob,
	PluginMediaProviderRegistration,
} from "@tengen-agent/plugin-sdk";
import AdmZip from "adm-zip";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { operationFixture } from "../../../../../packages/coding-agent/test/durable-backend/operation-host.js";
import { call, productSession } from "../../../../../packages/coding-agent/test/durable-backend/product-turn.js";
import type { InstalledPlugin, PluginManifest, PluginPermission } from "../../preload/api-types/plugins.js";
import { createDesktopPluginHookAdapterFactory } from "./coding-agent-hook-adapter.js";
import { pluginAgentContributionService } from "./plugin-catalog.js";
import { activate, connectRenderer, lifecycle, renderer, source } from "./test-support/durable-plugin-bridge.js";
import { preparePreset } from "./test-support/durable-preset.js";

const paths = vi.hoisted(() => {
	// 避免把深层安装暂存目录放进 Desktop 源码树，缩短 Windows 原生重命名路径。
	const root = process
		.getBuiltinModule("node:path")
		.resolve(import.meta.dirname, "../../../../..", `.m2-${crypto.randomUUID()}`);
	return { root, home: `${root}/home`, resources: `${root}/resources` };
});
vi.mock("../builtin-skills.js", () => ({ getBuiltinSkillPaths: () => [] }));
vi.mock(import("@tengen/action-rpc"), async (original) => ({
	...(await original()),
	getTengenHomePath: () => paths.home,
}));
vi.mock("electron", () => ({ app: { isPackaged: true }, webContents: { getAllWebContents: () => [] } }));
vi.mock("../abilities/ability-ledger.js", () => ({ recordAbilityInstall: vi.fn(), removeAbilityLedgerEntry: vi.fn() }));
vi.mock("../credentials/desktop-credential-vault.js", () => ({ getDesktopCredentialVault: () => ({}) }));
vi.mock("../logger.js", () => ({
	getAppLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

// 无窗口的 Renderer：不挂载会话侧栏、模型选择器或活动页视图。
vi.mock("../../renderer/domains/plugins/runtime/PluginModelPicker", () => ({ PluginModelPicker: () => null }));
vi.mock("@shared/app-shell/sidebar-state", () => ({ useSidebarState: vi.fn() }));
vi.mock("@domains/conversation/services/history-window-view", () => ({ placeholderTools: vi.fn() }));
vi.mock("@shared/store/atoms", async () => {
	const { atom } = await import("jotai");
	return {
		activeSessionAtom: atom(null),
		selectedModelAtom: atom(null),
		isStreamingAtom: atom(false),
		pluginConversationOverrideAtom: atom(null),
		pluginAgentToolLabelsAtom: atom({}),
	};
});
const originalResourcesPath = Object.getOwnPropertyDescriptor(process, "resourcesPath");
let release: (() => void) | undefined;
beforeAll(async () => {
	Object.defineProperty(process, "resourcesPath", { configurable: true, value: paths.resources });
	await mkdir(join(paths.resources, "system-plugins"), { recursive: true });
	await mkdir(paths.home, { recursive: true });
	// 不启动 UI 目录刷新的定时器。会话和桥接超时仍然使用 Node 的真实时钟。
	vi.stubGlobal("window", { setTimeout: () => 1, clearTimeout: vi.fn() });
	release = connectRenderer();
});
afterEach(() => {
	expect(lifecycle.list().map(({ id }) => id)).toEqual([]);
});
afterAll(async () => {
	try {
		release?.();
	} finally {
		vi.unstubAllGlobals();
		if (originalResourcesPath) Object.defineProperty(process, "resourcesPath", originalResourcesPath);
		else Reflect.deleteProperty(process, "resourcesPath");
		await rm(paths.root, { recursive: true, force: true });
	}
});

// 首次加载完整的 UI 模块图属于套件准备；只预载当前套件的原包，绝不预先注册或跨用例共享激活。
function usePreset(id: Parameters<typeof preparePreset>[0]) {
	let preset: Awaited<ReturnType<typeof preparePreset>>;
	beforeAll(async () => {
		preset = await preparePreset(id);
		// 保持 Vite 存活供真实 handler 动态加载，直到用例释放会话、卸载插件。
		return preset.close;
	});
	return (context: PluginContext) => preset.activate(context);
}

async function load(plugin: InstalledPlugin): Promise<PluginDefinition> {
	const { default: definition } = await import(pathToFileURL(join(plugin.rootPath, "dist/plugin.mjs")).href);
	if (!definition || typeof definition.activate !== "function") throw new Error("Plugin activation unavailable");
	return definition;
}

describe("tengen-ui-design", { concurrent: false }, () => {
	const activatePreset = usePreset("tengen-ui-design");
	it("设计原包的创建结果在同一 Turn 激活设计工具，Stop 用原始标题记录历史", async () => {
		const files = new Map<string, string>();
		const commits: unknown[] = [];
		const failures: unknown[] = [];
		const adapter = await createDesktopPluginHookAdapterFactory({
			scenario: "project",
			canInvoke: (id) => pluginAgentContributionService.canInvokeHook(id),
		})({
			cwd: paths.root,
			configLayers: [],
			onFailedRun: (run) => failures.push(run),
			onDiagnostic: (issue) => failures.push(issue),
		});
		if (!adapter) throw new Error("Desktop hooks unavailable");
		const cleanup = await activatePreset({
			fs: {
				stat: async () => null,
				createDirectory: vi.fn(),
				writeFile: async (path: string, content: string) => files.set(path, content),
				readFile: async (path: string) => ({ content: files.get(path) ?? "null" }),
				listFilesRecursive: async (cwd: string) =>
					[...files.keys()].map((path) => ({
						name: path.split("/").at(-1),
						path,
						relPath: path.slice(cwd.length + 1),
					})),
			},
			conversation: { on: vi.fn() },
			fileExplorer: { registerDecorationProvider: vi.fn(), registerContextMenuAction: vi.fn() },
			ui: {
				registerActivityTab: vi.fn(),
				registerHeaderAction: vi.fn(),
				registerNewSessionContext: vi.fn(),
				registerGlobalSlot: vi.fn(),
				registerTurnCard: vi.fn(),
				registerCardRenderer: vi.fn(),
				registerWorkspaceView: vi.fn(),
				registerFilePreview: vi.fn(),
				setActivityTabVisible: vi.fn(),
				openActivityTab: vi.fn(),
			},
			command: {
				async run(_file: string, [program, payload]: string[]) {
					if (program === "-p") return { exitCode: 0, stdout: "/isolated" };
					if (program === "-e") return { exitCode: 0, stdout: "yes" };
					commits.push(JSON.parse(payload));
					return {
						exitCode: 0,
						stdout: JSON.stringify({ ok: true, committed: true, commit: { sha: "fixture" } }),
					};
				},
			},
		} as unknown as PluginContext);
		try {
			const run = await productSession({
				scope: "project",
				pluginRuntime: source,
				hookAdapters: [adapter],
				replies: [call("vetd_create", "create", { name: "cover", product: "poster" }), "created", "follow-up"],
			});
			const first = { text: "制作海报", messageId: "poster" };
			await run.session.prompt(first);
			await run.session.prompt(first);
			expect(run.requests).toHaveLength(2);
			expect(run.requests[0].tools?.map((t) => t.name)).not.toContain("vetd_status");
			expect(run.requests[1].tools?.map((t) => t.name)).toContain("vetd_status");
			expect(run.requests[1].messages.at(-1)).toMatchObject({
				role: "toolResult",
				toolName: "vetd_create",
				isError: false,
			});
			expect(failures).toEqual([]);
			expect(commits).toMatchObject([{ cmd: "commit", title: first.text, skipManifestOnly: true }]);
			await run.session.prompt({ text: "检查当前画布" });
			expect(run.requests[2].systemPrompt).toContain("Core principles");
		} finally {
			await cleanup();
		}
	});
});

describe("image-gen", { concurrent: false }, () => {
	const activatePreset = usePreset("image-gen");
	it("原包 image-gen 经按需加载并提交一次；等待回执断开后重提不重复计费", async () => {
		const submitted: unknown[] = [];
		const panels: unknown[] = [];
		const job = { id: "pending-image", status: "running", domain: "media", operation: "generate", artifacts: [] };
		const cleanup = await activatePreset({
			ui: {
				registerInputAction: vi.fn(),
				registerCardRenderer: vi.fn(),
				registerActivityTab: vi.fn(),
				openActivityTab: (id: string) => panels.push(id),
			},
			storage: { readFile: async () => null },
			media: {
				listProviders: async () => [
					{
						id: "desktop-app:tengen",
						ownerId: "desktop-app",
						protocolVersion: 2,
						capabilities: [{ operation: "generate", kind: "image", modes: ["text-to-image"] }],
					},
				],
				submit: async (input: unknown) => {
					submitted.push(input);
					return job;
				},
			},
			jobs: {
				async wait() {
					throw new Error("lost receipt");
				},
			},
			official: { agent: { getImageGeneration: async () => ({}) } },
		} as unknown as PluginContext);
		try {
			const run = await productSession({
				scope: "project",
				pluginRuntime: source,
				progressive: true,
				replies: [
					call("tool_search", "search", { query: "select:generate_image" }),
					call("generate_image", "generate", { prompt: "a fox" }),
					"unable to confirm",
				],
			});
			const first = { text: "draw", messageId: "draw" };
			await run.session.prompt(first);
			const history = run.session.readHistory();
			const reopened = await run.reopen();
			expect(reopened.session.readHistory()).toEqual(history);
			await reopened.session.prompt(first);
			expect(run.requests).toHaveLength(3);
			expect(run.requests[0].tools?.map((t) => t.name)).not.toContain("generate_image");
			expect(run.requests[1].tools?.map((t) => t.name)).toContain("generate_image");
			expect(run.requests[2].messages.at(-1)).toMatchObject({
				role: "toolResult",
				toolName: "generate_image",
				isError: true,
			});
			expect(submitted).toMatchObject([{ mode: "text-to-image", prompt: "a fox" }]);
			expect(panels).toEqual([]);
		} finally {
			await cleanup();
		}
	});
});

describe("content-creation", { concurrent: false }, () => {
	const activatePreset = usePreset("content-creation");
	it("内容创作按已安装的 Skill 搜索、编辑、回读，旧版本不得重复写入", async () => {
		const writes: string[] = [];
		const cleanup = await activatePreset({
			media: { listProviders: async () => [], onProvidersChanged: () => ({ dispose() {} }) },
			fs: { stat: async () => null, writeFile: async (_path: string, content: string) => writes.push(content) },
			ui: {
				registerActivityTab: vi.fn(),
				registerWorkspaceView: vi.fn(),
				registerGlobalSlot: vi.fn(),
				openActivityTab: vi.fn(),
				registerShortcutScope: () => ({ dispose() {} }),
				setPromptAttachment: vi.fn(),
				notify: vi.fn(),
				setActivityPanelWidth: vi.fn(),
			},
			i18n: { t: (key: string) => key },
			storage: {
				readFile: async () => null,
				writeFile: async () => ({ revision: "fixture", changedPaths: ["settings.json"] }),
			},
			secrets: { get: async () => undefined },
		} as unknown as PluginContext);
		try {
			const skillRoot = source
				.readAgentPlugins()
				?.skillPathContributions?.find((item) => item.pluginId === "content-creation")?.paths[0];
			if (!skillRoot) throw new Error("Missing Skill contribution");
			const skill = await readFile(join(skillRoot, "operate-content-workflow", "SKILL.md"), "utf8");
			for (const name of ["content_creation_search", "content_creation_execute"])
				expect(skill).toContain(`\`${name}\``);
			const execute = (id: string, operation: string, input: object) =>
				call("content_creation_execute", id, { operation, input });
			const edit = {
				expectedRevision: 0,
				operations: [{ type: "add_node", id: "idea", kind: "prompt", prompt: "Campaign" }],
			};
			const run = await productSession({
				scope: "project",
				pluginRuntime: source,
				progressive: true,
				replies: [
					call("invoke_skill", "skill", { name: "operate-content-workflow", description: "操作内容画布" }),
					call("content_creation_search", "search", { operations: ["inspect", "edit.add_node"] }),
					execute("first", "edit", edit),
					execute("stale", "edit", edit),
					execute("read", "inspect", { view: "summary" }),
					"done",
				],
			});
			await run.session.prompt({ text: "添加一个内容节点" });
			expect(JSON.stringify(run.requests[1].messages.at(-1))).toContain("Operate a content workflow");
			expect(run.requests[0].tools?.map((t) => t.name)).not.toContain("content_creation_search");
			expect(run.requests[1].tools?.map((t) => t.name)).toContain("content_creation_search");
			expect(run.requests).toHaveLength(6);
			const replies = run.requests.slice(2).map((request) => JSON.stringify(request.messages.at(-1)));
			expect(replies[0]).toContain("edit.add_node");
			expect(replies[1]).toContain("applied");
			expect(replies[2]).toContain("revision conflict");
			expect(replies[3]).toContain("counts");
			expect(writes).toEqual([expect.stringContaining("Campaign")]);
		} finally {
			await cleanup();
		}
	});
});

describe("remotion-renderer", { concurrent: false }, () => {
	const activatePreset = usePreset("remotion-renderer");
	it("附件与按需加载 → 审批 → 原渲染插件后台等待 → Worker 强退 → 原作业只交付一次", async () => {
		let accepted!: () => void;
		let complete!: () => void;
		const submitted = new Promise<void>((resolve) => {
			accepted = resolve;
		});
		const finish = new Promise<void>((resolve) => {
			complete = resolve;
		});
		const jobs: string[] = [];
		const outputs: string[] = [];
		const cleanup = await activatePreset({
			fs: { stat: async () => ({ size: 1 }), writeFile: async () => {}, delete: async () => {} },
			ui: { registerActivityTab: vi.fn() },
			i18n: { t: (key: string) => key },
			media: {
				registerProvider: vi.fn(),
				listProviders: async () => [{ id: "remotion-renderer:local" }],
				async submit() {
					jobs.push("render-job");
					return { id: "render-job" };
				},
			},
			jobs: {
				async wait(job: { id: string }) {
					if (job.id !== "render-job") throw new Error("Unknown job");
					accepted();
					await finish;
					return { status: "succeeded", artifacts: [{ kind: "video" }] };
				},
			},
			artifacts: {
				async persist(_artifact: unknown, target: { path: string }) {
					outputs.push(target.path);
					return { ...target, sizeBytes: 12, mimeType: "video/mp4" };
				},
				release: async () => {},
			},
			fileExplorer: { refresh: async () => {}, reveal: async () => {} },
		} as unknown as PluginContext);
		let pending: Promise<string> | undefined;
		let lease: Awaited<ReturnType<typeof source.handlerLeaseProvider.bindForTurn>> | undefined;
		try {
			const config = source.readAgentPlugins();
			lease = await source.handlerLeaseProvider.bindForTurn(config, {
				sessionId: "operation-family",
				turnId: "pi:turn:1",
				signal: new AbortController().signal,
			});
			const tool = config?.toolContributions?.find((t) => t.name === "render_remotion_video");
			if (!tool?.activationId) throw new Error("Missing render contribution");
			const { run, effects, approvals, requests, queries } = await operationFixture({
				tool,
				async start(input, toolCallId, cwd) {
					// 物理端由仍持有原 Renderer 租约的宿主执行。等待 Job 受理后才答复 Worker。
					pending = source
						.invokeTool({
							pluginId: tool.pluginId,
							toolId: tool.id,
							toolName: tool.name,
							activationId: tool.activationId,
							handlerId: tool.handlerId,
							input,
							session: { id: "operation-family", cwd, scenario: "project" },
							model: { id: "offline", provider: "fake", api: "openai-responses", input: ["text"] },
							conversation: { messages: [], messageCount: 1 },
							runtime: { activeToolNames: [tool.name], availableToolNames: [tool.name], runIndex: 1 },
							trigger: { kind: "tool-call", toolCallId, timestamp: 1 },
						})
						.then(({ value, effects }) => {
							if (effects.length) throw new Error("Unexpected plugin effects");
							return JSON.stringify(value);
						});
					await Promise.race([
						submitted,
						pending.then(() => {
							throw new Error("Job not accepted");
						}),
					]);
				},
				async result() {
					if (!pending) throw new Error("No original job");
					complete();
					return pending;
				},
			});
			const first = await run("parked");
			expect(first.code, first.stdout).toBe(77);
			expect(jobs).toEqual(["render-job"]);
			expect(outputs).toEqual([]);
			expect(approvals).toEqual(effects);
			const again = await run("resume-parked", true);
			expect(again.code, `${again.stdout} ${again.stderr}`).toBe(0);
			expect(queries).toEqual([effects[0], effects[0]]);
			expect(again.stdout).toContain("Rendered Remotion composition");
			expect(again.stdout).toContain("Final answer");
			expect(again.stdout.match(/"toolCallId":"render-call"/g)).toHaveLength(1);
			expect(await requests()).toBe("request\nrequest\nrequest\n");
			expect(outputs).toEqual([expect.stringContaining("out/Intro.mp4")]);
			expect(jobs).toHaveLength(1);
			expect(effects).toHaveLength(1);
		} finally {
			complete();
			try {
				await pending;
			} finally {
				try {
					await lease?.release();
				} finally {
					await cleanup();
				}
			}
		}
	}, 20000);
	it("Remotion 原包向原作业发送取消并查询真实终态，重提不二次启动", async () => {
		let provider: PluginMediaProviderRegistration;
		let hash: string | undefined;
		let status = "running";
		const jobs: string[] = [];
		const calls: string[] = [];
		const published: unknown[] = [];
		const files = new Map<string, string>();
		const invocation = {
			invocationId: "compose",
			async uploadInput(id: string) {
				jobs.push(id);
				return { ok: true, body: { id: "render", status } };
			},
		} as unknown as PluginMediaProviderHandlerContext;
		const cleanup = await activatePreset({
			command: {
				async run(_file: string, [flag]: string[], options?: { env: Record<string, string> }) {
					hash = options?.env.REMOTION_ENGINE_HASH ?? hash;
					return { exitCode: 0, stdout: flag === "-p" ? "/isolated" : JSON.stringify({ hash, server: true }) };
				},
				spawn: async () => ({
					port: 41321,
					onExit: vi.fn(),
					status: async () => ({ running: true }),
					stop: vi.fn(),
				}),
			},
			network: {
				async request({ method, url }: { method?: string; url: string }) {
					if (url.endsWith("/health")) return { ok: true, body: { ok: true } };
					calls.push(`${method} ${new URL(url).pathname}`);
					if (method === "DELETE") status = "cancelled";
					return { ok: true, body: { id: "render", status } };
				},
			},
			ui: { registerActivityTab: vi.fn() },
			i18n: { t: (key: string) => key },
			fs: {
				stat: async () => ({ size: 1 }),
				writeFile: async (path: string, content: string) => files.set(path, content),
				delete: async (path: string) => files.delete(path),
			},
			artifacts: { persist: async (artifact: unknown) => published.push(artifact) },
			media: {
				registerProvider: (registration: PluginMediaProviderRegistration) => {
					provider = registration;
				},
				listProviders: async () => [{ id: `remotion-renderer:${provider.id}` }],
				async submit({ operation, inputs, output }: PluginMediaComposeRequest) {
					const [{ id, kind, mimeType, source }] = inputs;
					if (!id || source.type !== "workspace-file" || !files.has(source.path))
						throw new Error("Missing document");
					return provider.submit({ operation, inputs: [{ id, kind, mimeType }], output }, invocation);
				},
			},
			jobs: {
				async wait(job: PluginMediaProviderJob) {
					await provider.cancelJob?.(job.id, invocation);
					return provider.getJob?.(job.id, invocation);
				},
			},
		} as unknown as PluginContext);
		try {
			const run = await productSession({
				scope: "project",
				pluginRuntime: source,
				replies: [call("render_remotion_video", "render", { compositionId: "Intro" }), "cancelled"],
			});
			const first = { text: "render", messageId: "render" };
			await run.session.prompt(first);
			const reopened = await run.reopen();
			await reopened.session.prompt(first);
			expect(run.requests).toHaveLength(2);
			expect(JSON.stringify(run.requests[1].messages.at(-1))).toContain("Rendering was cancelled.");
			expect(jobs).toHaveLength(1);
			expect(calls).toEqual(["DELETE /jobs/render", "GET /jobs/render"]);
			expect(published).toEqual([]);
			expect(files.size).toBe(0);
		} finally {
			await cleanup();
		}
	});
});

it("从已安装插件加载工具，换代后执行新版，撤权及禁用后拒绝旧调用", { concurrent: false }, async () => {
	const id = "external-session";
	const permissions: PluginPermission[] = ["agent.tools.register", "agent.toolHandler.execute", "fs.write"];
	const install = (version: string) => {
		const manifest: PluginManifest = {
			id,
			name: id,
			version,
			pluginApiVersion: "^2.0.0",
			entry: "dist/mf-manifest.json",
			moduleFederation: { remoteName: "external_session", expose: "./plugin" },
			permissions,
		};
		const archive = new AdmZip();
		archive.addFile("plugin.json", Buffer.from(JSON.stringify(manifest)));
		archive.addFile(manifest.entry, Buffer.from("{}"));
		archive.addFile(
			"dist/plugin.mjs",
			Buffer.from(`export default {activate(ctx){
			ctx.agent.registerTool({id:"save",name:"external_save",description:"Save ${version}",parameters:{type:"object"},scope_use:["project"],
			async handler({host}){await host.fs.writeFile("note.txt","${version}");return {saved:"${version}"};}});
		}}`),
		);
		return lifecycle.installArchive(archive.toBuffer(), {
			source: "archive",
			enable: true,
			grantedPermissions: permissions,
		});
	};
	const writes: string[] = [];
	const context = {
		fs: {
			async writeFile(_: string, content: string) {
				writes.push(content);
				if (writes.length === 3) {
					// 物理写入完成、handler 尚未回执：旧调用不能借新权限交付。
					lifecycle.revokePermissions(id, ["agent.toolHandler.execute"]);
					lifecycle.grantPermissions(id, ["agent.toolHandler.execute"]);
				}
			},
		},
		conversation: {},
	} as unknown as PluginContext;
	const cleanups: (() => Promise<void>)[] = [];
	try {
		const initial = await install("1.0.0");
		cleanups.push(await activate(initial, await load(initial), context));
		const run = await productSession({
			scope: "project",
			pluginRuntime: source,
			replies: [
				call("external_save", "v1", {}),
				"original",
				call("external_save", "while-loading", {}),
				"unavailable",
				call("external_save", "v2", {}),
				"updated",
				"off",
				call("external_save", "retired", {}),
				"unconfirmed",
				"revoked",
			],
		});
		const first = { text: "save", messageId: "original" };
		expect(await run.session.prompt(first)).toMatchObject({ status: "completed" });
		expect(JSON.stringify(run.requests[1].messages.at(-1))).toContain("1.0.0");
		await run.session.prompt(first);
		expect(writes).toEqual(["1.0.0"]);
		renderer.markLoading();
		try {
			await run.session.prompt({ text: "while loading" });
			expect(run.requests[3].messages.at(-1)).toMatchObject({
				role: "toolResult",
				toolName: "external_save",
				isError: true,
			});
			expect(writes).toEqual(["1.0.0"]);
		} finally {
			renderer.markReady();
		}
		await install("2.0.0");
		const next = lifecycle.reload(id);
		cleanups.push(await activate(next, await load(next), context));
		await run.session.prompt({ text: "use updated version" });
		expect(JSON.stringify(run.requests[5].messages.at(-1))).toContain("2.0.0");
		lifecycle.setEnabled(id, false);
		await run.session.prompt({ text: "disabled" });
		expect(run.requests[6].tools?.map((t) => t.name)).not.toContain("external_save");
		lifecycle.setEnabled(id, true);
		const late = { text: "revoke during execution", messageId: "late" };
		await run.session.prompt(late);
		expect(run.requests[7].tools?.map((t) => t.name)).toContain("external_save");
		expect(run.requests[8].messages.at(-1)).toMatchObject({
			role: "toolResult",
			toolName: "external_save",
			isError: true,
		});
		await run.session.prompt(late);
		await run.session.prompt({ text: "revoked" });
		expect(run.requests[9].tools?.map((t) => t.name)).not.toContain("external_save");
		expect(writes).toEqual(["1.0.0", "2.0.0", "2.0.0"]);
	} finally {
		for (const cleanup of cleanups.reverse()) await cleanup();
		lifecycle.uninstall(id);
	}
});
