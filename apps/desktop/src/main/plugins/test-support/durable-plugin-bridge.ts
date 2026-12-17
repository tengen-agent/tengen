import type { PluginContext, PluginDefinition } from "@tengen-agent/plugin-sdk";
import type {
	DesktopPluginsApi,
	InstalledPlugin,
	PluginAgentHookInvocationRequest,
	PluginAgentToolInvocationRequest,
	PluginSystemPromptInvocationRequest,
} from "../../../preload/api-types/plugins.js";
import { createPluginAgentApi } from "../../../renderer/domains/plugins/runtime/plugin-agent-context.js";
import { installPluginHostBridge } from "../../../renderer/domains/plugins/runtime/plugin-host-bridge.js";
import { setDesktopPluginHookInvoker } from "../coding-agent-hook-invocation.js";
import * as catalog from "../plugin-catalog.js";
import { PluginLifecycleService } from "../plugin-lifecycle-service.js";
import { getDesktopCodingAgentPluginRuntimeSource, refreshAgentPlugins } from "../plugin-runtime-service.js";
import { PluginToolRendererHostLifecycle } from "../plugin-tool-renderer-host-lifecycle.js";
import {
	filterSystemPromptInvocationForPlugin,
	normalizeDynamicSystemPromptOperations,
} from "../system-prompt-operations.js";

const contributions = catalog.pluginAgentContributionService;
export const renderer = new PluginToolRendererHostLifecycle();
export const source = getDesktopCodingAgentPluginRuntimeSource();
const noop = () => {};
export const lifecycle = new PluginLifecycleService(
	{ clear: noop },
	{
		listPlugins: catalog.listPlugins,
		installFromArchive: catalog.installPluginFromArchive,
		installFromPath: catalog.installPluginFromPath,
		installFromUrl: async () => {
			throw new Error("Offline only");
		},
		grantPermissions: catalog.grantPluginPermissions,
		revokePermissions: catalog.revokePluginPermissions,
		grantCommands: catalog.grantPluginCommands,
		revokeCommands: catalog.revokePluginCommands,
		applySetup: catalog.applyPluginSetup,
		setEnabled: catalog.setPluginEnabled,
		reload: catalog.reloadPlugin,
		uninstall: catalog.uninstallPlugin,
		hardRevokeAgentHandlers: (...args) => contributions.hardRevokeHandlers(...args),
		refreshRuntime: () => {
			refreshAgentPlugins();
		},
		stopDevWatch: noop,
		stopSpawns: noop,
		ensureCliProviders: noop,
		stopCliProviders: noop,
		stopServices: noop,
		destroyOffscreenSessions: noop,
		recordEvent: noop,
		logInstallStarted: noop,
		logInstallFailed: noop,
	},
);

function channel<T extends { requestId: string; pluginId: string; handlerId: string; activationId?: string }>(
	kind: "tool" | "hook" | "system-prompt",
) {
	let receive: (request: T) => void;
	const pending = new Map<string, (value: unknown) => void>();
	function current(request: T) {
		const { pluginId, handlerId, activationId } = request;
		const denied =
			kind === "hook"
				? contributions.readHookInvocationRejection(pluginId, handlerId, activationId)
				: contributions.readHandlerInvocationRejection(kind, pluginId, handlerId, activationId);
		const plugin = catalog.listPlugins().find((p) => p.id === pluginId);
		if (!plugin || denied) throw new Error(denied ?? "Plugin unavailable");
		return plugin;
	}
	return {
		on(listener: typeof receive) {
			receive = listener;
			return noop;
		},
		async respond(id: string, value: unknown) {
			pending.get(id)?.(structuredClone(value));
		},
		async invoke(input: Omit<T, "requestId">, signal?: AbortSignal) {
			const requestId = crypto.randomUUID();
			const request = structuredClone({ ...input, requestId }) as T;
			current(request);
			let free: (() => void) | undefined;
			const result = await new Promise<unknown>((resolve, reject) => {
				signal?.throwIfAborted();
				const lease = kind === "tool" ? renderer.acquire(reject) : undefined;
				if (lease && !lease.ok) return reject(lease.error);
				const abort = () => reject(signal?.reason);
				free = () => {
					signal?.removeEventListener("abort", abort);
					lease?.release();
					pending.delete(requestId);
				};
				signal?.addEventListener("abort", abort, { once: true });
				pending.set(requestId, resolve);
				receive(request);
			}).finally(() => free?.());
			const plugin = current(request);
			if (!result || typeof result !== "object" || !("value" in result))
				throw new Error(
					result && typeof result === "object" && "error" in result
						? String(result.error)
						: "Invalid plugin result",
				);
			const effects = kind === "system-prompt" ? result.value : "effects" in result ? result.effects : [];
			return { value: result.value, effects: normalizeDynamicSystemPromptOperations(plugin, effects) };
		},
	};
}

