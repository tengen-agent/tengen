import {
	bindSdkRoute,
	type FetchFunction,
	type ProviderFetchResolver,
	type ProxyConfig,
	ProxyConfigurationError,
	resolveProxyConfig,
	retireResponsesConnections,
	shouldBypassProxy,
} from "@tengen/ai";
import type { Dispatcher, RequestInit as UndiciRequestInit } from "undici";

// 只投影已知分类，不把任意 SDK 错误文本、请求 URL 或代理口令写入日志。
function failureKind(error: unknown, proxied: boolean): string {
	for (let depth = 0; depth < 6 && error instanceof Error; depth++, error = error.cause) {
		// undici 对 CONNECT 非 200 使用 RequestAbortedError，不是用户取消。
		if (proxied && /\b407\b/.test(error.message)) return "PROXY_AUTH_ERROR";
		if (proxied && error.message.startsWith("Proxy response (")) return "PROXY_CONNECT_ERROR";
		if (error.name === "AbortError") return "ABORTED";
		if (error instanceof ProxyConfigurationError) return "PROXY_INVALID";
		const code = "code" in error && typeof error.code === "string" ? error.code : "";
		if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "DNS_ERROR";
		if (/^(?:CERT_|ERR_TLS_|ERR_SSL_|DEPTH_ZERO_|UNABLE_TO_|SELF_SIGNED_)/.test(code)) return "TLS_ERROR";
		if (code === "UND_ERR_CONNECT_TIMEOUT" || code === "ETIMEDOUT") return "CONNECT_TIMEOUT";
		if (code === "ECONNREFUSED") return proxied ? "PROXY_CONNECT_ERROR" : "CONNECTION_REFUSED";
		if (code === "ECONNRESET" || code === "UND_ERR_SOCKET") return "CONNECTION_RESET";
		if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return "NETWORK_UNREACHABLE";
	}
	return proxied ? "PROXY_CONNECT_ERROR" : "UNKNOWN";
}

export interface ModelNetworkOptions {
	readonly proxy?: ProxyConfig;
	readonly env?: NodeJS.ProcessEnv;
	readonly useProxy?: (provider: string) => boolean | undefined;
	readonly lanFetch?: FetchFunction;
	readonly onFailure?: (details: { code: string; durationMs: number }) => void;
}

export interface ModelNetwork {
	readonly resolve: ProviderFetchResolver;
	readonly fetchFor: (provider?: string) => FetchFunction;
	readonly dispose: () => Promise<void>;
}

/** HTTP、WS 与 SDK 必须使用同一次环境快照，不能在改应用代理后重新读取 process.env。 */
function environmentRoute(env: NodeJS.ProcessEnv) {
	const http = env.http_proxy ?? env.HTTP_PROXY;
	const https = (env.https_proxy ?? env.HTTPS_PROXY) || http;
	const exclusions = (env.no_proxy ?? env.NO_PROXY ?? "")
		.toLowerCase()
		.split(/[,\s]+/)
		.filter(Boolean);
	return (target: string) => {
		const url = new URL(target);
		const secure = url.protocol === "https:" || url.protocol === "wss:";
		const port = url.port || (secure ? "443" : "80");
		for (const entry of exclusions) {
			if (entry === "*") return undefined;
			const match = entry.match(/^(.+):(\d+)$/);
			if (match && match[2] !== port) continue;
			const name = (match?.[1] ?? entry).replace(/^\*?\./, "");
			if (url.hostname === name || url.hostname.endsWith(`.${name}`)) return undefined;
		}
		const value = secure ? https : http;
		if (!value) return undefined;
		try {
			const proxy = new URL(value);
			if (proxy.protocol === "http:" || proxy.protocol === "https:") return proxy.href;
		} catch {
			// URL 解析异常携带原始输入，不能将代理凭据写入诊断。
		}
		throw new Error("Invalid environment proxy URL");
	};
}

// Node 内置 fetch 与独立 undici 的 Request/FormData 不是同一个构造器。
function requestParts(input: Parameters<FetchFunction>[0], init?: RequestInit) {
	if (input instanceof Request || init?.body instanceof FormData) {
		const request = new Request(input, init);
		return {
			url: request.url,
			init: {
				...init,
				method: request.method,
				headers: request.headers,
				body: request.body,
				duplex: "half",
				redirect: request.redirect,
				signal: request.signal,
			},
		};
	}
	return { url: String(input), init };
}

/** 一个配置版本拥有一组池。发布新版本后，旧版本 close 只等待已派发的流，不阻塞新请求。 */
export function createModelNetwork(options: ModelNetworkOptions = {}): ModelNetwork {
	const application = resolveProxyConfig(options.proxy);
	const inherited = environmentRoute(options.env ?? process.env);
	const owner = crypto.randomUUID();
	const agents = new Map<string | undefined, Dispatcher>();
	let closing: Promise<void> | undefined;

	function routeFor(provider?: string) {
		const excluded = provider !== undefined && options.useProxy?.(provider) === false;
		return (url: string) => {
			if (closing) throw new Error("Model transport retired");
			if (shouldBypassProxy(url)) return undefined;
			if (application.mode === "direct") return inherited(url);
			if (excluded) return undefined;
			if (application.mode === "invalid") throw new ProxyConfigurationError(application.reason);
			return application.url;
		};
	}

	function transport(route: ReturnType<typeof routeFor>): FetchFunction {
		return async (input, init) => {
			const started = performance.now();
			let proxy: string | undefined;
			try {
				const request = requestParts(input, init);
				proxy = route(request.url);
				if (options.lanFetch && shouldBypassProxy(request.url)) return options.lanFetch(request.url, request.init);
				const { Agent, ProxyAgent, fetch } = await import("undici");
				function pool(key: string | undefined) {
					if (closing) throw new Error("Model transport retired");
					let agent = agents.get(key);
					if (!agent) {
						agent = key ? new ProxyAgent(key) : new Agent();
						agents.set(key, agent);
					}
					return agent;
				}
				// undici 对每次重定向重新 dispatch；不能让本地跳板把公网请求带到直连池。
				const dispatcher = pool(proxy).compose(() => (opts, handler) => {
					const target = opts.origin?.toString();
					if (!target) throw new Error("Missing HTTP origin");
					return pool(route(target)).dispatch(opts, handler);
				});
				const response = await fetch(request.url, { ...(request.init as UndiciRequestInit), dispatcher });
				return response as unknown as Response;
			} catch (error) {
				const code = failureKind(error, Boolean(proxy));
				if (code !== "ABORTED" && !init?.signal?.aborted) {
					options.onFailure?.({ code, durationMs: Math.round(performance.now() - started) });
				}
				throw error;
			}
		};
	}

	return {
		fetchFor: (provider) => transport(routeFor(provider)),
		resolve(model) {
			const route = routeFor(model.provider);
			const target = model.gatewayUrl || model.baseUrl;
			return bindSdkRoute(transport(route), (actual) => ({ owner, proxyUrl: route(actual || target) }));
		},
		dispose() {
			retireResponsesConnections({ owner });
			closing ??= Promise.all([...agents.values()].map((agent) => agent.close())).then(() => agents.clear());
			return closing;
		},
	};
}
