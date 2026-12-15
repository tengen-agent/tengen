import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { FileConversationRepository } from "@tengen/runtime-node/conversation";
import { build } from "vite";
import { expect, it } from "vitest";
import { SessionHistoryViewer } from "./conversations/session-history-viewer.js";
import { readViewerHistory } from "./session-history-worker.js";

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

it("opens native and legacy snapshots off-thread without changing files and recovers from a bad path", async () => {
	const packageDir = fileURLToPath(new URL("../../", import.meta.url));
	const rootDir = await mkdtemp(join(packageDir, ".viewer-worker-"));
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
		expect(await readFile(legacy, "utf8")).toBe(text);
	} finally {
		viewer.reset();
		await repository.close();
		await rm(rootDir, { recursive: true, force: true });
	}
}, 30_000);
