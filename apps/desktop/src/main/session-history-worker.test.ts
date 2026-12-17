import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { MessageAppendedEvent } from "@tengen/runtime-core/kernel";
import { FileConversationRepository } from "@tengen/runtime-node/conversation";
import { build } from "vite";
import { expect, it } from "vitest";
import { unpackHistoryWindow } from "../shared/history-window.js";
import { SessionHistoryViewer } from "./conversations/session-history-viewer.js";
import { packHistoryWindow, readViewerHistory } from "./session-history-worker.js";

it("preserves the row directory across a compressed 10,000 row IPC round trip", async () => {
	const rows = Array.from({ length: 10_000 }, (_, i) => ({
		kind: "user" as const,
		id: `m-${i}`,
		entryId: `e-${i}`,
		turnId: `t-${i}`,
		height: 80,
		text: `多字节💬 ${i}`,
	}));
	const pages = Array.from({ length: 250 }, (_, i) => ({
		startIndex: i * 40,
		bytes: 1024,
		rows: rows.slice(i * 40, i * 40 + 40),
	}));
	const source = {
		handleId: "directory",
		version: { sessionId: "session", journalVersion: 1, documentRevision: 1, activeLeafId: null },
		pages,
		tail: { page: 249, history: [] },
	};
	const wire = packHistoryWindow(source);
	if (!("packedPages" in wire)) throw new Error("Expected packed directory");
	expect(wire.packedPages.length).toBeLessThan(512 * 1024);
	expect(await unpackHistoryWindow(structuredClone(wire))).toEqual(source);
	await expect(unpackHistoryWindow({ ...wire, pageCount: 1 })).rejects.toThrow(/directory/);
});

it("keeps the native revision through duplicate notifications and partial writes", async () => {
	const rootDir = await mkdtemp(join(import.meta.dirname, ".viewer-"));
	const repository = new FileConversationRepository({ rootDir });
	try {
		const sessionId = "native";
		await repository.create({ sessionId, createdAt: 1 });
		const path = repository.resolveConversationPath(sessionId);
		const initial = await readFile(path, "utf8");
		await repository.append(sessionId, 0, [
			{
				type: "message.appended",
				sessionId,
				turnId: "turn-1",
				timestamp: 2,
				message: { role: "user", content: "question", timestamp: 2 },
			},
		]);
		await repository.close();
		const appended = (await readFile(path, "utf8")).slice(initial.length);
		await writeFile(path, initial);
		const first = await readViewerHistory({ requestId: 1, path });
		if ("error" in first) throw new Error(first.error);
		expect(first.history).toEqual([]);
		const previousRevision = first.revision;
		expect(await readViewerHistory({ requestId: 2, path, previousRevision })).toEqual({
			requestId: 2,
			revision: previousRevision,
		});
		await appendFile(path, appended.slice(0, 10));
		expect(await readViewerHistory({ requestId: 3, path, previousRevision })).toEqual({
			requestId: 3,
			revision: previousRevision,
		});
		await appendFile(path, appended.slice(10));
		expect(await readViewerHistory({ requestId: 4, path, previousRevision })).toMatchObject({
			revision: expect.not.stringMatching(previousRevision),
			history: [{ message: { content: "question" } }],
		});
	} finally {
		await repository.close();
		await rm(rootDir, { recursive: true, force: true });
	}
});

