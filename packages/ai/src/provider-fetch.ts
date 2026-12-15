import type { AsyncLocalStorage } from "node:async_hooks";
import type { Api, FetchFunction, Model, StreamOptions } from "./types.js";

export { APIS_WITHOUT_FETCH_INJECTION, supportsProviderFetchInjection } from "./protocol/identity.js";

export type ProviderFetchResolver = (model: Model<Api>) => FetchFunction | undefined;
export interface ProviderTransport {
	readonly resolve: ProviderFetchResolver;
	readonly fetchFor: (provider?: string) => FetchFunction;
}

// 浏览器使用显式 fetch；仅 Node 宿主需要隔离同进程的并发 CLI / RPC 生命周期。
let scopes: AsyncLocalStorage<ProviderTransport> | undefined;
let desktop: ProviderTransport | undefined;
let legacy: ProviderFetchResolver | undefined;
let webSocketRoute: ((model: Model<Api>) => string | undefined) | undefined;

export function runWithProviderTransport<T>(transport: ProviderTransport, run: () => T): T {
	const hooks = process.getBuiltinModule("node:async_hooks");
	scopes ??= new hooks.AsyncLocalStorage<ProviderTransport>();
	return scopes.run(transport, run);
}

/** Desktop 的 IPC 和定时任务不共享调用栈，按宿主生命周期安装一个默认实例。 */
export function setDefaultProviderTransport(transport: ProviderTransport | undefined): void {
	desktop = transport;
}

export function currentProviderTransport(): ProviderTransport | undefined {
	return scopes?.getStore() ?? desktop;
}

/** 兼容使用旧接口的宿主；不覆盖显式运行时作用域。 */
export function setProviderFetchResolver(
	resolver: ProviderFetchResolver | undefined,
	resolveWebSocketProxy?: (model: Model<Api>) => string | undefined,
): void {
	legacy = resolver;
	webSocketRoute = resolveWebSocketProxy;
}

type SdkRoute = { proxyUrl?: string; owner?: string };
// 与本次请求的函数关联，不把带凭据的代理 URL 放在可序列化的模型、options 或日志上。
type ResolveSdkRoute = (target?: string) => SdkRoute;
const sdkRoutes = new WeakMap<FetchFunction, ResolveSdkRoute>();
export function bindSdkRoute(fetch: FetchFunction, resolve: ResolveSdkRoute): FetchFunction {
	sdkRoutes.set(fetch, resolve);
	return fetch;
}

export function isSdkRouteBound(fetch: FetchFunction | undefined): boolean {
	return fetch !== undefined && sdkRoutes.has(fetch);
}

export function resolveSdkRoute(fetch: FetchFunction | undefined, target?: string): SdkRoute | undefined {
	return fetch && sdkRoutes.get(fetch)?.(target);
}

export function resolveWebSocketRoute(model: Model<Api>, fetch: FetchFunction | undefined): SdkRoute | undefined {
	const managed = resolveSdkRoute(fetch);
	if (managed) return managed;
	if (currentProviderTransport()) return undefined;
	const injectedFetch = legacy?.(model);
	if (fetch && fetch !== injectedFetch) return undefined;
	if (injectedFetch && !webSocketRoute) return undefined;
	return { proxyUrl: webSocketRoute?.(model) };
}

export function resolveProviderFetch(model: Model<Api>): FetchFunction | undefined {
	const transport = currentProviderTransport();
	return transport ? transport.resolve(model) : legacy?.(model);
}

export function withProviderFetch<TOptions extends StreamOptions>(
	model: Model<Api>,
	options: TOptions | undefined,
): TOptions | undefined {
	if (options?.fetch) {
		// 未托管的自定义传输没有等价代理合同，不能绕过强制代理。
		if (!sdkRoutes.has(options.fetch) && resolveSdkRoute(currentProviderTransport()?.resolve(model))?.proxyUrl) {
			throw new Error("Custom fetch cannot enforce the configured model proxy");
		}
		return options;
	}
	const fetch = resolveProviderFetch(model);
	if (!fetch) return options;
	return { ...(options ?? ({} as TOptions)), fetch };
}
