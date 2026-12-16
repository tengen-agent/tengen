import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import type { ConversationId, EntryRecord } from "@earendil-works/pi-durable";
import { createRegistry, Harness, ReadOnlySession } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

// 本实验只读自己创建的当前格式库；不探测、不升级用户库，也不把副本当成新写者。
export async function probeOfflineView() {
	const dir = await mkdtemp(join(import.meta.dirname, ".offline-"));
	const sourceDir = join(dir, "origin");
	const source = join(sourceDir, "source.sqlite");
	const snapshot = join(dir, "view.sqlite");
	const models = createModels();
	const fake = fauxProvider();
	models.setProvider(fake.provider);
	fake.setResponses([fauxAssistantMessage("stored answer")]);
	const registry = createRegistry();
	try {
		await mkdir(sourceDir);
		const writer = await Harness.open(await openNodeSqliteStorage(source), { models, registry }, ctx);
		let conversationId: ConversationId;
		let entries: readonly EntryRecord[];
		try {
			const root = await writer.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
			conversationId = root.id;
			const receipt = await (await root.submit({ type: "input", content: "question" }, ctx)).wait(ctx);
			assert.equal(receipt.status, "done");
			await root.waitForIdle(ctx);
			entries = (await root.entries({ order: "ascending" }, 10, undefined, ctx)).items;
			assert.equal(fake.state.callCount, 1);
		} finally {
			await writer.close(ctx);
		}
		const original = await readFile(source);
		assert.deepEqual(await readdir(sourceDir), ["source.sqlite"]);
		// 已独占关闭且没有 WAL，才允许按文件复制。物理只读连接本身也可能在旁边创建 WAL/SHM。
		const negative = join(dir, "negative.sqlite");
		const isolated = join(dir, "isolated.sqlite");
		await copyFile(source, negative);
		await copyFile(source, isolated);
		// 1.10.0 初始化 schema 会发起 INSERT OR IGNORE。若上游修复，应重新评估是否仍需要副本。
		await assert.rejects(
			async () => {
				const storage = await openNodeSqliteStorage(negative, { mode: "read-only" });
				await storage.close(ctx);
			},
			{ code: "ERR_SQLITE_ERROR", errcode: 8 },
		);
		const database = new DatabaseSync(isolated, { readOnly: true });
		try {
			await backup(database, snapshot);
		} finally {
			database.close();
		}
		const reader = await Harness.open(
			await openNodeSqliteStorage(snapshot),
			{ models, registry, readOnly: true },
			ctx,
		);
		try {
			const root = await reader.conversation(conversationId, ctx);
			assert.ok(root);
			const page = await root.entries({ order: "ascending" }, 10, undefined, ctx);
			assert.deepEqual(page.items, entries);
			assert.throws(() => reader.resume(), ReadOnlySession);
			await assert.rejects(root.submit({ type: "input", content: "forbidden" }, ctx), ReadOnlySession);
		} finally {
			await reader.close(ctx);
		}
		assert.deepEqual(await readFile(source), original);
		assert.deepEqual(await readdir(sourceDir), ["source.sqlite"]);
		return { kinds: entries.map((entry) => entry.kind), calls: fake.state.callCount };
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}