it("原生查看器随待办快照更新和清空，损坏的待办不影响消息读取", async () => {
	const rootDir = await mkdtemp(join(import.meta.dirname, ".viewer-"));
	const repository = new FileConversationRepository({ rootDir });
	try {
		const sessionId = "child";
		await repository.create({ sessionId, createdAt: 1 });
		await repository.append(sessionId, 0, [
			{
				type: "message.appended",
				sessionId,
				turnId: "turn-1",
				timestamp: 2,
				message: { role: "user", content: "检查任务", timestamp: 2 },
			},
		]);
		const path = repository.resolveConversationPath(sessionId);
		async function appendTodos(revision: number, items: unknown) {
			await repository.execute(sessionId, revision, {
				type: "custom.append",
				entryId: `todo-${revision}`,
				customType: "todo_snapshot",
				data: { items, lockedBy: null },
				timestamp: "2026-07-28T00:00:00.000Z",
			});
		}
		const todo = { id: 1, content: "读取配置", status: "in_progress" };
		await appendTodos(1, [todo]);
		const first = await readViewerHistory({ requestId: 1, path });
		if ("error" in first) throw new Error(first.error);
		expect(first).toMatchObject({ history: [{ message: { content: "检查任务" } }], todoItems: [todo] });
		expect(first).not.toHaveProperty("document");
		expect(await readViewerHistory({ requestId: 2, path, previousRevision: first.revision })).toEqual({
			requestId: 2,
			revision: first.revision,
		});
		const done = { ...todo, status: "done" };
		await appendTodos(2, [done]);
		const updated = await readViewerHistory({ requestId: 3, path, previousRevision: first.revision });
		if ("error" in updated) throw new Error(updated.error);
		expect(updated).toMatchObject({ history: first.history, todoItems: [done] });
		await appendTodos(3, []);
		const cleared = await readViewerHistory({ requestId: 4, path, previousRevision: updated.revision });
		expect(cleared).toEqual({ requestId: 4, revision: expect.any(String), history: first.history });
		await appendTodos(4, [{ ...todo, status: "private-data" }]);
		const damaged = await readViewerHistory({ requestId: 5, path });
		expect(damaged).toEqual({
			requestId: 5,
			revision: expect.any(String),
			history: first.history,
			todoReadFailed: true,
		});
	} finally {
		await repository.close();
		await rm(rootDir, { recursive: true, force: true });
	}
});

