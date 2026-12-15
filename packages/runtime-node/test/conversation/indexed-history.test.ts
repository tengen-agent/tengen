import { createHash } from "node:crypto";
import {
	appendFile,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	symlink,
	truncate,
	utimes,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { ToolResultMessage } from "@tengen/ai";
import type { MessageAppendedEvent } from "@tengen/runtime-core/kernel";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	FileConversationRepository,
	FileConversationRuntimeSessionFileHistoryReader,
	openIndexedHistory,
	removeIndexedHistory,
} from "../../src/conversation/index.js";
import { pruneHistoryCache } from "../../src/conversation/indexed-history-cache.js";

const roots: string[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const sessionId = "history";
function user(index: number, content: string): MessageAppendedEvent {
	return {
		type: "message.appended",
		sessionId,
		turnId: `turn-${index}`,
		timestamp: index,
		message: { role: "user", content, timestamp: index },
	};
}

async function setup() {
	const rootDir = await mkdtemp(join(process.cwd(), ".test-index-"));
	roots.push(rootDir);
	const repo = new FileConversationRepository({ rootDir });
	await repo.create({ sessionId, createdAt: 1 });
	const path = repo.resolveConversationPath(sessionId);
	return {
		repo,
		path,
		cache: join(rootDir, "cache"),
		reader: new FileConversationRuntimeSessionFileHistoryReader({ cacheEntries: 0 }),
	};
}

function cachePath(cache: string, path: string) {
	return join(cache, createHash("sha256").update(path).digest("hex"));
}

async function traceReads(path: string, afterFirstRead?: () => Promise<void>) {
	const handle = await open(path, "r");
	const prototype: {
		read(buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }>;
	} = Object.getPrototypeOf(handle);
	await handle.close();
	const original = prototype.read;
	const reads = vi.spyOn(prototype, "read");
	if (afterFirstRead) {
		reads.mockImplementationOnce(async function (this: typeof prototype, ...args) {
			const result = await original.apply(this, args);
			await afterFirstRead();
			return result;
		});
	}
	return reads;
}

function result(toolName: string, text: string, patch: Partial<ToolResultMessage> = {}): MessageAppendedEvent {
	return {
		type: "message.appended",
		sessionId,
		turnId: "turn-1",
		timestamp: 20,
		messageId: `msg-${toolName}`,
		message: {
			role: "toolResult",
			toolName,
			toolCallId: `call-${toolName}`,
			timestamp: 17,
			isError: false,
			content: [{ type: "text", text }],
			...patch,
		},
	};
}

describe("indexed history", () => {
	it("skips indexed large text bytes even between adjacent rows, then restores the original on demand", async () => {
		const { repo, path, cache, reader } = await setup();
		const large = `${"🐾".repeat(16_384)}x`;
		await repo.append(sessionId, 0, [
			user(1, "before"),
			result("read", large),
			user(2, "after"),
			result("grep", large),
			result("glob", large),
			result("dir_tree", large),
		]);
		await repo.close();
		const complete = reader.read(path).history;
		for (let pass = 0; pass < 2; pass++) {
			const index = await openIndexedHistory(path, cache);
			if (!index) throw new Error("Missing index");
			const reads = await traceReads(path);
			const page = await index.read(0, 6, { deferToolText: true });
			expect(reads.mock.calls.reduce((sum, call) => sum + call[2], 0)).toBe(index.sizes[0] + index.sizes[2]);
			expect(index.records.map((record) => !!record.deferredText)).toEqual([false, true, false, true, true, true]);
			expect(page).toStrictEqual(
				complete.map((row) =>
					row.type === "message" && row.message.role === "toolResult"
						? { ...row, message: { ...row.message, content: [{ type: "text", text: "" }] } }
						: row,
				),
			);
			reads.mockClear();
			expect(await index.read(1, 2, { deferToolText: true })).toEqual([page[1]]);
			expect(reads.mock.calls).toHaveLength(0);
			expect(await index.read(1, 2)).toStrictEqual([complete[1]]);
			expect(reads.mock.calls.reduce((sum, call) => sum + call[2], 0)).toBe(index.sizes[1]);
			reads.mockRestore();
			expect(await index.read(0, 6)).toStrictEqual(complete);
			if (pass === 1) {
				await appendFile(path, "{");
				await expect(index.read(1, 2, { deferToolText: true })).rejects.toThrow(/Stale/);
			}
		}
	});

	it("keeps errors, details, mixed content, non-allowlisted tools and exactly 64 KiB inline", async () => {
		const { repo, path, cache, reader } = await setup();
		const boundary = "x".repeat(64 * 1024);
		const large = `${boundary}x`;
		const text = { type: "text" as const, text: large };
		await repo.append(sessionId, 0, [
			result("read", boundary),
			result("grep", large, { isError: true }),
			result("glob", large, { details: {} }),
			result("dir_tree", large, { content: [text, { type: "image", data: "eA==", mimeType: "image/png" }] }),
			result("read", large, { content: [text, text] }),
			result("bash", large),
			result("mcp.read", large),
		]);
		await repo.close();
		const index = await openIndexedHistory(path, cache);
		if (!index) throw new Error("Missing index");
		expect(index.records.filter((record) => record.deferredText)).toEqual([]);
		expect(await index.read(0, index.count, { deferToolText: true })).toStrictEqual(reader.read(path).history);
	});
	it("touches only the cache directory on open and random reads, and prunes orphan segments on publication", async () => {
		const { repo, path, cache } = await setup();
		await repo.append(sessionId, 0, [user(1, "hello")]);
		await openIndexedHistory(path, cache);
		const dir = cachePath(cache, path);
		const manifest = join(dir, "manifest.json");
		const before = await stat(manifest, { bigint: true });
		const old = new Date(100000);
		await utimes(dir, old, old);
		const index = await openIndexedHistory(path, cache);
		expect((await stat(dir)).mtimeMs).toBeGreaterThan(old.getTime());
		await utimes(dir, old, old);
		expect(await index?.read(0, 1)).toHaveLength(1);
		expect((await stat(dir)).mtimeMs).toBeGreaterThan(old.getTime());
		expect((await stat(manifest, { bigint: true })).mtimeNs).toBe(before.mtimeNs);
		const orphan = join(dir, `${"0".repeat(64)}.idx`);
		await writeFile(orphan, "stale");
		await repo.append(sessionId, 1, [user(2, "next")]);
		await repo.close();
		expect((await openIndexedHistory(path, cache))?.count).toBe(2);
		await expect(stat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("keeps recent indexes within a small global budget and preserves the source and unrelated files", async () => {
		const a = await setup();
		const b = await setup();
		for (const { repo } of [a, b]) {
			await repo.append(sessionId, 0, [user(1, "private")]);
			await repo.close();
		}
		const { cache } = a;
		const [first, second] = await Promise.all([openIndexedHistory(a.path, cache), openIndexedHistory(b.path, cache)]);
		const hot = cachePath(cache, a.path);
		const cold = cachePath(cache, b.path);
		const bytes = (
			await Promise.all((await readdir(hot)).map(async (name) => (await stat(join(hot, name))).size))
		).reduce((n, m) => n + m, 0);
		expect(bytes).toBeGreaterThan(0);
		const unrelated = join(cache, "unrelated");
		await mkdir(unrelated);
		await writeFile(join(unrelated, "manifest.json"), "not a cache");
		await writeFile(join(cold, "notes.txt"), "unmanaged");
		await utimes(hot, new Date(1_000_000), new Date(1_000_000));
		await utimes(cold, new Date(2_000_000), new Date(2_000_000));
		expect(await first?.read(0, 1)).toHaveLength(1);
		await pruneHistoryCache(cache, bytes);
		expect(await readdir(cold)).toEqual(["notes.txt"]);
		expect(await readdir(hot)).toContain("manifest.json");
		expect(await second?.read(0, 1)).toEqual(b.reader.read(b.path).history);
		await pruneHistoryCache(cache, 1);
		await expect(stat(hot)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(join(unrelated, "manifest.json"), "utf8")).toBe("not a cache");
		expect(await first?.read(0, 1)).toEqual(a.reader.read(a.path).history);
	});

	it("removes only the session cache without following metadata or directory links", async () => {
		const left = await setup();
		const right = await setup();
		await Promise.all([left.repo.close(), right.repo.close()]);
		const original = await readFile(left.path);
		const { cache } = left;
		await openIndexedHistory(left.path, cache);
		await openIndexedHistory(right.path, cache);
		const leftDir = cachePath(cache, left.path);
		const rightDir = cachePath(cache, right.path);
		await writeFile(join(leftDir, "manifest.json"), JSON.stringify({ path: rightDir, segments: [left.path] }));
		await removeIndexedHistory(left.path, cache);
		await removeIndexedHistory(left.path, cache);
		expect(await readdir(rightDir)).toContain("manifest.json");
		await expect(stat(leftDir)).rejects.toMatchObject({ code: "ENOENT" });
		await symlink(rightDir, leftDir, "junction");
		await removeIndexedHistory(left.path, cache);
		expect(await readdir(rightDir)).toContain("manifest.json");
		expect(await readFile(left.path)).toEqual(original);
		const linkedRoot = `${cache}-link`;
		await symlink(cache, linkedRoot, "junction");
		await removeIndexedHistory(right.path, linkedRoot);
		await pruneHistoryCache(linkedRoot, 1);
		expect(await readdir(rightDir)).toContain("manifest.json");
		await rm(right.path);
		await removeIndexedHistory(right.path, cache);
		await expect(stat(rightDir)).rejects.toMatchObject({ code: "ENOENT" });
	});
	it("reopens a large conversation from offsets and reads both ends without loading the middle", async () => {
		const { repo, path, cache, reader } = await setup();
		const secret = "hidden-content-仅在源文件";
		await repo.append(
			sessionId,
			0,
			Array.from({ length: 100 }, (_, i) => ({
				...user(i, `${"导".repeat(128)}${secret}${i}-${"x".repeat(32768)}`),
				messageId: `m-${i}`,
			})),
		);
		await repo.close();
		const original = await readFile(path);
		const expected = reader.read(path).history;
		const first = await openIndexedHistory(path, cache);
		expect(first?.count).toBe(100);
		const reads = await traceReads(path);
		const reopened = await openIndexedHistory(path, cache);
		if (!reopened) throw new Error("missing index");
		expect(reopened.snapshotId).toBe(first?.snapshotId);
		expect(reopened.records[99]).toMatchObject({
			type: "message",
			role: "user",
			entryId: "event-100",
			messageId: "m-99",
			userText: "导".repeat(128),
			timestamp: 99,
			turnId: "turn-99",
			hasTimestamp: true,
		});
		// 打开仅核对头尾样本；翻页请求的原文件字节数由记录大小决定，不随历史总量增长。
		const bytes = () => reads.mock.calls.reduce((sum, call) => sum + call[2], 0);
		expect(bytes()).toBeLessThanOrEqual(12 * 1024);
		reads.mockClear();
		expect(await reopened.read(98, 100)).toEqual(expected.slice(98));
		expect(bytes()).toBe(reopened.sizes[98] + reopened.sizes[99]);
		expect(bytes()).toBeLessThan(original.length / 40);
		reads.mockRestore();
		expect(await reopened.read(0, 2)).toEqual(expected.slice(0, 2));
		expect(await reopened.read(26, 27)).toEqual(expected.slice(26, 27));
		expect(await reopened.read(0, 0)).toEqual([]);
		await expect(reopened.read(-1, 1)).rejects.toThrow(RangeError);
		await expect(reopened.read(1, 101)).rejects.toThrow(RangeError);
		expect((await readFile(path)).equals(original)).toBe(true);
		let indexBytes = 0;
		for (const name of await readdir(cache, { recursive: true })) {
			const file = join(cache, name);
			if (!(await stat(file)).isFile()) continue;
			const data = await readFile(file);
			expect(data.includes(secret)).toBe(false);
			indexBytes += data.length;
		}
		expect(indexBytes).toBeGreaterThan(0);
		expect(indexBytes).toBeLessThan(original.length / 10);
	});

	it("projects tools, timing, failures, branch changes and compaction identically across page boundaries", async () => {
		const { repo, path, cache, reader } = await setup();
		await repo.append(sessionId, 0, [
			user(1, "first"),
			{
				type: "message.appended",
				sessionId,
				turnId: "turn-1",
				timestamp: 2,
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "sensitive-assistant-output" },
						{ type: "toolCall", id: "call", name: "read", arguments: { path: "sensitive-tool-args" } },
						{ type: "toolCall", id: "design", name: "vetd_create", arguments: {} },
						{ type: "toolCall", id: "again", name: "read", arguments: {} },
					],
					api: "openai-responses",
					provider: "openai",
					model: "test",
					timestamp: 2,
					stopReason: "toolUse",
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
			},
			{
				type: "message.appended",
				sessionId,
				turnId: "turn-1",
				timestamp: 3,
				message: {
					role: "toolResult",
					toolCallId: "call",
					toolName: "read",
					content: [{ type: "text", text: `sensitive-tool-output${"x".repeat(300000)}` }],
					timestamp: 3,
					isError: false,
				},
			},
			{
				type: "context.appended",
				sessionId,
				turnId: "turn-1",
				timestamp: 4,
				record: {
					type: "tengen.tool_timing",
					content: "",
					display: false,
					modelVisible: false,
					metadata: { toolCallId: "call", toolName: "read", startedAt: 3, durationMs: 1, phases: [] },
				},
			},
			{
				type: "turn.failed",
				sessionId,
				turnId: "turn-1",
				timestamp: 5,
				error: { code: "AI_TRANSPORT_FAILED", message: "failure", origin: "provider", retryable: false },
			},
			{
				type: "context.compacted",
				sessionId,
				timestamp: 6,
				record: {
					summary: "summary",
					summaryMessage: { role: "user", content: "summary", timestamp: 6 },
					firstKeptEntryId: "event-1",
					tokensBefore: 10,
					reason: "manual",
				},
			},
			user(2, "first version"),
		]);
		const verify = async () => {
			const indexed = await openIndexedHistory(path, cache);
			if (!indexed) throw new Error("Missing branch index");
			const expected = reader.read(path).history;
			expect(indexed.count).toBe(expected.length);
			for (let i = expected.length - 1; i >= 0; i--) expect(await indexed.read(i, i + 1)).toEqual([expected[i]]);
			expect(indexed.records[1]).toMatchObject({
				hasModel: true,
				model: { provider: "openai", id: "test" },
				timestamp: 2,
				toolCallIds: ["call", "design", "again"],
				toolNames: ["read", "vetd_create"],
			});
			const assistant = expected[1];
			if (assistant.type !== "message" || assistant.message.role !== "assistant")
				throw new Error("Expected assistant");
			expect(indexed.records[1].usage).toEqual(assistant.message.usage);
			expect(indexed.records[1].userText).toBeUndefined();
			expect(indexed.records[2].userText).toBeUndefined();
			expect(indexed.records.every((record) => record.role === "assistant" || record.toolNames === undefined)).toBe(
				true,
			);
			expect(indexed.records[3]).toMatchObject({ type: "tool_timing", toolCallId: "call" });
			expect(indexed.records[4]).toMatchObject({ type: "error", turnId: "turn-1" });
			return indexed;
		};
		const first = await verify();
		for (const name of await readdir(cache, { recursive: true })) {
			if (name.endsWith(".idx")) expect(await readFile(join(cache, name), "utf8")).not.toContain("sensitive-");
		}
		expect(first).toMatchObject({ documentRevision: 6, journalVersion: 7 });
		await repo.execute(sessionId, 6, { type: "active_leaf.set", entryId: "event-6" });
		await repo.append(sessionId, 7, [user(3, "second version")]);
		const second = await verify();
		expect(await second.read(6, 7)).toMatchObject([
			{ entryId: "event-8", branch: { siblings: ["event-7", "event-8"], index: 1 } },
		]);
		await repo.execute(sessionId, 8, { type: "branch.select", entryId: "event-7" });
		await repo.execute(sessionId, null, {
			type: "custom.append",
			entryId: "rejected",
			timestamp: new Date(9).toISOString(),
			customType: "prompt_rejected",
			data: { text: "rejected", error: "denied" },
		});
		const third = await verify();
		expect(third).toMatchObject({ documentRevision: 10, journalVersion: 8, activeLeafId: "rejected", count: 9 });
		await repo.close();
	});

	it.each(["native", "import", "continuation"] as const)(
		"indexes %s Seed entries by UTF-8 byte range",
		async (kind) => {
			const { repo, path, reader, cache } = await setup();
			await repo.close();
			const header = {
				recordType: "conversation.header",
				schemaVersion: 2,
				sessionId,
				createdAt: 1,
				...(kind === "continuation" ? { parentSessionPath: "origin", parentEntryId: "origin-entry" } : {}),
			};
			const entries = Array.from({ length: 32 }, (_, index) => ({
				id: `e-${index}`,
				type: "message",
				timestamp: new Date(index).toISOString(),
				parentId: index === 0 ? null : `e-${index - 1}`,
				turnId: `t-${index}`,
				message: { role: "user", timestamp: index, content: `文本 🐾 "\\\n{[]} ${"x".repeat(8192)}` },
			}));
			const seed = {
				recordType: kind === "native" ? "conversation.seed" : `conversation.${kind}.seed`,
				schemaVersion: 2,
				...(kind === "import"
					? { source: { format: "coding-agent-jsonl", path: "origin", sessionId: "origin", version: 3 } }
					: kind === "continuation"
						? {
								sourceSessionId: "origin",
								sourceSessionPath: "origin",
								sourceEntryId: "origin-entry",
								reason: "fork",
							}
						: {}),
				entries,
				activeLeafId: "e-31",
			};
			await writeFile(path, `${JSON.stringify(header)}\r\n${JSON.stringify(seed)}\r\n`);
			const expected = reader.read(path).history;
			for (let pass = 0; pass < 2; pass++) {
				const indexed = await openIndexedHistory(path, cache);
				expect(indexed?.count).toBe(32);
				expect(indexed?.sizes[24]).toBe(Buffer.byteLength(JSON.stringify(entries[24])));
				expect(await indexed?.read(23, 26)).toEqual(expected.slice(23, 26));
			}
		},
	);

	it("only replaces the trailing segment on append and falls back after destructive edits", async () => {
		const { repo, path, cache, reader } = await setup();
		await repo.append(
			sessionId,
			0,
			Array.from({ length: 520 }, (_, i) => user(i, `u${i}`)),
		);
		const view = await openIndexedHistory(path, cache);
		expect(view?.count).toBe(520);
		const segments = async () => (await readdir(cache, { recursive: true })).filter((name) => name.endsWith(".idx"));
		const initial = await segments();
		expect(initial.length).toBeGreaterThan(1);
		await repo.append(sessionId, 520, [user(520, "extra")]);
		const next = await openIndexedHistory(path, cache);
		expect(await next?.read(510, 521)).toEqual(reader.read(path).history.slice(510));
		const current = await segments();
		expect(current.filter((name) => initial.includes(name))).toHaveLength(initial.length - 1);
		await repo.execute(sessionId, 521, { type: "message.delete", entryId: "event-1" });
		await repo.close();
		expect(await openIndexedHistory(path, cache)).toBeUndefined();
		expect(reader.read(path).history).toHaveLength(520);
	});

	it("keeps the original page while writes continue without rescanning its prefix", async () => {
		const { repo, path, cache, reader } = await setup();
		await repo.append(
			sessionId,
			0,
			Array.from({ length: 64 }, (_, i) => user(i, `${i}-${"x".repeat(16 * 1024)}`)),
		);
		const expected = reader.read(path).history;
		const initial = await openIndexedHistory(path, cache);
		const reopened = await openIndexedHistory(path, cache);
		if (!initial || !reopened) throw new Error("Missing history index");
		const options = { allowAppendedSuffix: true };
		for (let i = 64; i < 67; i++) {
			await repo.append(sessionId, i, [user(i, `new-${i}`)]);
			await expect(initial.read(1, 2)).rejects.toThrow(/Stale/);
			const trace = await traceReads(path);
			const page = await reopened.read(31, 32, options);
			expect(trace.mock.calls.reduce((sum, call) => sum + call[2], 0)).toBeLessThanOrEqual(
				reopened.sizes[31] + 4 * 4096 + 2,
			);
			trace.mockRestore();
			expect(page).toStrictEqual([expected[31]]);
			expect(await initial.read(63, 64, options)).toStrictEqual([expected[63]]);
			expect(reopened.count).toBe(64);
			await expect(reopened.read(64, 65, options)).rejects.toThrow(RangeError);
		}
		await repo.close();
		expect((await openIndexedHistory(path, cache))?.count).toBe(67);
		await appendFile(path, "{");
		await expect(initial.read(31, 32, options)).rejects.toThrow(/Stale/);
	});

	it("checks the snapshot again after the record read, allowing a complete append but not an in-flight rewrite", async () => {
		const { repo, path, cache, reader } = await setup();
		await repo.append(sessionId, 0, [user(1, "original")]);
		const initial = await openIndexedHistory(path, cache);
		if (!initial) throw new Error("Missing index");
		const expected = reader.read(path).history;
		const options = { allowAppendedSuffix: true };
		const growth = await traceReads(path, async () => {
			await repo.append(sessionId, 1, [user(2, "new row")]);
		});
		expect(await initial.read(0, 1, options)).toStrictEqual(expected);
		growth.mockRestore();
		await repo.close();
		const current = await openIndexedHistory(path, cache);
		if (!current) throw new Error("Missing index");
		expect(current.count).toBe(2);
		const original = await readFile(path, "utf8");
		const rewrite = await traceReads(path, async () => {
			await writeFile(path, original.replace("original", "replaced"));
			await utimes(path, new Date(1), new Date(1));
		});
		await expect(current.read(0, 1, options)).rejects.toThrow(/Stale/);
		rewrite.mockRestore();
	});

	it("retains the original tool placeholder and rejects shrinking an observed suffix", async () => {
		const { repo, path, cache, reader } = await setup();
		await repo.append(sessionId, 0, [result("read", "x".repeat(262144))]);
		const before = reader.read(path).history;
		const index = await openIndexedHistory(path, cache);
		if (!index) throw new Error("Missing index");
		await repo.append(sessionId, 1, [user(2, "next")]);
		const middle = (await stat(path)).size;
		await repo.append(sessionId, 2, [user(3, "last")]);
		await repo.close();
		const trace = await traceReads(path);
		expect(await index.read(0, 1, { allowAppendedSuffix: true, deferToolText: true })).toMatchObject([
			{ message: { role: "toolResult", content: [{ type: "text", text: "" }] } },
		]);
		expect(trace.mock.calls.reduce((sum, call) => sum + call[2], 0)).toBeLessThanOrEqual(4 * 4096 + 2);
		trace.mockRestore();
		expect(await index.read(0, 1, { allowAppendedSuffix: true })).toStrictEqual(before);
		await truncate(path, middle);
		await expect(index.read(0, 1, { allowAppendedSuffix: true })).rejects.toThrow(/Stale/);
	});

	it.each(["replace", "truncate", "rewrite", "head+append", "tail+append", "middle+append"])(
		"rejects %s even when suffix appends are permitted",
		async (kind) => {
			const { repo, path, cache } = await setup();
			await repo.append(
				sessionId,
				0,
				Array.from({ length: 5 }, (_, i) => user(i, `start-${i}${"x".repeat(16384)}end-${i}`)),
			);
			await repo.close();
			const before = new Date("2020-01-01T00:00:00Z");
			await utimes(path, before, before);
			const index = await openIndexedHistory(path, cache);
			if (!index) throw new Error("Missing history index");
			const original = await readFile(path, "utf8");
			const extra = original.slice(original.lastIndexOf("\n", original.length - 2) + 1);
			if (kind === "replace") {
				await rename(path, `${path}.old`);
				await writeFile(path, original + extra);
			} else if (kind === "truncate") await truncate(path, Buffer.byteLength(original) - Buffer.byteLength(extra));
			else if (kind === "rewrite") await writeFile(path, original.replace("start-1", "other-1"));
			else {
				const token = kind === "head+append" ? "start-0" : kind === "tail+append" ? "end-4" : "start-2";
				await writeFile(path, original.replace(token, "?".repeat(token.length)) + extra);
			}
			await expect(index.read(2, 3, { allowAppendedSuffix: true })).rejects.toThrow(/Stale|digest mismatch/);
		},
	);

	it("invalidates open snapshots after writes and rebuilds corrupt caches", async () => {
		const { repo, path, cache, reader } = await setup();
		await repo.append(sessionId, 0, [user(1, "中文\n🐾")]);
		const previous = await openIndexedHistory(path, cache);
		await repo.append(sessionId, 1, [user(2, "second")]);
		await repo.close();
		if (!previous) throw new Error("missing index");
		await expect(previous.read(0, 1)).rejects.toThrow();
		const next = await openIndexedHistory(path, cache);
		expect(next?.snapshotId).not.toEqual(previous.snapshotId);
		expect(await next?.read(0, 2)).toEqual(reader.read(path).history);
		for (const name of await readdir(cache, { recursive: true })) {
			const file = join(cache, name);
			if ((await stat(file)).isFile()) await writeFile(file, "{}\n");
		}
		const rebuilt = await openIndexedHistory(path, cache);
		expect(await rebuilt?.read(0, 2)).toEqual(reader.read(path).history);
		await appendFile(path, '{"bad":');
		await expect(openIndexedHistory(path, cache)).resolves.toBeUndefined();
	});
});
