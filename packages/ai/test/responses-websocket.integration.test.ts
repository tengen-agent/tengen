import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { bindSdkRoute, retireResponsesConnections, setProviderFetchResolver, streamSimple } from "../src/index.js";
import type { Model, SimpleStreamOptions } from "../src/types.js";

const terminal = {
	type: "response.completed",
	response: { status: "completed", output: [], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } },
};

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	setProviderFetchResolver(undefined);
	retireResponsesConnections();
	for (const close of cleanup.splice(0)) await close();
});

async function endpoint(
	onRequest: (socket: WebSocket) => void = (ws) => ws.send(JSON.stringify(terminal)),
	reject?: number,
) {
	const upgrades: IncomingMessage[] = [];
	const frames: unknown[] = [];
	const posts: string[] = [];
	const server = createServer(async (req, res) => {
		let data = "";
		for await (const chunk of req) data += chunk;
		posts.push(data);
		res.writeHead(200, { "content-type": "text/event-stream" });
		res.end(`data: ${JSON.stringify(terminal)}\n\ndata: [DONE]\n\n`);
	});
	const wss = new WebSocketServer({ noServer: true });
	server.on("upgrade", (req, socket, head) => {
		upgrades.push(req);
		if (reject) {
			socket.end(`HTTP/1.1 ${reject} Rejected\r\nConnection: close\r\n\r\n`);
			return;
		}
		wss.handleUpgrade(req, socket, head, (ws) => {
			ws.on("message", (raw) => {
				frames.push(JSON.parse(raw.toString()));
				onRequest(ws);
			});
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	cleanup.push(async () => {
		for (const client of wss.clients) client.terminate();
		wss.close();
		server.close();
		await once(server, "close");
	});
	const model: Model<"openai-responses"> = {
		id: "test-model",
		name: "test",
		api: "openai-responses",
		provider: "local-test",
		baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
		transportPreference: "prefer-websocket",
		headers: { "X-Endpoint": "local" },
		reasoning: false,
		input: ["text"],
		contextWindow: 1024,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const invoke = (options?: SimpleStreamOptions) =>
		streamSimple(
			model,
			{ messages: [] },
			{
				apiKey: "test-key",
				sessionId: "test-session",
				...options,
			},
		).result();
	return { model, upgrades, frames, posts, invoke, server };
}

describe("OpenAI Responses SDK WebSocket", () => {
	it("isolates and retires only the owning transport's session", async () => {
		const { invoke, upgrades, frames, posts } = await endpoint();
		const via = (owner: string) =>
			invoke({
				transport: "websocket",
				fetch: bindSdkRoute(
					async () => {
						throw new Error("Unexpected HTTP replay");
					},
					() => ({ owner }),
				),
			});
		await via("first");
		await via("second");
		await via("first");
		expect(upgrades).toHaveLength(2);
		retireResponsesConnections({ owner: "first" });
		await via("second");
		expect(upgrades).toHaveLength(2);
		await via("first");
		expect(upgrades).toHaveLength(3);
		expect(frames).toHaveLength(5);
		expect(posts).toHaveLength(0);
	});
	it("routes the upgrade through the configured proxy instead of connecting directly", async () => {
		const upstream = await endpoint();
		const proxy = await endpoint();
		const target = new URL(upstream.model.baseUrl);
		const destinations: string[] = [];
		proxy.server.on("connect", (request, socket, head) => {
			destinations.push(request.url ?? "");
			const tunnel = connect(Number(target.port), "127.0.0.1", () => {
				socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
				tunnel.write(head);
				socket.pipe(tunnel).pipe(socket);
			});
			// 测试释放上游时 Windows 可能发 RST，确保隧道双端一起关闭。
			const close = () => {
				socket.destroy();
				tunnel.destroy();
			};
			socket.on("error", close);
			tunnel.on("error", close);
			socket.on("close", close);
			tunnel.on("close", close);
			cleanup.unshift(async () => close());
		});
		setProviderFetchResolver(undefined, () => new URL(proxy.model.baseUrl).origin);
		const reply = await upstream.invoke({ transport: "websocket" });
		expect(reply.stopReason, reply.errorMessage).toBe("stop");
		expect(destinations).toEqual([target.host]);
		expect(upstream.upgrades[0]?.url).toBe("/v1/responses");
	});

	it("reuses one connection per session, isolates credentials and respects endpoint preferences", async () => {
		const { invoke, model, upgrades, frames, posts } = await endpoint();
		model.baseUrl += "/responses/";
		expect(await invoke()).toMatchObject({ stopReason: "stop", usage: { totalTokens: 5 } });
		await invoke();
		expect(upgrades).toHaveLength(1);
		expect(upgrades[0]?.url).toBe("/v1/responses");
		expect(upgrades[0]?.headers).toMatchObject({ authorization: "Bearer test-key", "x-endpoint": "local" });
		expect(frames).toHaveLength(2);
		expect(frames[0]).toMatchObject({ type: "response.create", model: model.id });
		expect(frames[0]).not.toHaveProperty("stream");
		expect(frames[0]).not.toHaveProperty("background");
		await invoke({ apiKey: "changed-key" });
		expect(upgrades).toHaveLength(2);
		retireResponsesConnections({ providers: [model.provider] });
		await invoke();
		expect(upgrades).toHaveLength(3);
		model.transportPreference = "sse";
		await invoke();
		delete model.transportPreference;
		await invoke();
		expect(posts).toHaveLength(2);
		expect(JSON.parse(posts[0]!)).toMatchObject({ stream: true });
		expect(frames).toHaveLength(4);
	});

	it("releases only the disposed session and expires idle leases", async () => {
		const { invoke, upgrades } = await endpoint();
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			await invoke({ sessionId: "one" });
			await invoke({ sessionId: "two" });
			retireResponsesConnections({ sessionId: "one" });
			await invoke({ sessionId: "one" });
			await invoke({ sessionId: "two" });
			expect(upgrades).toHaveLength(3);
			vi.advanceTimersByTime(300_000);
			await invoke({ sessionId: "two" });
			expect(upgrades).toHaveLength(4);
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps two concurrent requests isolated and consumes a single terminal event per lease", async () => {
		const sockets: WebSocket[] = [];
		const { invoke, upgrades } = await endpoint((socket) => {
			sockets.push(socket);
			if (sockets.length !== 2) return;
			const item = { type: "function_call", id: "fc-1", call_id: "call-1", name: "lookup" };
			for (const event of [
				{
					type: "response.output_item.added",
					output_index: 0,
					item: { ...item, arguments: "", status: "in_progress" },
				},
				{ type: "response.function_call_arguments.delta", output_index: 0, delta: '{"a":1}' },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { ...item, arguments: '{"a":1}', status: "completed" },
				},
				terminal,
			])
				sockets[0]?.send(JSON.stringify(event));
			sockets[1]?.send(
				JSON.stringify({ type: "response.incomplete", response: { ...terminal.response, status: "incomplete" } }),
			);
		});
		const replies = await Promise.all([invoke(), invoke()]);
		expect(replies.map((r) => r.stopReason).sort()).toEqual(["length", "toolUse"]);
		expect(replies.find((r) => r.stopReason === "toolUse")?.content).toMatchObject([
			{ type: "toolCall", name: "lookup", arguments: { a: 1 } },
		]);
		expect(upgrades).toHaveLength(2);
	});

	it("does not bypass host-supplied fetch routing or retry after cancellation in onPayload", async () => {
		const { invoke, posts, frames, upgrades } = await endpoint();
		setProviderFetchResolver(() => async () => new Response("blocked", { status: 403 }));
		expect((await invoke()).stopReason).toBe("error");
		expect(upgrades).toHaveLength(0);
		setProviderFetchResolver(undefined);
		const controller = new AbortController();
		expect((await invoke({ signal: controller.signal, onPayload: () => controller.abort() })).stopReason).toBe(
			"aborted",
		);
		expect(frames).toHaveLength(0);
		expect(posts).toHaveLength(0);
	});

	it("falls back only when upgrade is unsupported", async () => {
		const { invoke, posts, upgrades } = await endpoint(undefined, 426);
		expect((await invoke()).stopReason).toBe("stop");
		expect(posts).toHaveLength(1);
		expect(upgrades).toHaveLength(1);
		expect(await invoke({ transport: "websocket" })).toMatchObject({
			stopReason: "error",
			failure: { transport: "websocket", phase: "response", statusCode: 426 },
		});
		expect(posts).toHaveLength(1);
	});

	it.each([401, 403, 429])("allows session recovery without replaying HTTP %s handshake failures", async (status) => {
		const { invoke, posts, upgrades } = await endpoint(undefined, status);
		expect(await invoke()).toMatchObject({ stopReason: "error", failure: { statusCode: status, retryable: true } });
		expect(upgrades).toHaveLength(1);
		expect(posts).toHaveLength(0);
	});

	it("allows session recovery after a 1006 close without immediately replaying via SSE", async () => {
		const { invoke, posts, frames } = await endpoint((socket) => {
			socket.send(JSON.stringify({ type: "response.created", response: { status: "in_progress" } }));
			socket.terminate();
		});
		expect(await invoke()).toMatchObject({
			stopReason: "error",
			errorMessage: "WebSocket closed 1006 before terminal response",
			failure: { transport: "websocket", phase: "stream", retryable: true, firstEventMs: expect.any(Number) },
		});
		expect(frames).toHaveLength(1);
		expect(posts).toHaveLength(0);
	});

	it("rejects malformed frames and preserves user cancellation", async () => {
		const malformed = await endpoint((socket) => socket.send("{bad"));
		expect((await malformed.invoke()).errorMessage).toContain("malformed");
		const controller = new AbortController();
		const cancelled = await endpoint(() => controller.abort());
		expect((await cancelled.invoke({ signal: controller.signal })).stopReason).toBe("aborted");
		expect(cancelled.posts).toHaveLength(0);
	});
});
