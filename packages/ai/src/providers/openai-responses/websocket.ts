import type OpenAI from "openai";
import type { ResponsesWS } from "openai/resources/responses/ws";
import { AIAbortedError, type Provider } from "../../protocol/index.js";
import { createResponsesJsonParseError } from "./response-schema.js";

const IDLE_MS = 5 * 60 * 1000;

interface SessionConnection {
	owner?: string;
	sessionId?: string;
	provider: Provider;
	client: ResponsesWS;
	busy: boolean;
	expiry?: ReturnType<typeof setTimeout>;
}

const sessions = new Map<string, SessionConnection>();

/** 只让在途请求完成；失效的租约不能再回池。 */
export function retireResponsesConnections(
	filter?: { providers: readonly string[] } | { sessionId: string } | { owner: string },
): void {
	for (const [key, entry] of sessions) {
		if (
			filter &&
			("providers" in filter
				? !filter.providers.includes(entry.provider)
				: "owner" in filter
					? filter.owner !== entry.owner
					: filter.sessionId !== entry.sessionId)
		)
			continue;
		sessions.delete(key);
		clearTimeout(entry.expiry);
		if (!entry.busy) entry.client.close();
	}
}

interface ConnectionOptions {
	provider: Provider;
	client: OpenAI;
	headers: Record<string, string>;
	owner?: string;
	sessionId?: string;
	proxyUrl?: string;
	signal?: AbortSignal;
	onPayload?: (payload: unknown) => void;
}

async function acquire(options: ConnectionOptions) {
	// SDK 的 Node 传输只在使用 WebSocket 时加载，避免将 ws 引入浏览器或 SSE 路径。
	const { ResponsesWS } = await import("openai/resources/responses/ws");
	const { client, sessionId, headers, provider, proxyUrl } = options;
	const proxy = proxyUrl ? await import("proxy-agent") : undefined;
	const { createHash } = await import("node:crypto");
	options.signal?.throwIfAborted();
	const key =
		sessionId &&
		createHash("sha256")
			.update(JSON.stringify([provider, sessionId, client.baseURL, client.apiKey, headers, proxyUrl, options.owner]))
			.digest("hex");
	const cached = key ? sessions.get(key) : undefined;
	if (key && cached && !cached.busy) {
		clearTimeout(cached.expiry);
		if (cached.client.socket.readyState === 1) {
			cached.busy = true;
			return { key, entry: cached };
		}
		sessions.delete(key);
	}
	const agent = proxy && proxyUrl ? new proxy.ProxyAgent({ getProxyForUrl: () => proxyUrl }) : undefined;
	let socket: ResponsesWS;
	try {
		socket = new ResponsesWS(client, { headers, agent, handshakeTimeout: 15_000 });
	} catch (error) {
		agent?.destroy();
		throw error;
	}
	const entry: SessionConnection = { owner: options.owner, provider, sessionId, client: socket, busy: true };
	// 同一会话并发时临时另建连接，不能替换正在消费事件的租约。
	if (key && !cached?.busy) sessions.set(key, entry);
	const retire = () => {
		clearTimeout(entry.expiry);
		if (key && sessions.get(key) === entry) sessions.delete(key);
	};
	// 空闲时也必须接收 SDK 的 error 事件，否则 SDK 会产生未处理的拒绝。
	socket.on("error", () => {
		retire();
		if (!entry.busy) socket.close();
	});
	socket.on("close", () => {
		retire();
		agent?.destroy();
	});
	return { key, entry };
}

function handshakeError(error: Error) {
	// ws 在 HTTP Upgrade 被拒时只通过 Error.message 返回 HTTP 状态。
	const status = /(?:server response|status(?: code)?|HTTP)\D{0,3}([1-5]\d{2})\b/i.exec(error.message)?.[1];
	const code = status ? Number(status) : undefined;
	return Object.assign(error, {
		status: code,
		retryable: code === undefined || code >= 500 || code === 408 || code === 429,
	});
}

/** 返回 false 仅表示尚未发送请求且可以安全地重新选择 SSE。 */
export async function runResponsesWebSocket(
	options: ConnectionOptions,
	request: OpenAI.Responses.ResponsesClientEvent.ResponseCreate,
	allowFallback: boolean,
	start: () => void,
	consume: (events: AsyncIterable<unknown>) => Promise<void>,
): Promise<boolean> {
	const { signal, provider } = options;
	const { key, entry } = await acquire(options);
	const ws = entry.client;
	const abort = () => ws.close();
	let sent = false;
	let completed = false;
	signal?.addEventListener("abort", abort, { once: true });
	async function* events() {
		for await (const frame of ws.stream()) {
			if (signal?.aborted) throw new AIAbortedError();
			switch (frame.type) {
				case "open":
					// SDK 支持握手期间排队。只在 open 后发送，调用 send 起便不可回退。
					if (sent) throw new Error("Unexpected duplicate WebSocket open event");
					sent = true;
					options.onPayload?.(request);
					signal?.throwIfAborted();
					ws.send(request);
					start();
					break;
				case "message": {
					const event = frame.message;
					yield event;
					if (
						event.type === "response.completed" ||
						event.type === "response.incomplete" ||
						event.type === "response.failed"
					)
						return;
					break;
				}
				case "raw":
					throw createResponsesJsonParseError(provider, new Error("Unexpected WebSocket frame"));
				case "error":
					if (!sent) throw handshakeError(frame.error);
					throw Object.assign(frame.error, {
						retryable: false,
						status: frame.error.error && "status" in frame.error.error ? frame.error.error.status : undefined,
					});
				case "close":
					throw Object.assign(new Error(`WebSocket closed ${frame.code} before terminal response`), {
						retryable: !sent,
					});
			}
		}
		throw Object.assign(new Error("WebSocket stream ended before terminal response"), { retryable: !sent });
	}
	try {
		signal?.throwIfAborted();
		await consume(events());
		completed = true;
		return true;
	} catch (error) {
		if (signal?.aborted || sent || !allowFallback) throw error;
		const status = error instanceof Error && "status" in error ? error.status : undefined;
		if (typeof status === "number" && status < 500 && ![400, 404, 405, 408, 426].includes(status)) throw error;
		return false;
	} finally {
		signal?.removeEventListener("abort", abort);
		if (completed && !signal?.aborted && key && sessions.get(key) === entry) {
			entry.busy = false;
			entry.expiry = setTimeout(() => {
				sessions.delete(key);
				ws.close();
			}, IDLE_MS);
			entry.expiry.unref?.();
		} else {
			if (key && sessions.get(key) === entry) sessions.delete(key);
			ws.close();
		}
	}
}
