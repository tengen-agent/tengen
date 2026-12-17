import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { SshConnection } from "./ssh-connection.js";
import type { SshHost } from "./ssh-host.js";
import {
	createLoopbackSshConnection,
	createLoopbackTempDir,
	toLoopbackRemotePath,
	unwrapLoginShellCommand,
} from "./testing.js";

const conflict = { stderr: "ECONFLICT", verdict: "exited" };
const signal = new AbortController().signal;
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

it("新建并编辑含特殊字符的文件，原字节变化或同内容换文件后均拒绝覆盖", async () => {
	const dir = createLoopbackTempDir("tengen-mutation-");
	const file = join(dir, "sub", "a 'quoted' $file.txt");
	const path = toLoopbackRemotePath(file);
	const connection = createLoopbackSshConnection();
	const capture = () => connection.captureMutationTarget(path, signal);
	const missing = await capture();
	expect(missing).toMatchObject({ path, target: path, exists: false, anchor: toLoopbackRemotePath(dir) });
	await connection.commitMutation(missing, Buffer.from("one"), null, signal, () => {});
	expect(readFileSync(file, "utf8")).toBe("one");
	const original = await capture();
	await connection.commitMutation(original, Buffer.from("two"), digest("one"), signal, () => {});
	expect(readFileSync(file, "utf8")).toBe("two");
	const next = await capture();
	writeFileSync(file, "xxx");
	await expect(
		connection.commitMutation(next, Buffer.from("mine"), digest("two"), signal, () => {}),
	).rejects.toMatchObject(conflict);
	expect(readFileSync(file, "utf8")).toBe("xxx");
	renameSync(file, `${file}.old`);
	writeFileSync(file, "two");
	await expect(
		connection.commitMutation(next, Buffer.from("mine"), digest("two"), signal, () => {}),
	).rejects.toMatchObject(conflict);
	expect(readFileSync(file, "utf8")).toBe("two");
}, 15000);

it("建目录后重新核对原始锚点，拒绝同名目录替换", async () => {
	const dir = join(createLoopbackTempDir("tengen-anchor-"), "parent");
	mkdirSync(dir);
	const file = join(dir, "sub", "file");
	const connection = createLoopbackSshConnection();
	const target = await connection.captureMutationTarget(toLoopbackRemotePath(file), signal);
	const mkdir = connection.makeDirectory.bind(connection);
	vi.spyOn(connection, "makeDirectory").mockImplementationOnce(async (...args) => {
		await mkdir(...args);
		renameSync(dir, `${dir}.old`);
		mkdirSync(join(dir, "sub"), { recursive: true });
	});
	await expect(connection.commitMutation(target, Buffer.from("mine"), null, signal, () => {})).rejects.toMatchObject(
		conflict,
	);
	expect(existsSync(file)).toBe(false);
});

it("非登录探测不跨连接，取消和撤权不派发，写入断连不重发", async () => {
	const calls: string[] = [];
	const host: SshHost = { id: "test", label: "test", target: "test", source: "manual" };
	const connect = () =>
		new SshConnection(host, {
			runner: {
				async run({ argv, stdin }) {
					const command = unwrapLoginShellCommand(String(argv.at(-1)));
					calls.push(command);
					const stdout = command.startsWith("uname") ? "Darwin\narm64\n" : ["", "/p", "1:2\n/p\n"].join("\0");
					return { stdout: Buffer.from(stdout), stderr: "", aborted: false, exitCode: stdin ? 255 : 0 };
				},
			},
		});
	const connection = connect();
	await expect(connection.captureMutationTarget("/p", AbortSignal.abort())).rejects.toMatchObject({
		reason: "aborted",
	});
	expect(calls).toEqual([]);
	const target = await connection.captureMutationTarget("/p", signal);
	expect(calls[1]).not.toContain("SHELL");
	const content = Buffer.from("mine");
	await expect(connect().commitMutation(target, content, digest("old"), signal, () => {})).rejects.toMatchObject(
		conflict,
	);
	const abort = new AbortController();
	await expect(
		connection.commitMutation(target, content, digest("old"), abort.signal, () => abort.abort()),
	).rejects.toMatchObject({ reason: "aborted" });
	await expect(
		connection.commitMutation(target, content, digest("old"), signal, () => {
			throw new Error("revoked");
		}),
	).rejects.toThrow("revoked");
	expect(calls.filter((cmd) => cmd.includes(".tengen-tmp-"))).toHaveLength(0);
	await expect(connection.commitMutation(target, content, digest("old"), signal, () => {})).rejects.toMatchObject({
		verdict: "unverifiable",
	});
	expect(calls.filter((cmd) => cmd.includes(".tengen-tmp-"))).toHaveLength(1);
});
