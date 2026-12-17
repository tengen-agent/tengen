import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	renameSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { RuntimeToolResult } from "@tengen/runtime-core/kernel";
import {
	buildSshHelperForTests,
	createLoopbackSshConnection,
	createLoopbackTempDir,
	toLoopbackRemotePath,
} from "@tengen/ssh-transport/testing";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createSshEditOperations, createSshWriteOperations } from "./ssh-file-operations.js";
import { createSshCodingToolEnvironment } from "./ssh-tool-environment.js";

const helperBinary = buildSshHelperForTests();

function mutationFixture() {
	const dir = createLoopbackTempDir("tengen-ssh-mutation-");
	const file = join(dir, "sample 'notes'.txt");
	const protectedFile = join(dir, "protected.txt");
	writeFileSync(file, "old");
	writeFileSync(protectedFile, "old");
	const connection = createLoopbackSshConnection();
	const policy = { getRejectionReason: (path: string) => (path.endsWith("/protected.txt") ? "protected" : undefined) };
	const changes: string[] = [];
	const environment = createSshCodingToolEnvironment({
		connection,
		remoteCwd: toLoopbackRemotePath(dir),
		editPathPolicy: policy,
		writePathPolicy: policy,
		onFileMutated(event) {
			changes.push(event.operation);
		},
	});
	onTestFinished(() => environment.dispose());
	const run = (name: string, path: string) => {
		const tool = environment.registrations.find((item) => item.tool.name === name)?.tool;
		if (!tool) throw new Error(`Missing ${name}`);
		const input = name === "edit" ? { path, oldText: "old", newText: "new" } : { path, content: "new" };
		return tool.execute({
			sessionId: "s",
			turnId: "t",
			toolCallId: "op",
			input,
			signal: new AbortController().signal,
		});
	};
	return { dir, file, protectedFile, connection, changes, run };
}

it.each(["replace", "redirect", "digest"])("远端读后发生 %s 时不覆盖、不通知并报告修订冲突", async (change) => {
	const { dir, file, protectedFile, connection, changes, run } = mutationFixture();
	const link = join(dir, "alias.txt");
	if (change === "redirect") symlinkSync(file, link, "file");
	const stream = connection.streamFile.bind(connection);
	vi.spyOn(connection, "streamFile").mockImplementationOnce(async (...args) => {
		await stream(...args);
		if (change === "redirect") {
			unlinkSync(link);
			symlinkSync(protectedFile, link, "file");
		} else if (change === "replace") {
			renameSync(file, `${file}.old`);
			writeFileSync(file, "old");
		} else writeFileSync(file, "other");
	});
	const path = toLoopbackRemotePath(change === "redirect" ? link : file);
	await expect(run(change === "replace" ? "write" : "edit", path)).rejects.toMatchObject({
		details: { code: "file_revision_conflict", retryable: false },
	});
	expect(changes).toEqual([]);
	expect(readFileSync(protectedFile, "utf8")).toBe("old");
	expect(readFileSync(file, "utf8")).toBe(change === "digest" ? "other" : "old");
});

it("建目录后原本的父目录被同名替换时不发布新文件", async () => {
	const { dir, connection, changes, run } = mutationFixture();
	const parent = join(dir, "parent");
	mkdirSync(parent);
	const create = connection.makeDirectory.bind(connection);
	vi.spyOn(connection, "makeDirectory").mockImplementationOnce(async (...args) => {
		await create(...args);
		renameSync(parent, `${parent}.old`);
		mkdirSync(join(parent, "nested"), { recursive: true });
	});
	await expect(run("write", "parent/nested/new.txt")).rejects.toMatchObject({
		details: { code: "file_revision_conflict", retryable: false },
	});
	expect(existsSync(join(parent, "nested", "new.txt"))).toBe(false);
	expect(changes).toEqual([]);
});

it("远端写入按实际对象复核策略，合法链接保持原样，可创建多级目录中的新文件", async () => {
	const { dir, file, protectedFile, changes, run } = mutationFixture();
	const link = join(dir, "alias.txt");
	symlinkSync(protectedFile, link, "file");
	await expect(run("write", "alias.txt")).rejects.toThrow("protected");
	expect(readFileSync(protectedFile, "utf8")).toBe("old");
	unlinkSync(link);
	symlinkSync(file, link, "file");
	await run("edit", "alias.txt");
	expect(lstatSync(link).isSymbolicLink()).toBe(true);
	expect(readFileSync(file, "utf8")).toBe("new");
	await run("write", "nested/created.txt");
	expect(readFileSync(join(dir, "nested", "created.txt"), "utf8")).toBe("new");
	expect(changes).toEqual(["modified", "added"]);
}, 15_000);

