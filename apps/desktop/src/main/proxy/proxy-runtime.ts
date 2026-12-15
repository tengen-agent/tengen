import { NO_PROXY_HOSTS, resolveProxyConfig, setDefaultProviderTransport } from "@tengen/ai";
import { createModelNetwork, type ModelNetwork, type ModelNetworkOptions } from "@tengen/runtime-node/host";
import { getAppLogger } from "../logger.js";
import type { DesktopProxyConfig } from "./proxy-settings.js";

const log = getAppLogger("proxy");
const PROXY_ENV_KEYS = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"] as const;
const inherited = new WeakMap<NodeJS.ProcessEnv, NodeJS.ProcessEnv>();

export interface ProxyRuntimeOptions {
	readonly readProviderUseProxy: (providerId: string) => boolean | undefined;
	readonly env?: NodeJS.ProcessEnv;
	readonly lanFetch?: ModelNetworkOptions["lanFetch"];
}

interface ProxyRuntimeState {
	readonly mode: "direct" | "proxy" | "invalid";
	readonly target?: string;
}

let active: { network: ModelNetwork; env: NodeJS.ProcessEnv; state: ProxyRuntimeState } | undefined;
const retiring = new Set<Promise<void>>();

function baseline(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	let original = inherited.get(env);
	if (!original) {
		original = Object.fromEntries(PROXY_ENV_KEYS.map((key) => [key, env[key]]));
		inherited.set(env, original);
	}
	return original;
}

/** 仅为 shell、Go 等子进程保留既有环境约定；模型连接池不依赖这些写入。 */
function applyChildEnvironment(env: NodeJS.ProcessEnv, url?: string): void {
	const original = baseline(env);
	for (const key of PROXY_ENV_KEYS) {
		const value = url ? (key.toLowerCase() === "no_proxy" ? NO_PROXY_HOSTS : url) : original[key];
		if (value === undefined) delete env[key];
		else env[key] = value;
	}
}

function retire(network: ModelNetwork): void {
	const task = network.dispose().catch(() => log.warn("failed to close model network"));
	retiring.add(task);
	void task.finally(() => retiring.delete(task));
}

export function desktopProxyState(): ProxyRuntimeState | undefined {
	return active?.state;
}

export function desktopModelFetch(providerId?: string): typeof globalThis.fetch {
	// 长期持有的媒体桥接器也要在下一次请求读到新配置。
	return async (input, init) => {
		if (!active) throw new Error("Desktop model network is not initialized");
		return active.network.fetchFor(providerId)(input, init);
	};
}

export async function applyDesktopProxy(
	config: DesktopProxyConfig | undefined,
	options: ProxyRuntimeOptions,
): Promise<ProxyRuntimeState> {
	const env = options.env ?? process.env;
	const resolution = resolveProxyConfig(config);
	const network = createModelNetwork({
		proxy: config,
		env: baseline(env),
		useProxy: options.readProviderUseProxy,
		lanFetch: options.lanFetch,
		onFailure: (details) => log.warn("model HTTP request failed", details),
	});
	const state =
		resolution.mode === "proxy" ? { mode: resolution.mode, target: resolution.target } : { mode: resolution.mode };
	const previous = active;
	applyChildEnvironment(env, resolution.mode === "proxy" ? resolution.url : undefined);
	active = { network, env, state };
	setDefaultProviderTransport(network);
	if (previous) retire(previous.network);
	if (resolution.mode === "invalid") log.warn(`invalid application proxy: ${resolution.reason}`);
	return state;
}

export async function closeDesktopProxy(): Promise<void> {
	if (active) {
		setDefaultProviderTransport(undefined);
		applyChildEnvironment(active.env);
		retire(active.network);
		active = undefined;
	}
	await Promise.all(retiring);
}
