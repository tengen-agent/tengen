import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MessageAppendedEvent } from "@tengen/runtime-core/kernel";
import {
	FileConversationRepository,
	FileConversationRuntimeSessionFileHistoryReader,
	openIndexedHistory,
} from "@tengen/runtime-node/conversation";
import { expect, it } from "vitest";
import { openHistoryPages, planHistoryPages } from "./indexed-window";

const sessionId = "integration";
function history(count: number): MessageAppendedEvent[] {
	const entries: MessageAppendedEvent[] = [];
	for (let i = 0; i < count; i++) {
		const base = { type: "message.appended", sessionId, turnId: `t-${i}`, timestamp: i + 1 } as const;
		entries.push({ ...base, message: { role: "user", timestamp: i + 1, content: `问题 ${i}` } });
		entries.push({
			...base,
			message: {
				role: "assistant",
				timestamp: i + 2,
				provider: "openai",
				model: "sample",
				api: "openai-responses",
				stopReason: "toolUse",
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				content: [
					{ type: "text", text: `答复 ${i}` },
					{ type: "toolCall", id: `tool-${i}`, name: "read", arguments: { path: "example" } },
				],
			},
		});
		entries.push({
			...base,
			message: {
				role: "toolResult",
				toolName: "read",
				toolCallId: `tool-${i}`,
				timestamp: i + 3,
				isError: false,
				content: [{ type: "text", text: `text ${i}\n${"x".repeat(i === 0 ? 120_000 : 15_000)}` }],
			},
		});
	}
	return entries;
}

it("opens an indexed tail and reads either direction without pulling a large hidden result", async () => {
	const rootDir = await mkdtemp(join(process.cwd(), ".history-page-"));
	const repo = new FileConversationRepository({ rootDir });
	try {
		await repo.create({ sessionId, createdAt: 1 });
		const path = repo.resolveConversationPath(sessionId);
		const cache = join(rootDir, "cache");
		await repo.append(sessionId, 0, history(121));
		const full = new FileConversationRuntimeSessionFileHistoryReader({ cacheEntries: 0 }).read(path).history;
		for (let pass = 0; pass < 2; pass++) {
			const source = await openHistoryPages(path, cache);
			if (!source) throw new Error("expected an indexed session");
			const { pages, tail, version } = source.initial;
			expect(version).toMatchObject({ sessionId, journalVersion: 363 });
			expect(tail.page).toBe(pages.length - 1);
			expect(tail.history).toEqual(full.slice(-60));
			expect(Buffer.byteLength(JSON.stringify(source.initial))).toBeLessThan(2 * 1024 * 1024);
			expect(pages.flatMap((p) => p.rows)).toHaveLength(242);
			for (const n of [3, 1, 5, 2]) {
				const { startIndex, rows } = pages[n];
				expect((await source.read(n)).history).toStrictEqual(
					full.slice(startIndex * 1.5, (startIndex + rows.length) * 1.5),
				);
			}
			const first = await source.read(0);
			expect(first.deferredTools).toEqual(["tool-0"]);
			expect(JSON.stringify(first)).not.toContain("x".repeat(100));
			expect(await source.readToolText("tool-0")).toBe(`text 0\n${"x".repeat(120_000)}`);
			await expect(source.readToolText("tool-1")).rejects.toThrow(/Unknown/);
			await expect(source.read(-1)).rejects.toThrow(RangeError);
			await expect(source.read(pages.length)).rejects.toThrow(RangeError);
			if (pass) {
				await repo.append(sessionId, 363, [
					{
						type: "message.appended",
						sessionId,
						turnId: "pending",
						timestamp: 1000,
						message: { role: "user", content: "pending reply", timestamp: 1000 },
					},
				]);
				expect(await source.read(0)).toEqual(first);
				expect(await source.readToolText("tool-0")).toBe(`text 0\n${"x".repeat(120_000)}`);
				const latest = await openHistoryPages(path, cache);
				expect(latest?.initial.tail.history.at(-1)).toMatchObject({
					type: "message",
					message: { role: "user", content: "pending reply" },
				});
				const text = await readFile(path, "utf8");
				await writeFile(path, text.replace('"sessionId"', '"replaced!"'));
				await expect(source.read(1)).rejects.toThrow(/Stale/);
				await expect(source.readToolText("tool-0")).rejects.toThrow(/Stale/);
			}
		}
	} finally {
		await repo.close();
		await rm(rootDir, { recursive: true, force: true });
	}
});

it("以助手开头的长会话保留完整预览索引，不再重放隐藏的扩展记录", async () => {
	const rootDir = await mkdtemp(join(process.cwd(), ".history-preview-"));
	const repo = new FileConversationRepository({ rootDir });
	try {
		await repo.create({ sessionId, createdAt: 1 });
		const path = repo.resolveConversationPath(sessionId);
		await repo.execute(sessionId, null, {
			type: "custom.append",
			entryId: "hidden",
			customType: "state",
			timestamp: new Date(1).toISOString(),
			data: "x".repeat(1024 * 1024),
		});
		const messages = history(2).slice(1);
		await repo.append(sessionId, 0, messages);
		let readPreview: (() => Promise<unknown>) | undefined;
		const pages = await openHistoryPages(path, join(rootDir, "cache"), (read) => {
			readPreview = read;
		});
		expect(pages).toBeUndefined();
		expect(readPreview).toBeDefined();
		const expected = new FileConversationRuntimeSessionFileHistoryReader().read(path).history;
		expect(await readPreview?.()).toStrictEqual(expected);
		await repo.append(sessionId, messages.length, [{ ...history(1)[0], turnId: "later" }]);
		await expect(readPreview?.()).rejects.toThrow(/Stale/);
	} finally {
		await repo.close();
		await rm(rootDir, { recursive: true, force: true });
	}
});

it("does not split calls across turns or silently cut off ambiguous history", async () => {
	const rootDir = await mkdtemp(join(process.cwd(), ".history-fallback-"));
	const repo = new FileConversationRepository({ rootDir });
	try {
		await repo.create({ sessionId, createdAt: 1 });
		const entries = history(3);
		const result = entries[2].message;
		if (result.role !== "toolResult") throw new Error("missing result");
		result.toolCallId = "unmatched";
		await repo.append(sessionId, 0, entries);
		const index = await openIndexedHistory(repo.resolveConversationPath(sessionId), join(rootDir, "cache"));
		if (!index) throw new Error("missing index");
		expect(await planHistoryPages(index)).toBeUndefined();
	} finally {
		await repo.close();
		await rm(rootDir, { recursive: true, force: true });
	}
});
