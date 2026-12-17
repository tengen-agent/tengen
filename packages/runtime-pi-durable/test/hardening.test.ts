import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { type Api, createAssistantMessage, createAssistantMessageEventStream, type Model, Type } from "@tengen/ai";
import { RuntimeHost, RuntimeModel, type RuntimeQueueSidecarStore } from "@tengen/runtime-core";
import { expect, it, onTestFinished, vi } from "vitest";
import { owner } from "../src/admission.js";
import { createDurableSessionBackend, readDurableHistory } from "../src/index.js";
import { acquireFamily } from "../src/storage/lease.js";

const sessionId = "m1";
const first: Model<Api> = {
	id: "a",
	name: "A",
	provider: "offline",
	api: "openai-responses",
	baseUrl: "https://model.invalid",
	input: ["text"],
	reasoning: false,
	contextWindow: 8192,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const second = { ...first, id: "b/2", name: "B" };

function gate() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

async function fixture(queueSidecarStore?: RuntimeQueueSidecarStore, resolve = async () => "offline") {
	const directory = await mkdtemp(join(import.meta.dirname, ".m1-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const calls: string[] = [];
	let releases = 0;
	let catalog = [first, second];
	const started = gate();
	async function open(sessionPath?: string, selected?: Model<Api>) {
		const sessionBackend = createDurableSessionBackend({
			directory,
			async bind(request) {
				return {
					sessionId,
					agentId: "isolated",
					cwd: directory,
					revision: "v1",
					model: new RuntimeModel({
						initialModel: request.model ?? first,
						initialThinkingLevel: "off",
						catalog: {
							refresh() {},
							listAvailable: () => catalog,
							find: (provider, id) => catalog.find((m) => m.id === id && m.provider === provider),
						},
						credentials: { resolve, refreshAuth: async () => undefined },
					}),
					read: {
						name: "read",
						label: "Read",
						description: "Read",
						inputSchema: Type.Object({ path: Type.String() }),
						execute: async () => {
							throw new Error("Unexpected tool call");
						},
					},
					stream(model, context) {
						calls.push(model.id);
						const output = createAssistantMessageEventStream();
						const message = createAssistantMessage({ provider: model.provider, model: model.id, api: model.api });
						if (JSON.stringify(context.messages.at(-1)).includes("hold")) {
							started.resolve();
							return output;
						}
						message.content.push({ type: "text", text: "answer" });
						output.push({ type: "done", reason: "stop", message });
						return output;
					},
					async dispose() {
						releases++;
					},
				};
			},
		});
		const host = new RuntimeHost({ sessionBackend, queueSidecarStore });
		onTestFinished(() => host.close());
		const session = await host.createConversation({
			sessionId,
			sessionPath,
			cwd: directory,
			executionMode: "sandbox",
			model: selected,
		});
		if (!session.sessionPath) throw new Error("Missing durable session path");
		return { host, session, path: session.sessionPath };
	}
	return {
		open,
		directory,
		calls,
		started: started.promise,
		releases: () => releases,
		removeSecond: () => {
			catalog = [first];
		},
	};
}

it("重开不把上一轮临时模型当作会话默认值，历史保留实际调用的模型", async () => {
	const run = await fixture();
	const { host, session, path } = await run.open();
	await session.prompt({ text: "temporary", modelKey: "offline/b/2" });
	expect(session.readState().model?.id).toBe(first.id);
	await host.close();
	const reopened = await run.open(path);
	expect(reopened.session.readMessages().at(-1)).toMatchObject({ role: "assistant", model: second.id });
	await reopened.session.prompt("next");
	expect(run.calls).toEqual([second.id, first.id]);
});

it("旧隔离库没有默认模型字段时沿用宿主初始值，不猜测最后一条回复", async () => {
	const run = await fixture();
	const { session, host, path } = await run.open();
	await session.prompt({ text: "one", modelKey: "offline/b/2" });
	await host.close();
	const lease = await acquireFamily(run.directory, sessionId, path);
	try {
		const harness = await Harness.open(
			await openNodeSqliteStorage(lease.path),
			{ registry: createRegistry(), models: createModels() },
			ctx,
		);
		try {
			await harness.commit(async (tx) => {
				delete (await tx.doc(owner, ROOT_CONVERSATION_ID)).defaultModelKey;
			}, ctx);
		} finally {
			await harness.close(ctx);
		}
	} finally {
		await lease.release();
	}
	const restored = await run.open(path);
	await restored.session.prompt("two");
	expect(run.calls).toEqual([second.id, first.id]);
});

it("恢复模型时凭证端异常不外发原文，重试仍恢复之前的选择", async () => {
	let unavailable = false;
	const run = await fixture(undefined, async () => {
		if (unavailable) throw new Error("private diagnostic marker");
		return "offline";
	});
	const { host, path } = await run.open();
	await host.updateSettings(sessionId, { modelKey: "offline/b/2" });
	await host.close();
	unavailable = true;
	await expect(run.open(path).then((value) => value.path)).rejects.toThrow(/Durable.*model/i);
	unavailable = false;
	const restored = await run.open(path);
	expect(restored.session.readState().model?.id).toBe(second.id);
	expect(run.calls).toEqual([]);
});

it("显式默认切换立即持久化，不依赖下一条回复；打开时指定模型优先", async () => {
	const run = await fixture();
	const { host, path } = await run.open();
	await host.updateSettings(sessionId, { modelKey: "offline/b/2" });
	await host.close();
	const restored = await run.open(path);
	expect(restored.session.readState().model?.id).toBe(second.id);
	await restored.session.prompt({ text: "once", modelKey: "offline/a" });
	await restored.host.close();
	const next = await run.open(path);
	await next.session.prompt("default");
	await next.host.close();
	const override = await run.open(path, first);
	await override.session.prompt("override");
	expect(run.calls).toEqual([first.id, second.id, first.id]);
});

it("已选模型不可用时拒绝静默替换，释放写权且允许显式重选", async () => {
	const run = await fixture();
	const { host, path } = await run.open();
	await host.updateSettings(sessionId, { modelKey: "offline/b/2" });
	await host.close();
	run.removeSecond();
	await expect(run.open(path).then((value) => value.path)).rejects.toThrow(/model/i);
	const next = await run.open(path, first);
	await next.session.prompt("approved");
	expect(run.calls).toEqual([first.id]);
});

it("注入旧旁路也不能读写或删除 Durable 队列，取消后重开仍可见原排队项", async () => {
	const touched: string[] = [];
	const run = await fixture({
		read: async () => {
			touched.push("read");
			return { entries: [] };
		},
		write: async () => {
			touched.push("write");
		},
		remove: async () => {
			touched.push("remove");
		},
	});
	const { host, session, path } = await run.open();
	const pending = session.prompt("hold");
	await run.started;
	const queued = await host.queuePromptIfRunning(sessionId, { text: "queued", messageId: "original" });
	if (queued.status !== "queued") throw new Error("Not queued");
	await host.abort(sessionId);
	expect((await pending).status).toBe("cancelled");
	await host.close();
	const restored = await run.open(path);
	expect(restored.host.getQueueState(sessionId)).toMatchObject({
		paused: true,
		entries: [{ id: queued.id, displayText: "queued" }],
	});
	const done = gate();
	restored.session.subscribe((e) => {
		if (e.type === "conversation.turn.completed") done.resolve();
	});
	await restored.host.resumeQueue(sessionId);
	await done.promise;
	await restored.host.close();
	expect(touched).toEqual([]);
});

it.each([1, 3])("模型恢复失败且关闭拒绝 %i 次，同族后续打开前先完成原回滚", async (count) => {
	const run = await fixture();
	const { host, path } = await run.open();
	await host.updateSettings(sessionId, { modelKey: "offline/b/2" });
	await host.close();
	run.removeSecond();
	const open = Harness.open;
	const spy = vi.spyOn(Harness, "open").mockImplementationOnce(async (storage, options, ctx) => {
		const harness = await open(storage, options, ctx);
		const close = vi.spyOn(harness, "close");
		for (let i = 0; i < count; i++) close.mockRejectedValueOnce(new Error("close unconfirmed"));
		return harness;
	});
	try {
		await expect(run.open(path).then((r) => r.path)).rejects.toThrow(/rollback failed/);
	} finally {
		spy.mockRestore();
	}
	if (count === 3) {
		await expect(run.open(path, first).then((r) => r.path)).rejects.toThrow(/close unconfirmed/);
		expect(run.releases()).toBe(1);
	}
	const restored = await run.open(path, first);
	expect(run.releases()).toBe(2);
	expect(restored.session.readState().model?.id).toBe(first.id);
});

it.each([false, true])("存储关闭首次拒绝，确认后才交锁（此前写入失败=%s）", async (writeFailure) => {
	const run = await fixture();
	const { host, path } = await run.open();
	const spy = vi.spyOn(SqliteStorage.prototype, "close").mockRejectedValueOnce(new Error("store close failed"));
	try {
		if (writeFailure) {
			const commit = vi.spyOn(SqliteStorage.prototype, "commit").mockRejectedValueOnce(new Error("write failed"));
			try {
				await expect(host.prompt(sessionId, { text: "failed" })).rejects.toThrow(/storage|write failed/i);
			} finally {
				commit.mockRestore();
			}
		}
		await expect(host.disposeSession(sessionId)).rejects.toThrow("store close failed");
		expect(run.releases()).toBe(0);
		await expect(run.open(path).then((r) => r.path)).rejects.toThrow(/already has a writer/);
		await host.disposeSession(sessionId);
		expect(run.releases()).toBe(1);
		await run.open(path);
	} finally {
		spy.mockRestore();
	}
});

// 仅在 Pi 公共边界注入一次错误，真实 Harness 与存储仍由后端关闭。
it.each(["abort", "close", "both"])("关闭故障 %s：只有确认关闭才能交锁，重复释放不重做取消", async (fault) => {
	const run = await fixture();
	const open = Harness.open;
	let cancellations = 0;
	const spy = vi.spyOn(Harness, "open").mockImplementationOnce(async (storage, options, ctx) => {
		const harness = await open(storage, options, ctx);
		const root = harness.root.bind(harness);
		vi.spyOn(harness, "root").mockImplementationOnce(async (...args) => {
			const conversation = await root(...args);
			const abort = conversation.abort.bind(conversation);
			vi.spyOn(conversation, "abort").mockImplementation(async (...params) => {
				cancellations++;
				if (cancellations > 1) return;
				if (fault !== "close") throw new Error("abort rejected");
				await abort(...params);
			});
			return conversation;
		});
		if (fault !== "abort") vi.spyOn(harness, "close").mockRejectedValueOnce(new Error("close unconfirmed"));
		return harness;
	});
	const { host, path } = await run.open().finally(() => spy.mockRestore());
	const result = await Promise.allSettled([host.disposeSession(sessionId), host.disposeSession(sessionId)]);
	expect(result.map((r) => r.status)).toEqual(["rejected", "rejected"]);
	if (fault === "abort") {
		expect(run.releases()).toBe(1);
		expect(await readDurableHistory(run.directory, sessionId, path)).toEqual([]);
	} else {
		expect(run.releases()).toBe(0);
		await expect(run.open(path)).rejects.toThrow(/already has a writer/);
	}
	await host.disposeSession(sessionId);
	expect(run.releases()).toBe(1);
	expect(cancellations).toBe(1);
	if (fault === "both")
		expect(result[0]).toMatchObject({
			reason: { errors: [{ message: "abort rejected" }, { message: "close unconfirmed" }] },
		});
	await run.open(path);
});