/** 注册、派发、权限、handler 释放和 effects 使用原宿主实现；只替代跨窗口传输。 */
export function connectRenderer() {
	const tools = channel<PluginAgentToolInvocationRequest>("tool");
	const hooks = channel<PluginAgentHookInvocationRequest>("hook");
	const prompts = channel<PluginSystemPromptInvocationRequest>("system-prompt");
	const idle = () => noop;
	let unsubscribe = () => {};
	const plugins = {
		registerAgentTool: async (id, tool) =>
			contributions.registerTool(id, { ...tool, scope_use: tool.scope_use?.slice() }),
		registerAgentHook: async (...args) => contributions.registerHook(...args),
		registerSystemPromptProvider: async (...args) => contributions.registerSystemPrompt(...args),
		unregisterAgentTool: async (...args) => contributions.unregisterTool(...args),
		unregisterAgentHook: async (...args) => contributions.unregisterHook(...args),
		unregisterSystemPromptProvider: async (...args) => contributions.unregisterSystemPrompt(...args),
		onAgentHandlerReleased(listener) {
			const tools = contributions.onAgentHandlerReleased(listener);
			const hooks = contributions.onHookHandlerReleased((item) => listener({ ...item, kind: "hook" }));
			unsubscribe = () => {
				tools();
				hooks();
			};
			return unsubscribe;
		},
		onAgentToolRequest: tools.on,
		respondAgentTool: tools.respond,
		onAgentHookRequest: hooks.on,
		respondAgentHook: hooks.respond,
		onSystemPromptRequest: prompts.on,
		respondSystemPrompt: prompts.respond,
		onAppActionRequest: idle,
		onAppActionCancel: idle,
		onContinuationRequest: idle,
		onMediaProviderRequest: idle,
		onOcrProviderRequest: idle,
		onOcrProviderCancel: idle,
	} satisfies Partial<DesktopPluginsApi>;
	Object.defineProperty(window, "tengen", { configurable: true, value: { plugins } });
	installPluginHostBridge();
	renderer.markReady();
	source.setToolInvoker(tools.invoke);
	source.setSystemPromptInvoker(async (invocation, signal) => {
		const plugin = catalog.listPlugins().find((p) => p.id === invocation.pluginId);
		if (!plugin) throw new Error("Missing plugin");
		return (await prompts.invoke(filterSystemPromptInvocationForPlugin(plugin, invocation), signal)).effects;
	});
	setDesktopPluginHookInvoker(async (invocation, signal) => (await hooks.invoke(invocation, signal)).value);
	return () => {
		unsubscribe();
		renderer.dispose();
		source.setToolInvoker(undefined);
		source.setSystemPromptInvoker(undefined);
		setDesktopPluginHookInvoker(undefined);
		Reflect.deleteProperty(window, "tengen");
	};
}

export async function activate(plugin: InstalledPlugin, definition: PluginDefinition, context: PluginContext) {
	const activationId = crypto.randomUUID();
	const pendingRuntimeRegistrations: Promise<void>[] = [];
	contributions.beginLoad(plugin.id, activationId);
	let cleanup: Awaited<ReturnType<PluginDefinition["activate"]>>;
	const release = async () => {
		contributions.clear(plugin.id, activationId);
		try {
			if (typeof cleanup === "function") await cleanup();
			else cleanup?.dispose();
		} finally {
			await definition.deactivate?.();
			refreshAgentPlugins();
		}
	};
	try {
		const { api } = createPluginAgentApi({
			plugin,
			activationId,
			pendingRuntimeRegistrations,
			toolCallSlots: [],
			fs: context.fs,
			conversation: context.conversation,
		});
		cleanup = await definition.activate({ ...context, plugin, agent: api });
		await Promise.all(pendingRuntimeRegistrations);
		contributions.commitLoad(plugin.id, activationId);
		refreshAgentPlugins();
		return release;
	} catch (error) {
		await Promise.allSettled(pendingRuntimeRegistrations);
		await release();
		throw error;
	}
}
