import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import type * as fsPromises from "node:fs/promises";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import AdmZip from "adm-zip";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { PluginManifest, PluginPermission } from "../../preload/api-types/plugins.js";

const paths = vi.hoisted(() => {
	const root = `${import.meta.dirname}/.plugin-activation-${crypto.randomUUID()}`;
	return { root, home: `${root}/home`, resources: `${root}/resources` };
});
vi.mock(import("node:fs"), async (original) => {
	const fs = await original();
	return { ...fs, renameSync: vi.fn(fs.renameSync) };
});
vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof fsPromises>();
	return { ...fs, cp: vi.fn(fs.cp), readFile: vi.fn(fs.readFile), mkdir: vi.fn(fs.mkdir) };
});
vi.mock("../builtin-skills.js", () => ({ getBuiltinSkillPaths: () => [] }));
vi.mock("@tengen/action-rpc", () => ({ getTengenHomePath: () => paths.home }));
vi.mock("electron", () => ({
	app: { isPackaged: true },
	webContents: { getAllWebContents: () => [] },
	dialog: { showMessageBox: async () => ({ response: 0 }) },
}));
vi.mock("../app-monitor/app-monitor-service.js", () => ({ recordAppMonitorEvent: vi.fn() }));
vi.mock("../window-manager.js", () => ({ getMainWindow: () => undefined, showMainWindow: vi.fn() }));
vi.mock("../i18n/index.js", () => ({ mainT: (key: string) => key }));
vi.mock("../abilities/ability-ledger.js", () => ({ recordAbilityInstall: vi.fn(), removeAbilityLedgerEntry: vi.fn() }));
vi.mock("../credentials/desktop-credential-vault.js", () => ({ getDesktopCredentialVault: () => ({}) }));
vi.mock("../logger.js", () => ({
	getAppLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { desktopPluginHookRegistry } from "./coding-agent-hook-registry.js";
import * as catalog from "./plugin-catalog.js";
import { PluginLifecycleService } from "./plugin-lifecycle-service.js";
import { createDesktopPluginPackageOpenService } from "./plugin-package-open.js";
import { getDesktopCodingAgentPluginRuntimeSource } from "./plugin-runtime-service.js";
import { PluginToolRendererHostLifecycle } from "./plugin-tool-renderer-host-lifecycle.js";
import { normalizeDynamicSystemPromptOperations } from "./system-prompt-operations.js";

const originalResourcesPath = Object.getOwnPropertyDescriptor(process, "resourcesPath");
beforeAll(async () => {
	Object.defineProperty(process, "resourcesPath", { configurable: true, value: paths.resources });
	await mkdir(join(paths.resources, "system-plugins"), { recursive: true });
	await mkdir(paths.home, { recursive: true });
});
afterAll(async () => {
	if (originalResourcesPath) Object.defineProperty(process, "resourcesPath", originalResourcesPath);
	else Reflect.deleteProperty(process, "resourcesPath");
	await rm(paths.root, { recursive: true, force: true });
});

const contributions = catalog.pluginAgentContributionService;
const lifecycle = new PluginLifecycleService(
	{ clear: vi.fn() },
	{
		listPlugins: catalog.listPlugins,
		installFromArchive: catalog.installPluginFromArchive,
		installFromPath: catalog.installPluginFromPath,
		installFromUrl: vi.fn(),
		grantPermissions: catalog.grantPluginPermissions,
		revokePermissions: catalog.revokePluginPermissions,
		grantCommands: catalog.grantPluginCommands,
		revokeCommands: catalog.revokePluginCommands,
		applySetup: catalog.applyPluginSetup,
		setEnabled: catalog.setPluginEnabled,
		reload: catalog.reloadPlugin,
		uninstall: catalog.uninstallPlugin,
		hardRevokeAgentHandlers: (id, reason, kinds) => contributions.hardRevokeHandlers(id, reason, kinds),
		stopDevWatch: vi.fn(),
		stopSpawns: vi.fn(),
		ensureCliProviders: vi.fn(),
		stopCliProviders: vi.fn(),
		stopServices: vi.fn(),
		destroyOffscreenSessions: vi.fn(),
		refreshRuntime: vi.fn(),
		recordEvent: vi.fn(),
		logInstallStarted: vi.fn(),
		logInstallFailed: vi.fn(),
	},
);
const permissions: PluginPermission[] = ["agent.tools.register", "agent.toolHandler.execute"];
function manifestFor(id: string, version: string, declared: PluginPermission[]): PluginManifest {
	return {
		id,
		name: "External tool",
		version,
		pluginApiVersion: "^2.0.0",
		entry: "dist/mf-manifest.json",
		moduleFederation: { remoteName: "external_tool", expose: "./plugin" },
		permissions: declared,
	};
}
function install(id: string, grantedPermissions?: PluginPermission[], version = "1.0.0") {
	const manifest = manifestFor(id, version, [...new Set([...permissions, ...(grantedPermissions ?? [])])]);
	return lifecycle.installArchive(packageBytes(manifest), { source: "archive", enable: true, grantedPermissions });
}
function packageBytes(manifest: PluginManifest) {
	const archive = new AdmZip();
	archive.addFile("plugin.json", Buffer.from(JSON.stringify(manifest)));
	archive.addFile(manifest.entry, Buffer.from("{}"));
	return archive.toBuffer();
}

function stage(id: string, activationId: string) {
	contributions.beginLoad(id, activationId);
	contributions.registerTool(id, {
		id: "lookup",
		name: "external_lookup",
		handlerId: "lookup-handler",
		activationId,
		description: "Lookup",
		parameters: { type: "object" },
		scope_use: ["project"],
	});
}
function activate(id: string, activationId: string) {
	stage(id, activationId);
	contributions.commitLoad(id, activationId);
	const config = contributions.buildRuntimeConfig();
	expect(config?.toolContributions).toContainEqual(expect.objectContaining({ pluginId: id, activationId }));
	return contributions.bindAgentHandlersForTurn(config);
}
function rejection(id: string, activationId: string) {
	return contributions.readHandlerInvocationRejection("tool", id, "lookup-handler", activationId);
}

it.each(["撤销再授予", "事后授予"])("三种 handler 的迟到效果不能使用%s的工具控制权限", async (mode) => {
	const id = "effect-generation";
	const activationId = "first";
	const effect = { type: "setToolEnabled", toolName: "lookup", enabled: false };
	await install(id, [
		...permissions,
		"agent.tools.control",
		"agent.systemPrompt.write",
		"agent.continuation.register",
	]);
	if (mode === "事后授予") lifecycle.revokePermissions(id, ["agent.tools.control"]);
	stage(id, activationId);
	contributions.registerSystemPrompt(id, { id: "prompt", handlerId: "prompt", activationId });
	contributions.registerContinuation(id, { id: "next", handlerId: "next", activationId });
	contributions.commitLoad(id, activationId);
	const runtime = getDesktopCodingAgentPluginRuntimeSource();
	const lease = contributions.bindAgentHandlersForTurn(contributions.buildRuntimeConfig());
	const request = {
		pluginId: id,
		activationId,
		session: { id: "conversation", cwd: paths.root, scenario: "project" },
		model: { provider: "test", id: "offline", api: "offline", input: ["text"] },
		conversation: { messages: [], messageCount: 0 },
		runtime: { activeToolNames: [], availableToolNames: [], runIndex: 0 },
	};
	// 与 IPC 的回执归一化相同：收到回执时先按最新授权检查，不能以此替代调用期上限。
	const receive = async () => {
		await Promise.resolve();
		const plugin = lifecycle.list().find((item) => item.id === id);
		if (!plugin) throw new Error("Missing plugin");
		return normalizeDynamicSystemPromptOperations(plugin, [effect]);
	};
	runtime.setToolInvoker(async ({ input }) => ({ value: "ok", effects: input === "plain" ? [] : await receive() }));
	runtime.setContinuationInvoker(async () => ({ value: null, effects: await receive() }));
	runtime.setSystemPromptInvoker(receive);
	const tool = (input: string) =>
		runtime.invokeTool({
			...request,
			toolId: "lookup",
			toolName: "external_lookup",
			handlerId: "lookup-handler",
			input,
			trigger: { kind: "tool-call", timestamp: 1, toolCallId: input },
		});
	const invoke = () =>
		Promise.allSettled([
			tool("effect"),
			runtime.invokeContinuation({
				...request,
				providerId: "next",
				handlerId: "next",
				trigger: { kind: "continuation", timestamp: 1 },
			}),
			runtime.invokeSystemPrompt({
				...request,
				providerId: "prompt",
				handlerId: "prompt",
				trigger: { kind: "agent-run", timestamp: 1 },
			}),
		]);
	try {
		const receipts = invoke();
		const plain = tool("plain");
		if (mode === "撤销再授予") lifecycle.revokePermissions(id, ["agent.tools.control"]);
		lifecycle.grantPermissions(id, ["agent.tools.control"]);
		expect(rejection(id, activationId)).toBeUndefined();
		await expect(plain).resolves.toEqual({ value: "ok", effects: [] });
		const refused = {
			status: "rejected",
			reason: { message: `Plugin ${id} cannot change runtime tool availability` },
		};
		expect(await receipts).toMatchObject([refused, refused, refused]);
		const ordinary = invoke();
		lifecycle.reload(id);
		expect(await ordinary).toMatchObject([
			{ status: "fulfilled", value: { value: "ok", effects: [effect] } },
			{ status: "fulfilled", value: { value: null, effects: [effect] } },
			{ status: "fulfilled", value: [effect] },
		]);
	} finally {
		runtime.setToolInvoker(undefined);
		runtime.setContinuationInvoker(undefined);
		runtime.setSystemPromptInvoker(undefined);
		await lease.release();
		lifecycle.uninstall(id);
	}
});

it.each([
	{ right: "agent.systemPrompt.write", effect: { type: "removeBlock", blockId: "plugin.effect-permissions.own" } },
	{ right: "agent.systemPrompt.fullControl", effect: { type: "removeBlock", blockId: "core.prompt" } },
	{ right: "agent.continuation.register", effect: { type: "requestContinuation", result: { text: "next" } } },
] as const)("工具调用的 $right 在设置中撤销并恢复后，旧 effects 不得复用", async ({ right, effect }) => {
	const id = "effect-permissions";
	await install(id, [...permissions, right]);
	const runtime = getDesktopCodingAgentPluginRuntimeSource();
	const lease = activate(id, "effects");
	runtime.setToolInvoker(async () => {
		await Promise.resolve();
		const plugin = lifecycle.list().find((item) => item.id === id);
		if (!plugin) throw new Error("Missing plugin");
		return { value: "ok", effects: normalizeDynamicSystemPromptOperations(plugin, [effect]) };
	});
	const invoke = () =>
		runtime.invokeTool({
			pluginId: id,
			activationId: "effects",
			toolId: "lookup",
			toolName: "external_lookup",
			handlerId: "lookup-handler",
			input: {},
			trigger: { kind: "tool-call", timestamp: 1, toolCallId: "effect" },
			session: { id: "conversation", cwd: paths.root, scenario: "project" },
			model: { provider: "test", id: "offline", api: "offline", input: ["text"] },
			conversation: { messages: [], messageCount: 0 },
			runtime: { activeToolNames: [], availableToolNames: [], runIndex: 0 },
		});
	try {
		const late = invoke();
		lifecycle.applySetup(id, { enabled: true, grantedPermissions: permissions, grantedCommands: [] });
		lifecycle.grantPermissions(id, [right]);
		await expect(late).rejects.toThrow(/cannot/);
		await expect(invoke()).resolves.toMatchObject({ value: "ok", effects: [effect] });
	} finally {
		runtime.setToolInvoker(undefined);
		await lease.release();
		lifecycle.uninstall(id);
	}
});

it("系统插件卸载被拒绝时保留原激活与已取得的租约", async () => {
	const id = "system-demo";
	const root = join(paths.resources, "system-plugins", id);
	const manifest = manifestFor(id, "1.0.0", permissions);
	await mkdir(join(root, "dist"), { recursive: true });
	await writeFile(join(root, "plugin.json"), JSON.stringify(manifest));
	await writeFile(join(root, manifest.entry), "{}");
	catalog.discoverSystemPlugins(true);
	const lease = activate(id, "system");
	try {
		expect(() => lifecycle.uninstall(id)).toThrow("Cannot uninstall a system plugin");
		expect(rejection(id, "system")).toBeUndefined();
		expect(contributions.buildRuntimeConfig()?.toolContributions).toMatchObject([
			{ pluginId: id, activationId: "system" },
		]);
	} finally {
		await lease.release();
		contributions.clear(id);
		await rm(root, { recursive: true, force: true });
		catalog.discoverSystemPlugins(true);
	}
});

it.each([false, true])("复制归档期间发生的撤权优先于旧授权和升级选项（显式授权：%s）", async (explicit) => {
	const id = "copy-grants";
	await install(id, permissions);
	const original = vi.mocked(cp).getMockImplementation();
	if (!original) throw new Error("Missing real copy");
	vi.mocked(cp).mockImplementationOnce(async (...args) => {
		await original(...args);
		lifecycle.revokePermissions(id, ["agent.toolHandler.execute"]);
	});
	try {
		const updated = await install(id, explicit ? permissions : undefined, "2.0.0");
		expect(updated.grantedPermissions).toEqual(["agent.tools.register"]);
		expect(lifecycle.reload(id).grantedPermissions).toEqual(["agent.tools.register"]);
	} finally {
		lifecycle.uninstall(id);
	}
});

it.each([
	{ grants: [], expected: permissions },
	{ grants: ["agent.tools.register"], expected: ["agent.tools.register"] },
] satisfies { grants: PluginPermission[]; expected: PluginPermission[] }[])(
	"官方来源首装时空列表取默认授权，非空只授予指定子集：$grants",
	async ({ grants, expected }) => {
		const id = "official-first-install";
		const path = join(paths.root, `${id}.tengenpkg`);
		await writeFile(path, packageBytes(manifestFor(id, "1.0.0", permissions)));
		try {
			const plugin = await lifecycle.installOfficialPath(path, { grantedPermissions: grants, enable: false });
			expect(plugin).toMatchObject({ enabled: false, grantedPermissions: expected });
			expect(lifecycle.reload(id)).toMatchObject({ enabled: false, grantedPermissions: expected });
		} finally {
			lifecycle.uninstall(id);
		}
	},
);

it.each(["打开安装包", "官方来源"])("%s 首装默认授权，升级不得补回复制期间或写盘后被撤销的权限", async (source) => {
	const id = "upgrade-grants";
	const open = createDesktopPluginPackageOpenService();
	open.markReady();
	const installVersion = async (version: string) => {
		const path = join(paths.root, `${id}-${version}.tengenpkg`);
		const manifest = { ...manifestFor(id, version, permissions), commands: ["demo.run"] };
		await writeFile(path, packageBytes(manifest));
		if (source === "官方来源") await lifecycle.installOfficialPath(path);
		else {
			expect(open.enqueue(path)).toBe(true);
			await open.waitForIdle();
		}
		const installed = lifecycle.list().find((item) => item.id === id);
		expect(installed).toMatchObject({ activeVersion: version, enabled: true });
		return installed;
	};
	try {
		expect(await installVersion("1.0.0")).toMatchObject({
			grantedPermissions: permissions,
			grantedCommandNames: source === "打开安装包" ? ["demo.run"] : [],
		});
		if (source === "打开安装包") lifecycle.revokeCommands(id, ["demo.run"]);
		const original = vi.mocked(cp).getMockImplementation();
		if (!original) throw new Error("Missing real copy");
		vi.mocked(cp).mockImplementationOnce(async (...args) => {
			await original(...args);
			lifecycle.revokePermissions(id, ["agent.toolHandler.execute"]);
		});
		expect.soft((await installVersion("2.0.0"))?.grantedPermissions).toEqual(["agent.tools.register"]);
		// 插件变更广播发生在安装回执之前，订阅者也可能同步撤权。
		const stop = catalog.onPluginsChanged(() => {
			stop();
			lifecycle.revokePermissions(id, ["agent.tools.register"]);
		});
		try {
			expect.soft((await installVersion("3.0.0"))?.grantedPermissions).toEqual([]);
		} finally {
			stop();
		}
		expect(lifecycle.reload(id)).toMatchObject({ grantedPermissions: [], grantedCommandNames: [] });
	} finally {
		lifecycle.uninstall(id);
	}
});

// 阻塞一次真实文件系统调用的返回，不依赖计时器或模拟注册表。
function holdInstall(phase: "readFile" | "extract" | "copy") {
	let resume!: () => void;
	let entered!: () => void;
	const paused = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const release = new Promise<void>((resolve) => {
		resume = resolve;
	});
	const hold = async () => {
		entered();
		await release;
	};
	if (phase === "readFile") {
		const original = vi.mocked(readFile).getMockImplementation();
		if (!original) throw new Error("Missing real read");
		vi.mocked(readFile).mockImplementationOnce(async (...args) => {
			const result = await original(...args);
			await hold();
			return result;
		});
	} else if (phase === "extract") {
		const original = vi.mocked(mkdir).getMockImplementation();
		if (!original) throw new Error("Missing real mkdir");
		vi.mocked(mkdir).mockImplementationOnce(async (...args) => {
			const result = await original(...args);
			await hold();
			return result;
		});
	} else {
		const original = vi.mocked(cp).getMockImplementation();
		if (!original) throw new Error("Missing real copy");
		vi.mocked(cp).mockImplementationOnce(async (...args) => {
			await hold();
			await original(...args);
		});
	}
	return { paused, resume };
}

it.each(["readFile", "extract", "copy"] as const)("%s 暂停时撤销旧授权不影响显式授予新权限", async (phase) => {
	const id = "early-grants";
	const path = join(paths.root, `${id}.tengenpkg`);
	const grantedPermissions: PluginPermission[] = [...permissions, "agent.tools.control"];
	const bytes = packageBytes(manifestFor(id, "2.0.0", grantedPermissions));
	await writeFile(path, bytes);
	await install(id, permissions);
	const gate = holdInstall(phase);
	const pending =
		phase === "extract"
			? lifecycle.installArchive(bytes, { grantedPermissions })
			: lifecycle.installOfficialPath(path, { grantedPermissions });
	try {
		await gate.paused;
		lifecycle.revokePermissions(id, ["agent.toolHandler.execute"]);
		gate.resume();
		const expected = ["agent.tools.register", "agent.tools.control"];
		expect((await pending).grantedPermissions).toEqual(expected);
		expect(lifecycle.reload(id).grantedPermissions).toEqual(expected);
	} finally {
		gate.resume();
		await Promise.allSettled([pending]);
		lifecycle.uninstall(id);
	}
});

it.each(["readFile", "extract", "copy"] as const)(
	"%s 期间同 ID 同版本被替换，旧安装不得覆盖新授权或新包文件",
	async (phase) => {
		const id = "early-replace";
		const path = join(paths.root, `${id}.tengenpkg`);
		const bytes = packageBytes({ ...manifestFor(id, "1.0.0", permissions), name: "Stale" });
		await writeFile(path, bytes);
		await install(id, permissions);
		const gate = holdInstall(phase);
		const pending =
			phase === "extract"
				? lifecycle.installArchive(bytes, { grantedPermissions: permissions })
				: lifecycle.installOfficialPath(path, { grantedPermissions: permissions });
		try {
			await gate.paused;
			await install(id, ["agent.tools.register"]);
			gate.resume();
			await expect.soft(pending).rejects.toThrow(/installation changed/);
			expect(lifecycle.reload(id)).toMatchObject({
				name: "External tool",
				grantedPermissions: ["agent.tools.register"],
			});
		} finally {
			gate.resume();
			await Promise.allSettled([pending]);
			lifecycle.uninstall(id);
		}
	},
);

it.each([false, true])("readFile 暂停期间卸载，旧请求不能变成首装（原有登记：%s）", async (installed) => {
	const id = "early-uninstall";
	const path = join(paths.root, `${id}.tengenpkg`);
	await writeFile(path, packageBytes(manifestFor(id, "2.0.0", permissions)));
	if (installed) await install(id, permissions);
	const gate = holdInstall("readFile");
	const pending = lifecycle.installOfficialPath(path, { grantedPermissions: permissions });
	await gate.paused;
	if (!installed) await install(id, permissions);
	lifecycle.uninstall(id);
	gate.resume();
	try {
		await expect(pending).rejects.toThrow(/installation changed/);
		expect(lifecycle.list().map((plugin) => plugin.id)).not.toContain(id);
	} finally {
		lifecycle.uninstall(id);
	}
});

it("打开安装包首次 readFile 暂停时卸载，不把随后确认当成新的首装", async () => {
	const id = "inspect-uninstall";
	const path = join(paths.root, `${id}.tengenpkg`);
	await writeFile(path, packageBytes(manifestFor(id, "2.0.0", permissions)));
	await install(id, permissions);
	const open = createDesktopPluginPackageOpenService();
	open.markReady();
	const gate = holdInstall("readFile");
	expect(open.enqueue(path)).toBe(true);
	await gate.paused;
	lifecycle.uninstall(id);
	gate.resume();
	try {
		await open.waitForIdle();
		expect(lifecycle.list().map((plugin) => plugin.id)).not.toContain(id);
	} finally {
		lifecycle.uninstall(id);
	}
});

it("归档来源参数不得将发布目录指向系统插件", async () => {
	const id = "invalid-source";
	const target = join(paths.resources, "system-plugins", id);
	try {
		const options = { enable: true };
		Reflect.set(options, "source", "system");
		await expect(
			lifecycle.installArchive(packageBytes(manifestFor(id, "1.0.0", permissions)), options),
		).rejects.toThrow(/source/);
		expect(existsSync(target)).toBe(false);
	} finally {
		await rm(target, { recursive: true, force: true });
		catalog.uninstallPlugin(id);
	}
});

it("发布与回滚均失败时保留唯一旧包并报告备份位置，不删除未替入的目标", async () => {
	const id = "failed-rollback";
	const first = await install(id, permissions);
	const original = vi.mocked(renameSync).getMockImplementation();
	if (!original) throw new Error("Missing real rename");
	let backup = "";
	vi.mocked(renameSync)
		.mockImplementationOnce((from, to) => {
			original(from, to);
			backup = String(to);
		})
		.mockImplementationOnce((_from, to) => {
			mkdirSync(String(to), { recursive: true });
			writeFileSync(join(String(to), "other-owner"), "preserved");
			throw new Error("publication failed");
		})
		.mockImplementationOnce(() => {
			throw new Error("rollback failed");
		});
	try {
		const failure = await install(id, ["agent.tools.register"]).catch((error: unknown) => error);
		expect.soft(failure).toBeInstanceOf(AggregateError);
		expect.soft(failure).toMatchObject({ message: expect.stringContaining(backup) });
		expect.soft(existsSync(join(first.rootPath, "other-owner"))).toBe(true);
		expect(JSON.parse(await readFile(join(backup, "plugin.json"), "utf8"))).toMatchObject({ id, version: "1.0.0" });
	} finally {
		vi.mocked(renameSync).mockReset();
		lifecycle.uninstall(id);
	}
});

it("复制期间被卸载的插件不能凭旧升级动作恢复授权", async () => {
	const id = "copy-uninstall";
	await install(id, permissions);
	const original = vi.mocked(cp).getMockImplementation();
	if (!original) throw new Error("Missing real copy");
	vi.mocked(cp).mockImplementationOnce(async (...args) => {
		await original(...args);
		lifecycle.uninstall(id);
	});
	await expect(install(id, permissions, "2.0.0")).rejects.toThrow(/changed during copy/);
	expect(lifecycle.list().map((item) => item.id)).not.toContain(id);
});

it("外部插件拒绝授权时无可用工具，重载时拒绝旧文档调用，撤销后重新授权不恢复旧租约", async () => {
	const id = "external-reload";
	const installed = await install(id);
	expect(installed.grantedPermissions).toEqual([]);
	expect(() => stage(id, "denied")).toThrow("Plugin permission denied: agent.tools.register");
	lifecycle.grantPermissions(id, ["agent.tools.register"]);
	stage(id, "registration-only");
	contributions.commitLoad(id, "registration-only");
	expect(contributions.buildRuntimeConfig()?.toolContributions).toBeUndefined();
	lifecycle.grantPermissions(id, ["agent.toolHandler.execute"]);
	const first = activate(id, "first");
	const renderer = new PluginToolRendererHostLifecycle();
	renderer.markReady();
	const failures: string[] = [];
	const inFlight = renderer.acquire((error) => failures.push(error.message));
	expect(inFlight.ok).toBe(true);
	lifecycle.reload(id);
	expect(rejection(id, "first")).toBeUndefined();
	renderer.markLoading();
	expect(failures).toEqual([expect.stringContaining("loading")]);
	expect(renderer.acquire(vi.fn())).toMatchObject({ ok: false });
	await first.release();
	const second = activate(id, "second");
	renderer.markReady();
	contributions.clear(id, "first");
	expect(rejection(id, "first")).toMatch(/active Turn lease/);
	expect(rejection(id, "second")).toBeUndefined();
	stage(id, "before-revocation");
	lifecycle.revokePermissions(id, ["agent.toolHandler.execute"]);
	expect(contributions.buildRuntimeConfig()?.toolContributions).toBeUndefined();
	lifecycle.grantPermissions(id, ["agent.toolHandler.execute"]);
	expect.soft(contributions.buildRuntimeConfig()?.toolContributions).toBeUndefined();
	expect.soft(() => contributions.commitLoad(id, "before-revocation")).toThrow(/stale/);
	const third = activate(id, "third");
	expect(rejection(id, "second")).toMatch(/revoked/);
	expect(rejection(id, "third")).toBeUndefined();
	await second.release();
	await third.release();
	renderer.dispose();
	lifecycle.uninstall(id);
});

it("批量设置仅移除执行权限，旧 handler 的迟到回执在重新授权后仍被拒绝", async () => {
	const id = "external-setup";
	await install(id, permissions);
	const lease = activate(id, "first");
	try {
		expect(rejection(id, "first")).toBeUndefined();
		// 设置与授权均同步落盘，让在途回执在这两步完成后的微任务中到达。
		const late = Promise.resolve().then(() => rejection(id, "first"));
		lifecycle.applySetup(id, { enabled: true, grantedPermissions: ["agent.tools.register"], grantedCommands: [] });
		lifecycle.grantPermissions(id, ["agent.toolHandler.execute"]);
		await expect(late).resolves.toMatch(/revoked/);
	} finally {
		await lease.release();
		lifecycle.uninstall(id);
	}
});

it("升级时收窄授权，旧回执不能借同名插件的下一次授权成功", async () => {
	const id = "external-upgrade";
	await install(id, permissions);
	const lease = activate(id, "first");
	try {
		const updated = await install(id, ["agent.tools.register"], "2.0.0");
		expect(updated.grantedPermissions).toEqual(["agent.tools.register"]);
		lifecycle.grantPermissions(id, ["agent.toolHandler.execute"]);
		expect(rejection(id, "first")).toMatch(/revoked/);
	} finally {
		await lease.release();
		lifecycle.uninstall(id);
	}
});

it("重载从原清单移除执行权限时，正在等待回执的旧租约随之失效", async () => {
	const id = "external-reload-permissions";
	const installed = await install(id, permissions);
	const lease = activate(id, "first");
	try {
		const path = join(installed.rootPath, "plugin.json");
		const manifest = manifestFor(id, installed.version, ["agent.tools.register"]);
		await writeFile(path, JSON.stringify(manifest));
		expect(lifecycle.reload(id).grantedPermissions).toEqual(["agent.tools.register"]);
		expect(rejection(id, "first")).toMatch(/revoked/);
	} finally {
		await lease.release();
		lifecycle.uninstall(id);
	}
});

it("撤销工具权限只影响该类处理器，Hook、Prompt 和续跑按各自授权释放", async () => {
	const id = "external-mixed";
	const other: PluginPermission[] = [
		"agent.hooks.register",
		"agent.hookHandler.execute",
		"agent.systemPrompt.write",
		"agent.continuation.register",
	];
	await install(id, [...permissions, ...other]);
	const activationId = "mixed";
	stage(id, activationId);
	contributions.registerHook(id, {
		id: "pre",
		handlerId: "hook",
		eventName: "PreToolUse",
		scope_use: ["project"],
		activationId,
	});
	contributions.registerSystemPrompt(id, { id: "prompt", handlerId: "prompt", activationId });
	contributions.registerContinuation(id, { id: "next", handlerId: "next", activationId });
	contributions.commitLoad(id, activationId);
	const lease = contributions.bindAgentHandlersForTurn(contributions.buildRuntimeConfig());
	const hooks = desktopPluginHookRegistry.acquireSnapshot((hook) => hook.pluginId === id);
	try {
		lifecycle.applySetup(id, { enabled: true, grantedPermissions: other, grantedCommands: [] });
		expect(rejection(id, activationId)).toMatch(/revoked/);
		expect(contributions.readHookInvocationRejection(id, "hook", activationId)).toBeUndefined();
		expect(contributions.readHandlerInvocationRejection("system-prompt", id, "prompt", activationId)).toBeUndefined();
		expect(contributions.readHandlerInvocationRejection("continuation", id, "next", activationId)).toBeUndefined();
		lifecycle.applySetup(id, { enabled: true, grantedPermissions: [], grantedCommands: [] });
		lifecycle.grantPermissions(id, other);
		expect(contributions.readHookInvocationRejection(id, "hook", activationId)).toMatch(/revoked/);
		expect(contributions.readHandlerInvocationRejection("system-prompt", id, "prompt", activationId)).toMatch(
			/revoked/,
		);
		expect(contributions.readHandlerInvocationRejection("continuation", id, "next", activationId)).toMatch(/revoked/);
		expect(contributions.buildRuntimeConfig()).toBeUndefined();
		expect(desktopPluginHookRegistry.count(id)).toBe(0);
	} finally {
		hooks.release();
		await lease.release();
		lifecycle.uninstall(id);
	}
});

it("卸载后同 ID 重装不恢复已发布或待提交的旧 handler", async () => {
	const id = "external-reinstall";
	const installed = await install(id, permissions);
	const lease = activate(id, "first");
	try {
		stage(id, "pending");
		lifecycle.uninstall(id);
		expect(existsSync(installed.rootPath)).toBe(false);
		expect(contributions.readAvailablePluginIds()).not.toContain(id);
		expect(rejection(id, "first")).toMatch(/uninstalled/);
		expect((await install(id)).grantedPermissions).toEqual([]);
		lifecycle.grantPermissions(id, permissions);
		expect.soft(contributions.buildRuntimeConfig()?.toolContributions).toBeUndefined();
		expect(() => contributions.commitLoad(id, "pending")).toThrow(/stale/);
		const fresh = activate(id, "fresh");
		expect(rejection(id, "first")).toMatch(/uninstalled/);
		expect(rejection(id, "fresh")).toBeUndefined();
		await fresh.release();
	} finally {
		await lease.release();
		lifecycle.uninstall(id);
	}
});