it("opens native and legacy snapshots off-thread without changing files and recovers from a bad path", async () => {
	const packageDir = fileURLToPath(new URL("../../", import.meta.url));
	const rootDir = await mkdtemp(join(import.meta.dirname, ".viewer-worker-"));
	const repository = new FileConversationRepository({ rootDir });
	const viewer = new SessionHistoryViewer(
		(error) => {
			throw error;
		},
		() => new Worker(join(rootDir, "bundle", "session-history-worker.js")),
	);
	try {
		const config = await readFile(join(packageDir, "vite.main.config.ts"), "utf8");
		expect(config).toContain(
			'"session-history-worker": resolve(process.cwd(), "src/main/session-history-worker.ts")',
		);
		await build({
			configFile: false,
			logLevel: "silent",
			build: {
				lib: {
					entry: fileURLToPath(new URL("./session-history-worker.ts", import.meta.url)),
					formats: ["es"],
					fileName: () => "session-history-worker.js",
				},
				outDir: join(rootDir, "bundle"),
				minify: false,
				rolldownOptions: { platform: "node", external: [/^node:/, /^@tengen\//] },
			},
		});
		const sessionId = "worker";
		await repository.create({ sessionId, createdAt: 1 });
		await repository.append(sessionId, 0, [
			{
				type: "message.appended",
				sessionId,
				turnId: "t1",
				timestamp: 2,
				message: { role: "user", content: "native question", timestamp: 2 },
			},
		]);
		const native = repository.resolveConversationPath(sessionId);
		const original = await readFile(native, "utf8");
		const legacy = join(rootDir, "legacy.jsonl");
		const timestamp = "2026-01-01T00:00:00.000Z";
		const text = [
			{ type: "session", version: 3, id: "legacy", cwd: rootDir, timestamp },
			{
				type: "message",
				id: "user-1",
				parentId: null,
				timestamp,
				message: { role: "user", content: "legacy question", timestamp: 2 },
			},
		]
			.map((record) => JSON.stringify(record))
			.join("\n");
		await writeFile(legacy, text);
		await expect(viewer.open(join(rootDir, "missing.jsonl"))).rejects.toThrow(/history reader/);
		const [a, b] = await Promise.all([viewer.open(native), viewer.open(legacy)]);
		expect(a.history).toMatchObject([{ message: { role: "user", content: "native question" } }]);
		expect(b.history).toMatchObject([{ message: { role: "user", content: "legacy question" } }]);
		expect(Object.keys(a)).toEqual(["history"]);
		expect(await readFile(native, "utf8")).toBe(original);
		const body = `正文 ${"x".repeat(2 * 1024 * 1024)}`;
		const base = { sessionId, turnId: "t1", timestamp: 4, type: "message.appended" } as const;
		const toolEvents: MessageAppendedEvent[] = [
			{
				...base,
				message: {
					role: "assistant",
					model: "sample",
					provider: "openai",
					api: "openai-responses",
					stopReason: "toolUse",
					timestamp: 4,
					usage: {
						input: 1,
						output: 1,
						totalTokens: 2,
						cacheRead: 0,
						cacheWrite: 0,
						cost: { input: 0, output: 0, total: 0, cacheRead: 0, cacheWrite: 0 },
					},
					content: [{ type: "toolCall", id: "call", name: "read", arguments: {} }],
				},
			},
			{
				...base,
				message: {
					role: "toolResult",
					toolName: "read",
					toolCallId: "call",
					timestamp: 5,
					isError: false,
					content: [{ type: "text", text: body }],
				},
			},
		];
		await repository.append(sessionId, 1, toolEvents);
		await expect(viewer.readSummary(join(rootDir, "missing.jsonl"), rootDir, 99)).resolves.toBeUndefined();
		const damaged = repository.resolveConversationPath("damaged");
		await writeFile(damaged, "invalid json\n");
		await expect(viewer.readSummary(damaged, rootDir, 99)).resolves.toBeUndefined();
		const summary = await viewer.readSummary(native, rootDir, 99);
		expect(summary).toMatchObject({
			id: sessionId,
			path: native,
			cwd: rootDir,
			firstMessage: "native question",
			createdAt: 1,
			modifiedAt: 4,
		});
		expect(JSON.stringify(summary).length).toBeLessThan(4096);
		const opened = await viewer.openWindow(native, join(rootDir, "cache"));
		if (!opened) throw new Error("No indexed snapshot from worker");
		expect(opened.tail.deferredTools).toEqual(["call"]);
		expect(JSON.stringify(opened).length).toBeLessThan(8192);
		expect(await viewer.readPage(opened.handleId, 0)).toEqual(opened.tail);
		expect(await viewer.readToolText(opened.handleId, "call")).toBe(body);
		viewer.closeWindow(opened.handleId);
		await expect(viewer.readPage(opened.handleId, 0)).rejects.toThrow(/Invalid history page/);
		expect(await readFile(legacy, "utf8")).toBe(text);

		// 跨线程加载产品投影，验证打包后的公开入口也能解析只有待办的子会话。
		const childId = "child-worker";
		const todo = { id: 1, content: "核对变更", status: "pending" };
		await repository.create({ sessionId: childId, createdAt: 1 });
		await repository.execute(childId, 0, {
			type: "custom.append",
			entryId: "todo-1",
			customType: "todo_snapshot",
			data: { items: [todo], lockedBy: null },
			timestamp,
		});
		const childPath = repository.resolveConversationPath(childId);
		await repository.execute(childId, 1, {
			type: "custom.append",
			entryId: "large",
			customType: "state",
			data: "x".repeat(1024 * 1024),
			timestamp,
		});
		const cacheDir = join(rootDir, "cache");
		expect(await viewer.openWindow(childPath, cacheDir)).toBeUndefined();
		expect(await viewer.open(childPath, "preview")).toEqual({ history: [] });
		expect(await viewer.open(childPath)).toEqual({
			history: [],
			todoItems: [todo],
		});
		expect(await viewer.openWindow(childPath, cacheDir)).toBeUndefined();
		await repository.append(childId, 0, [
			{
				...base,
				sessionId: childId,
				message: { role: "user", content: "new", timestamp: 5 },
			} satisfies MessageAppendedEvent,
		]);
		expect(await viewer.open(childPath, "preview")).toMatchObject({ history: [{ message: { content: "new" } }] });
	} finally {
		viewer.reset();
		await repository.close();
		await rm(rootDir, { recursive: true, force: true });
	}
}, 30_000);