it("write 不能覆盖读后变化的文件，也不能覆盖探测后才创建的文件", async () => {
	const dir = createLoopbackTempDir("tengen-write-revision-");
	const file = join(dir, "result.txt");
	const remote = toLoopbackRemotePath(file);
	const write = createSshWriteOperations(createLoopbackSshConnection());
	const missing = await write.tryReadFile?.(remote);
	expect(missing).toBeNull();
	writeFileSync(file, "first");
	await expect(write.writeFile(remote, "mine", missing)).rejects.toMatchObject({ stderr: "ECONFLICT" });
	const before = await write.tryReadFile?.(remote);
	writeFileSync(file, "second");
	await expect(write.writeFile(remote, "mine", before)).rejects.toMatchObject({ stderr: "ECONFLICT" });
	expect(readFileSync(file, "utf8")).toBe("second");
});

it("没有 helper 时也拒绝过期编辑，重读后才允许修改", async () => {
	const dir = createLoopbackTempDir("tengen-edit-revision-");
	const file = join(dir, "sample 'notes'.txt");
	const remote = toLoopbackRemotePath(file);
	writeFileSync(file, "first");
	const edit = createSshEditOperations(createLoopbackSshConnection());
	expect((await edit.readFile(remote)).toString()).toBe("first");
	writeFileSync(file, "second");
	await expect(edit.writeFile(remote, "mine")).rejects.toThrow(/modified on the remote host/);
	expect(readFileSync(file, "utf8")).toBe("second");
	expect((await edit.readFile(remote)).toString()).toBe("second");
	await edit.writeFile(remote, "third");
	expect(readFileSync(file, "utf8")).toBe("third");
});

describe.skipIf(!helperBinary)("远端 edit 的并发保护（由 helper 在远端核对）", () => {
	const connect = async () => {
		const connection = createLoopbackSshConnection("loopback", { helper: { resolveBinary: () => helperBinary } });
		if (!(await connection.helper())) throw new Error("helper did not come up");
		return connection;
	};

	it("读与写之间文件被别人改了：拒绝覆盖，并让模型重新读", async () => {
		const dir = createLoopbackTempDir("tengen-edit-conflict-");
		const file = join(dir, "config.ts");
		writeFileSync(file, "export const port = 3000;\n");
		const operations = createSshEditOperations(await connect());

		await operations.readFile(file);
		// 同事在这期间推了一个改动，CI 把它同步到了这台机器上。
		writeFileSync(file, "export const port = 9999;\n");

		await expect(operations.writeFile(file, "export const port = 8080;\n")).rejects.toThrow(
			/modified on the remote host after it was read/,
		);
		expect(readFileSync(file, "utf8")).toBe("export const port = 9999;\n");

		// 重新读过之后就能写了。
		await operations.readFile(file);
		await operations.writeFile(file, "export const port = 8080;\n");
		expect(readFileSync(file, "utf8")).toBe("export const port = 8080;\n");
	});

	it("没有外人插手时，edit 工具连续改同一个文件不受影响", async () => {
		const dir = createLoopbackTempDir("tengen-edit-conflict-");
		writeFileSync(join(dir, "main.ts"), "const a = 1;\nconst b = 2;\n");
		const environment = createSshCodingToolEnvironment({
			connection: await connect(),
			remoteCwd: dir,
			editPathPolicy: { getRejectionReason: () => undefined },
			writePathPolicy: { getRejectionReason: () => undefined },
		});
		const edit = environment.registrations.find((item) => item.tool.name === "edit")?.tool;
		const run = (input: Record<string, unknown>): Promise<RuntimeToolResult> =>
			edit?.execute({ input, signal: new AbortController().signal } as never) as Promise<RuntimeToolResult>;

		await run({ path: "main.ts", oldText: "a = 1", newText: "a = 10" });
		await run({ path: "main.ts", oldText: "b = 2", newText: "b = 20" });

		expect(readFileSync(join(dir, "main.ts"), "utf8")).toBe("const a = 10;\nconst b = 20;\n");
	});
});
