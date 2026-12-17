import { existsSync } from "node:fs";
import { appendFile, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageAppendedEvent, TurnCompletedEvent, TurnStartedEvent } from "@tengen/runtime-core/kernel";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	ConversationOwnershipConflictError,
	FileConversationOwnershipManager,
	FileConversationRepository,
	FileConversationRuntimeSessionCatalog,
	FileConversationRuntimeSessionFileHistoryReader,
} from "../../src/conversation/index.js";

const temporaryRoots: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

describe("Greenfield runtime session services", () => {
	it("keeps sidebar ordering based on message activity when a session file is touched while opening", async () => {
		const rootDir = await createTemporaryRoot();
		const cwd = join(rootDir, "workspace");
		const repository = new FileConversationRepository({ rootDir });
		await repository.create({ sessionId: "older", createdAt: 10, cwd });
		await repository.append("older", 0, [
			started("older", 100),
			userMessage("older", "older question", 110),
			assistantMessage("older", "older answer", 120),
			completed("older", 130),
		]);
		await repository.create({ sessionId: "newer", createdAt: 20, cwd });
		await repository.append("newer", 0, [
			started("newer", 200),
			userMessage("newer", "newer question", 210),
			assistantMessage("newer", "newer answer", 220),
			completed("newer", 230),
		]);
		const olderPath = repository.resolveConversationPath("older");
		await repository.close();

		// Import/resume may rewrite or touch the file without adding a new message. That
		// storage detail must not make a merely opened conversation look newly active.
		const touchedAt = new Date("2030-01-01T00:00:00.000Z");
		await utimes(olderPath, touchedAt, touchedAt);

		const catalog = new FileConversationRuntimeSessionCatalog();
		const sessions = await catalog.listSessions(cwd, rootDir);

		expect(sessions.map(({ id, modifiedAt }) => ({ id, modifiedAt }))).toEqual([
			{ id: "newer", modifiedAt: 220 },
			{ id: "older", modifiedAt: 120 },
		]);
	});

	it("reports the header creation time, unaffected by later replies or file rewrites", async () => {
		const rootDir = await createTemporaryRoot();
		const cwd = join(rootDir, "workspace");
		const repository = new FileConversationRepository({ rootDir });
		await repository.create({ sessionId: "created-early", createdAt: 10, cwd });
		await repository.append("created-early", 0, [
			started("created-early", 500),
			userMessage("created-early", "late reply", 510),
			completed("created-early", 520),
		]);
		const sessionPath = repository.resolveConversationPath("created-early");
		await repository.close();
		const touchedAt = new Date("2030-01-01T00:00:00.000Z");
		await utimes(sessionPath, touchedAt, touchedAt);

		const [session] = await new FileConversationRuntimeSessionCatalog().listSessions(cwd, rootDir);

		expect(session).toMatchObject({ id: "created-early", createdAt: 10, modifiedAt: 510 });
	});

	it("falls back to file modification time when a session has no conversation messages", async () => {
		const rootDir = await createTemporaryRoot();
		const cwd = join(rootDir, "workspace");
		const repository = new FileConversationRepository({ rootDir });
		await repository.create({ sessionId: "empty", createdAt: 10, cwd });
		const sessionPath = repository.resolveConversationPath("empty");
		await repository.close();
		const touchedAt = new Date("2026-08-27T12:00:00.000Z");
		await utimes(sessionPath, touchedAt, touchedAt);

		const catalog = new FileConversationRuntimeSessionCatalog();
		const [session] = await catalog.listSessions(cwd, rootDir);

		expect(session?.modifiedAt).toBe(touchedAt.getTime());
	});

	it("reuses a parsed session summary until the file changes, then re-reads it", async () => {
		const rootDir = await createTemporaryRoot();
		const cwd = join(rootDir, "workspace");
		const repository = new FileConversationRepository({ rootDir });
		await repository.create({ sessionId: "cached", createdAt: 10, cwd });
		await repository.append("cached", 0, [started("cached", 100), userMessage("cached", "alpha question", 110)]);
		const sessionPath = repository.resolveConversationPath("cached");
		await repository.close();
		// 固定到整秒，后面才能把修改时间原样还原（文件系统的亚毫秒精度经 utimes 会丢失）。
		const pinned = new Date("2030-01-01T00:00:00.000Z");
		await utimes(sessionPath, pinned, pinned);
		const catalog = new FileConversationRuntimeSessionCatalog();
		expect((await catalog.listSessions(cwd, rootDir))[0]?.firstMessage).toBe("alpha question");

		// 同样大小、同样修改时间的改写：摘要直接复用缓存，不重新解析文件。
		const original = await readFile(sessionPath, "utf8");
		await writeFile(sessionPath, original.replace("alpha question", "bravo question"));
		await utimes(sessionPath, pinned, pinned);
		expect((await catalog.listSessions(cwd, rootDir))[0]?.firstMessage).toBe("alpha question");

		// 内容变长（大小变化）：缓存失效，读到最新内容。
		await writeFile(sessionPath, original.replace("alpha question", "charlie question"));
		await utimes(sessionPath, pinned, pinned);
		expect((await catalog.listSessions(cwd, rootDir))[0]?.firstMessage).toBe("charlie question");
	});

	it("跨目录实例恢复大会话摘要，在线追加只复用已提交文档，缓存损坏则回退", async () => {
		const root = await createTemporaryRoot();
		const id = "summary";
		const repository = new FileConversationRepository({ rootDir: root });
		await repository.create({ sessionId: id, createdAt: 10 });
		await repository.append(id, 0, [userMessage(id, "first", 11)]);
		await repository.execute(id, null, {
			type: "custom.append",
			entryId: "large",
			customType: "metadata",
			data: "x".repeat(1024 * 1024),
			timestamp: new Date(11).toISOString(),
		});
		await repository.close();
		let saved: unknown;
		let coldBytes = 0;
		const cold = async (path: string, cwd: string, modified: number) => {
			const { readSessionHistoryInfo } = await import(
				"../../src/conversation/file-conversation-session-services.js"
			);
			coldBytes += (await stat(path)).size;
			return readSessionHistoryInfo(path, cwd, modified);
		};
		const restart = async () => {
			vi.resetModules();
			const { FileConversationRuntimeSessionCatalog: Catalog } = await import("../../src/conversation/index.js");
			return new Catalog({
				readColdSummary: cold,
				summaryCache: {
					async read() {
						return saved;
					},
					async write(_path, _cwd, value) {
						saved = JSON.parse(JSON.stringify(value));
					},
				},
			});
		};
		const catalog = await restart();
		const [first, parallel] = await Promise.all([catalog.listSessions(root, root), catalog.listSessions(root, root)]);
		expect(first).toMatchObject([{ firstMessage: "first", modifiedAt: 11 }]);
		expect(parallel).toEqual(first);
		expect(saved).toBeDefined();
		expect(coldBytes).toBe((await stat(first[0].path)).size);
		coldBytes = 0;
		const resumed = await restart();
		expect(await resumed.listSessions(root, root)).toEqual(first);
		expect(coldBytes).toBe(0);
		const { FileConversationRepository: Repository } = await import("../../src/conversation/index.js");
		const active = new Repository({ rootDir: root });
		await active.append(id, 1, [assistantMessage(id, "reply", 20)]);
		expect(await resumed.listSessions(root, root)).toMatchObject([{ lastMessagePreview: "reply", modifiedAt: 20 }]);
		expect(coldBytes).toBe(0);
		await active.close();
		saved = { version: 1, info: { id: "another" } };
		expect(await (await restart()).listSessions(root, root)).toMatchObject([{ id, lastMessagePreview: "reply" }]);
		expect(coldBytes).toBe((await stat(first[0].path)).size);
		const broken = new FileConversationRuntimeSessionCatalog({ readColdSummary: async () => undefined });
		expect(await broken.listSessions(join(root, "invalid"), root)).toEqual([]);
		const unavailable = new FileConversationRuntimeSessionCatalog({
			readColdSummary: async () => {
				throw new Error("thread unavailable");
			},
			summaryCache: {
				read: async () => Promise.reject(new Error("cache read")),
				write: async () => Promise.reject(new Error("cache write")),
			},
		});
		expect(await unavailable.listSessions(join(root, "fallback"), root)).toMatchObject([
			{ id, lastMessagePreview: "reply" },
		]);
	});

	it("平铺多个目录时限制冷摘要读取并发，单个失败不阻塞其余会话", async () => {
		const roots = await Promise.all([createTemporaryRoot(), createTemporaryRoot()]);
		for (const root of roots) {
			for (let i = 0; i < 5; i++) await writeFile(join(root, `${i}.conversation.jsonl`), Buffer.alloc(300_000));
		}
		let live = 0;
		let peak = 0;
		let processed = 0;
		const catalog = new FileConversationRuntimeSessionCatalog({
			async readColdSummary(path, cwd) {
				peak = Math.max(peak, ++live);
				await new Promise<void>((resolve) => setImmediate(resolve));
				live--;
				if (++processed === 1) return undefined;
				return { path, cwd, id: path, firstMessage: "test", modifiedAt: 1 };
			},
		});
		const sessions = (await Promise.all(roots.map((root) => catalog.listSessions(root, root)))).flat();
		expect(sessions).toHaveLength(9);
		expect(peak).toBeLessThanOrEqual(4);
	});

	it("lists, reads, renames and deletes conversation artifacts without exposing storage details", async () => {
		const rootDir = await createTemporaryRoot();
		const cwd = join(rootDir, "workspace");
		const repository = new FileConversationRepository({ rootDir });
		const sessionId = "greenfield/session";
		await repository.create({ sessionId, createdAt: 100, agentId: "reviewer" });
		await repository.append(sessionId, 0, [
			started(sessionId),
			userMessage(sessionId, "hello"),
			assistantMessage(sessionId, "world"),
			completed(sessionId),
		]);
		const stored = await repository.load(sessionId);
		await repository.saveSnapshot(sessionId, {
			sessionId,
			version: stored.version,
			messages: stored.messages,
			createdAt: 200,
		});
		const sessionPath = repository.resolveConversationPath(sessionId);
		const snapshotPath = sessionPath.replace(/\.conversation\.jsonl$/, ".snapshot.json");
		await repository.close();
		await writeFile(join(rootDir, "corrupt.conversation.jsonl"), "not-json\n", "utf8");

		const catalog = new FileConversationRuntimeSessionCatalog({
			roots: [{ cwd, sessionDir: rootDir }],
			artifactCleaner: {
				deleteSessionArtifacts: vi.fn(async (deletedSessionId) => {
					expect(deletedSessionId).toBe(sessionId);
				}),
			},
		});
		const reader = new FileConversationRuntimeSessionFileHistoryReader();

		expect(await catalog.listProjects()).toEqual([{ cwd, sessionCount: 1 }]);
		expect(await catalog.listSessions(cwd, rootDir)).toEqual([
			expect.objectContaining({
				id: sessionId,
				path: sessionPath,
				agentId: "reviewer",
				cwd,
				firstMessage: "hello",
				lastMessagePreview: "world",
			}),
		]);
		expect(await catalog.ownsSession(sessionPath)).toBe(true);
		expect(reader.canRead(sessionPath)).toBe(true);
		expect(reader.read(sessionPath).history).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "message",
					message: expect.objectContaining({ role: "user", content: "hello" }),
				}),
			]),
		);

		await catalog.renameSession(sessionPath, "renamed");
		expect((await catalog.listSessions(cwd, rootDir))[0]?.name).toBe("renamed");

		await catalog.deleteSessionArtifacts(sessionPath);
		expect(existsSync(sessionPath)).toBe(false);
		expect(existsSync(`${sessionPath}.lock`)).toBe(false);
		expect(existsSync(`${sessionPath}.owner.lock`)).toBe(false);
		expect(existsSync(snapshotPath)).toBe(false);
	});

	it("读取文档与历史共享同一版缓存，单独追加扩展快照也会刷新历史引用", async () => {
		const rootDir = await createTemporaryRoot();
		const repository = new FileConversationRepository({ rootDir });
		const sessionId = "child";
		const reader = new FileConversationRuntimeSessionFileHistoryReader();
		await repository.create({ sessionId, createdAt: 1 });
		const path = repository.resolveConversationPath(sessionId);
		try {
			await repository.append(sessionId, 0, [userMessage(sessionId, "start")]);
			const initial = reader.read(path);
			expect(Object.keys(initial)).toEqual(["history"]);
			const before = reader.readWithDocument(path);
			expect(before.history).toBe(initial.history);
			expect(before.document.identity.sessionId).toBe(sessionId);
			await repository.execute(sessionId, null, {
				type: "custom.append",
				entryId: "state-1",
				customType: "extension_state",
				data: { done: true },
				timestamp: "2026-07-28T00:00:00.000Z",
			});
			const after = reader.readWithDocument(path);
			expect(after.document.activeLeafId).toBe("state-1");
			expect(after.document.entries.at(-1)).toMatchObject({ data: { done: true } });
			expect(after.history).toEqual(initial.history);
			expect(after.history).not.toBe(initial.history);
			expect(reader.read(path).history).toBe(after.history);
			expect(reader.readWithDocument(path).document).toBe(after.document);
		} finally {
			await repository.close();
		}
	});

	it("reads only appended records of a watched session and keeps the history identity while unchanged", async () => {
		const rootDir = await createTemporaryRoot();
		const sessionId = "watched";
		const repository = new FileConversationRepository({ rootDir });
		await repository.create({ sessionId, createdAt: 10 });
		const first = await repository.append(sessionId, 0, [
			started(sessionId, 100),
			userMessage(sessionId, "first question", 110),
			assistantMessage(sessionId, "first answer", 120),
			completed(sessionId, 130),
		]);
		const sessionPath = repository.resolveConversationPath(sessionId);
		const firstText = await readFile(sessionPath, "utf8");
		await repository.append(sessionId, first.version, [
			{ ...started(sessionId, 200), turnId: "turn-2" },
			{ ...userMessage(sessionId, "second question", 210), turnId: "turn-2" },
			{ ...assistantMessage(sessionId, "second answer", 220), turnId: "turn-2" },
			{ ...completed(sessionId, 230), turnId: "turn-2" },
		]);
		await repository.close();
		const fullText = await readFile(sessionPath, "utf8");
		const expected = new FileConversationRuntimeSessionFileHistoryReader().read(sessionPath).history;
		const appended = fullText.slice(firstText.length);
		const cut = Math.floor(appended.indexOf("\n") / 2);

		await writeFile(sessionPath, firstText, "utf8");
		const reader = new FileConversationRuntimeSessionFileHistoryReader();
		const initial = reader.read(sessionPath).history;
		expect(reader.read(sessionPath).history).toBe(initial);

		const initialDocument = reader.readWithDocument(sessionPath).document;
		// A writer caught mid-record: the half line is not parsed yet.
		await appendFile(sessionPath, appended.slice(0, cut), "utf8");
		expect(reader.read(sessionPath).history).toBe(initial);

		expect(reader.readWithDocument(sessionPath).document).toBe(initialDocument);
		await appendFile(sessionPath, appended.slice(cut), "utf8");
		const grown = reader.read(sessionPath).history;
		expect(grown).not.toBe(initial);
		expect(grown).toEqual(expected);
		const snapshot = reader.readWithDocument(sessionPath);
		expect(snapshot.history).toBe(grown);
		expect(snapshot.document.entries.length).toBeGreaterThan(initialDocument.entries.length);

		// Any rewrite other than an append falls back to a whole read.
		await writeFile(sessionPath, firstText, "utf8");
		expect(reader.read(sessionPath).history).toEqual(initial);
	});

	it("keeps the session file when auxiliary artifact cleanup fails so deletion can be retried", async () => {
		const rootDir = await createTemporaryRoot();
		const repository = new FileConversationRepository({ rootDir });
		const sessionId = "retryable-cleanup";
		await repository.create({ sessionId, createdAt: 100 });
		const sessionPath = repository.resolveConversationPath(sessionId);
		await repository.close();
		const catalog = new FileConversationRuntimeSessionCatalog({
			artifactCleaner: {
				deleteSessionArtifacts: async () => {
					throw new Error("artifact cleanup failed");
				},
			},
		});

		await expect(catalog.deleteSessionArtifacts(sessionPath)).rejects.toThrow("artifact cleanup failed");
		expect(existsSync(sessionPath)).toBe(true);
	});

	it("rejects lifecycle writes while another process-lifetime owner holds the conversation", async () => {
		const rootDir = await createTemporaryRoot();
		const repository = new FileConversationRepository({ rootDir });
		const sessionId = "owned-session";
		await repository.create({ sessionId, createdAt: 100 });
		const sessionPath = repository.resolveConversationPath(sessionId);
		await repository.close();

		const ownershipManager = new FileConversationOwnershipManager();
		const owner = await ownershipManager.acquire(sessionPath);
		const catalog = new FileConversationRuntimeSessionCatalog({ ownershipManager });
		try {
			await expect(catalog.renameSession(sessionPath, "blocked")).rejects.toBeInstanceOf(
				ConversationOwnershipConflictError,
			);
			await expect(catalog.deleteSessionArtifacts(sessionPath)).rejects.toBeInstanceOf(
				ConversationOwnershipConflictError,
			);
			expect(existsSync(sessionPath)).toBe(true);
		} finally {
			await owner.release();
		}

		await catalog.deleteSessionArtifacts(sessionPath);
		expect(existsSync(sessionPath)).toBe(false);
	});
});

async function createTemporaryRoot(): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "tengen-runtime-session-services-"));
	temporaryRoots.push(root);
	return root;
}

function started(sessionId: string, timestamp = 1): TurnStartedEvent {
	return {
		type: "turn.started",
		sessionId,
		turnId: "turn-1",
		snapshotId: "snapshot-1",
		timestamp,
	};
}

function userMessage(sessionId: string, text: string, timestamp = 2): MessageAppendedEvent {
	return {
		type: "message.appended",
		sessionId,
		turnId: "turn-1",
		message: { role: "user", content: text, timestamp },
		timestamp,
	};
}

function assistantMessage(sessionId: string, text: string, timestamp = 3): MessageAppendedEvent {
	return {
		type: "message.appended",
		sessionId,
		turnId: "turn-1",
		message: {
			role: "assistant",
			content: [{ type: "text", text }],
			api: "openai-responses",
			provider: "openai",
			model: "test-model",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp,
		},
		timestamp,
	};
}

function completed(sessionId: string, timestamp = 4): TurnCompletedEvent {
	return {
		type: "turn.completed",
		sessionId,
		turnId: "turn-1",
		stopReason: "stop",
		timestamp,
	};
}
