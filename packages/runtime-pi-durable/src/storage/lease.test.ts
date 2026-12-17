import { spawnSync } from "node:child_process";
import { link, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { expect, it, onTestFinished } from "vitest";
import { acquireFamily } from "./lease.js";

const sessionId = "isolated";

async function trial() {
	const directory = await mkdtemp(join(import.meta.dirname, ".lease-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	const root = join(directory, "families");
	const writer = await acquireFamily(root, sessionId);
	onTestFinished(() => writer.release());
	const harness = await Harness.open(
		await openNodeSqliteStorage(writer.path),
		{
			models: createModels(),
			registry: createRegistry(),
		},
		context,
	);
	onTestFinished(() => harness.close(context));
	await harness.root(context);
	await writer.publish();
	return {
		root,
		path: writer.path,
		open: () => acquireFamily(root, sessionId, writer.path),
		async close() {
			await harness.close(context);
			await writer.release();
		},
	};
}

async function files(directory: string) {
	const names = (await readdir(directory)).sort();
	return Promise.all(names.map(async (name) => [name, await readFile(join(directory, name))]));
}

function contender(root: string, path: string) {
	// 真实进程不经过 Vitest 模块缓存；取得写权后只提交一条显示记录并在关闭前强退。
	const probe = `
		import { acquireFamily } from "./lease.ts";
		import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
		import { createModels } from "@earendil-works/pi-ai";
		import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
		import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
		const lease = await acquireFamily(...process.argv.slice(1)).catch(error => {
			if (error.message === "Durable family already has a writer") process.exit(75);
			throw error;
		});
		const harness = await Harness.open(await openNodeSqliteStorage(lease.path), {
			models: createModels(), registry: createRegistry()
		}, ctx);
		const root = await harness.conversation(ROOT_CONVERSATION_ID, ctx);
		await root.submit({type: "write", entry: {kind: "test.committed", data: "from-wal"}}, ctx);
		process.exit(77);
	`;
	const child = spawnSync(process.execPath, ["--input-type=module", "-e", probe, root, sessionId, path], {
		cwd: import.meta.dirname,
		env: { SystemRoot: process.env.SystemRoot },
		encoding: "utf8",
		timeout: 10_000,
	});
	if (child.error) throw child.error;
	if (child.status !== 75 && child.status !== 77) throw new Error(child.stderr);
	return child.status;
}

it("跨进程写者互斥；关闭后交接，强退的已提交 WAL 只在隔离副本恢复", async () => {
	const family = await trial();
	const { root, path } = family;
	await expect(family.open()).rejects.toThrow(/already has a writer/);
	expect(contender(root, path)).toBe(75);
	await family.close();
	expect(contender(root, path)).toBe(77);
	const before = await files(dirname(path));
	expect(before.map(([name]) => name)).toContain("session.sqlite-wal");
	const lease = await family.open();
	onTestFinished(() => lease.release());
	const entries = await lease.offline(async (copy) => {
		expect(dirname(copy)).not.toBe(dirname(path));
		const reader = await Harness.open(
			await openNodeSqliteStorage(copy),
			{
				models: createModels(),
				registry: createRegistry(),
				readOnly: true,
			},
			context,
		);
		try {
			const conversation = await reader.conversation(ROOT_CONVERSATION_ID, context);
			if (!conversation) throw new Error("Missing durable root");
			return await conversation.entries({}, 10, undefined, context);
		} finally {
			await reader.close(context);
		}
	});
	expect(entries.items).toMatchObject([{ kind: "test.committed", data: "from-wal" }]);
	await lease.release();
	expect(await files(dirname(path))).toEqual(before);
}, 25_000);

it("离线回调仍在使用副本时延迟交还租约，回调异常清理副本而不改源目录", async () => {
	const family = await trial();
	await family.close();
	const before = await files(dirname(family.path));
	const lease = await family.open();
	onTestFinished(() => lease.release());
	let released: Promise<void> | undefined;
	await expect(
		lease.offline(async () => {
			released = lease.release();
			await expect(family.open()).rejects.toThrow(/already has a writer/);
			throw new Error("offline failure");
		}),
	).rejects.toThrow("offline failure");
	await released;
	await expect(lease.publish()).rejects.toThrow(/released/);
	expect(await readdir(family.root)).toHaveLength(1);
	expect(await files(dirname(family.path))).toEqual(before);
	await (await family.open()).release();
});

it("拒绝重建、跨会话路径、别名、旧格式与未发布库", async () => {
	const family = await trial();
	await family.close();
	const { root, path } = family;
	await expect(acquireFamily(root, sessionId)).rejects.toMatchObject({ code: "EEXIST" });
	await expect(acquireFamily(root, "other", path)).rejects.toThrow(/Unowned/);
	const old = join(root, "old.jsonl");
	await writeFile(old, "legacy");
	await expect(acquireFamily(root, sessionId, old)).rejects.toThrow(/Unowned/);
	expect(await readFile(old, "utf8")).toBe("legacy");
	const alias = join(dirname(root), "alias");
	await symlink(root, alias, "junction");
	await expect(acquireFamily(alias, sessionId, path.replace(root, alias))).rejects.toThrow(/alias/);
	await link(path, join(root, "alias.sqlite"));
	await expect(family.open()).rejects.toThrow(/alias/);
	const incomplete = await acquireFamily(root, "not-published");
	await incomplete.release();
	await expect(acquireFamily(root, "not-published", incomplete.path)).rejects.toMatchObject({ code: "ENOENT" });
});

it("拒绝旧 SQLite schema 而不在源目录迁移，格式版本不匹配也不尝试打开", async () => {
	const family = await trial();
	await family.close();
	const db = new DatabaseSync(family.path);
	try {
		db.exec("UPDATE durable_schema SET version = 2");
	} finally {
		db.close();
	}
	const directory = dirname(family.path);
	const before = await files(directory);
	await expect(family.open()).rejects.toThrow(/Unsupported Durable SQLite schema/);
	expect(await files(directory)).toEqual(before);
	await writeFile(join(directory, "format.json"), JSON.stringify({ format: "different" }));
	await expect(family.open()).rejects.toThrow(/unowned Durable format/);
});
