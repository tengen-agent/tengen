import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DesktopRuntimeSessionCatalog } from "@tengen/runtime-desktop";
import { FileConversationRepository } from "@tengen/runtime-node/conversation";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApplicationCacheService } from "../cache/application-cache-service.js";
import { DesktopSessionSummaryCache } from "./session-summary-cache.js";

let root: string;
let service: ApplicationCacheService;

beforeEach(async () => {
	root = await mkdtemp(join(import.meta.dirname, ".summary-cache-"));
	vi.stubEnv("TENGEN_HOME", root);
	service = new ApplicationCacheService(join(root, "cache"));
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

it("桌面首次列出项目会话时发布可跨进程读取的摘要，重命名后更新", async () => {
	const cwd = join(root, "project");
	const sessionDir = join(root, "sessions");
	const repository = new FileConversationRepository({ rootDir: sessionDir });
	const path = repository.resolveConversationPath("sample");
	try {
		await repository.create({ sessionId: "sample", createdAt: 1, cwd });
		await repository.execute("sample", null, { type: "session.name.set", name: "已保存的对话" });
	} finally {
		await repository.close();
	}
	const catalog = new DesktopRuntimeSessionCatalog({
		resolveRoots: () => [{ cwd, sessionDir }],
		summaryCache: new DesktopSessionSummaryCache(service),
	});
	expect(await catalog.listSessions(cwd)).toMatchObject([{ path, name: "已保存的对话" }]);
	const reopened = new DesktopSessionSummaryCache(new ApplicationCacheService(service.rootDir));
	const cached = await reopened.read(path, cwd);
	expect(cached).toBeDefined();
	await catalog.renameSession(path, "已重命名");
	expect(await catalog.listSessions(cwd)).toMatchObject([{ path, name: "已重命名" }]);
	const updated = await reopened.read(path, cwd);
	expect(updated).toBeDefined();
	expect(updated).not.toEqual(cached);
});

it("并发发布只留下完整私有摘要，路径和 cwd 不串用，删除不影响其他会话", async () => {
	const cache = new DesktopSessionSummaryCache(service);
	const path = join(root, "敏感名称.conversation.jsonl");
	const cwd = "ssh://example/project";
	const values = [{ title: "first" }, { title: "another" }];
	await Promise.all(values.map((value) => cache.write(path, cwd, value)));
	expect(values).toContainEqual(await cache.read(path, cwd));
	expect(await cache.read(path, `${cwd}-other`)).toBeUndefined();
	const namespace = service.namespace("conversation-summaries");
	const files = await readdir(namespace.rootDir);
	expect(files).toEqual([expect.stringMatching(/^[a-f0-9]{64}\.json$/)]);
	const file = namespace.path(files[0]);
	expect(await readFile(file, "utf8")).not.toContain(cwd);
	if (process.platform !== "win32") expect((await stat(file)).mode & 0o077).toBe(0);
	await cache.write(`${path}-other`, cwd, values[0]);
	await cache.remove(path);
	expect(await cache.read(path, cwd)).toBeUndefined();
	expect(await cache.read(`${path}-other`, cwd)).toEqual(values[0]);
	await namespace.clear();
	expect(await cache.read(`${path}-other`, cwd)).toBeUndefined();
});

it("损坏、过大和不可写的缓存均可回退，不会把错误当作会话摘要", async () => {
	const cache = new DesktopSessionSummaryCache(service);
	const namespace = service.namespace("conversation-summaries");
	const path = join(root, "sample.conversation.jsonl");
	await cache.write(path, root, { version: 1 });
	const [file] = await readdir(namespace.rootDir);
	await writeFile(namespace.path(file), "{truncated");
	expect(await cache.read(path, root)).toBeUndefined();
	await cache.write(path, root, { text: "x".repeat(1024 * 1024) });
	expect(await cache.read(path, root)).toBeUndefined();
	await namespace.clear();
	await writeFile(namespace.rootDir, "not a directory");
	await cache.write(path, root, { version: 2 });
	expect(await cache.read(path, root)).toBeUndefined();
	await cache.remove(path);
	expect(await readFile(namespace.rootDir, "utf8")).toBe("not a directory");
});
