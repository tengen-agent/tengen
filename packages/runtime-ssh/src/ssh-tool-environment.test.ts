import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeToolResult } from "@tengen/runtime-core/kernel";
import type { CodingToolRegistration } from "@tengen/runtime-tools";
import {
	SshConnection,
	type SshHost,
	type SshProcessResult,
	type SshProcessRunner,
	WslConnection,
} from "@tengen/ssh-transport";
import { unwrapLoginShellCommand } from "@tengen/ssh-transport/testing";
import { describe, expect, it, onTestFinished } from "vitest";
import { createSshCodingToolEnvironment } from "./ssh-tool-environment.js";

const host: SshHost = { id: "build-01", label: "构建机", target: "build", source: "manual" };
const REMOTE_CWD = "/srv/app";

function mutationTarget(path: string): string {
	return ["", path, `1:2\n${path}\n`].join("\0");
}

function encode(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

/**
 * 一台只认识几条命令的假远端。
 *
 * 用真实的 SshConnection 配假进程执行器，而不是直接伪造 SshConnection：这样命令
 * 构造、引用和输出解析都在被测路径里，测试才能证明「工具确实作用在远端」而不是
 * 「我们调用了自己写的 mock」。
 */
function createFakeHost(
	files: Map<string, string>,
	binaryFiles = new Map<string, Uint8Array>(),
	behaviour: { missingExecutables?: boolean } = {},
) {
	const commands: string[] = [];
	const runner: SshProcessRunner = {
		run: async (invocation): Promise<SshProcessResult> => {
			const remoteCommand = unwrapLoginShellCommand(String(invocation.argv.at(-1)));
			commands.push(remoteCommand);
			const ok = (stdout: string): SshProcessResult => ({
				exitCode: 0,
				stdout: encode(stdout),
				stderr: "",
				aborted: false,
			});

			if (remoteCommand.includes("uname")) return ok("Linux\nx86_64\n");

			if (remoteCommand.includes("HOME")) return ok("/home/dev");
			const probe = /'tengen-mutation-target' '([^']+)' 'gnu'/.exec(remoteCommand.replaceAll("'\\''", "'"));
			if (probe) {
				const path = probe[1];
				return ok(mutationTarget(files.has(path) ? path : path.slice(0, path.lastIndexOf("/"))));
			}
			if (remoteCommand.includes("command -v") && behaviour.missingExecutables) {
				return { exitCode: 1, stdout: new Uint8Array(), stderr: "", aborted: false };
			}

			const head = /^head -c \d+ -- '(.+)'$/.exec(remoteCommand);
			if (head) {
				const bytes = binaryFiles.get(head[1]);
				return bytes ? { ...ok(""), stdout: bytes } : ok(files.get(head[1]) ?? "");
			}

			const cat = /^cat -- '(.+)'$/.exec(remoteCommand);
			if (cat && binaryFiles.has(cat[1])) return { ...ok(""), stdout: binaryFiles.get(cat[1]) as Uint8Array };
			if (cat) {
				const content = files.get(cat[1]);
				if (content === undefined) {
					return { exitCode: 1, stdout: new Uint8Array(), stderr: "cat: No such file", aborted: false };
				}
				return ok(content);
			}

			// 写文件是唯一带 stdin 的操作；目标路径是脚本里的第一个赋值。
			if (invocation.stdin !== undefined) {
				const target = /p='\\''(.+?)'\\''\n/.exec(remoteCommand)?.[1];
				if (target === undefined) throw new Error(`unrecognised write command: ${remoteCommand}`);
				files.set(target, new TextDecoder().decode(invocation.stdin));
				return ok("");
			}

			if (remoteCommand.startsWith("[ -e ")) {
				const target = /^\[ -e '(.+?)' \]/.exec(remoteCommand)?.[1] ?? "";
				if (binaryFiles.has(target))
					return ok(`regular file\t${binaryFiles.get(target)?.byteLength}\t1700000000\t${target}\n`);
				if (files.has(target)) return ok(`regular file\t${files.get(target)?.length}\t1700000000\t${target}\n`);
				const isDirectory = [...files.keys()].some((path) => path.startsWith(`${target}/`));
				return ok(isDirectory ? `directory\t4096\t1700000000\t${target}\n` : "");
			}

			if (remoteCommand.startsWith("cd ") && remoteCommand.includes("find .")) {
				const directory = /^cd '(.+?)'/.exec(remoteCommand)?.[1] ?? "";
				const names = new Set<string>();
				for (const path of files.keys()) {
					if (!path.startsWith(`${directory}/`)) continue;
					names.add(path.slice(directory.length + 1).split("/")[0]);
				}
				return ok([...names].map((name) => `regular file\t1\t1700000000\t./${name}`).join("\n"));
			}

			// 其余当作用户命令（bash 工具）。
			if (remoteCommand.includes("sleep 999")) {
				invocation.onStdout?.(encode("partial output\n"));
				return { exitCode: null, stdout: new Uint8Array(), stderr: "", aborted: true, timedOut: true };
			}
			return ok("remote command ran\n");
		},
	};
	return {
		commands,
		connection: new SshConnection(host, { runner, controlPath: "/tmp/cp" }),
	};
}

function toolByName(registrations: readonly CodingToolRegistration[], name: string) {
	const registration = registrations.find((item) => item.tool.name === name);
	if (!registration) throw new Error(`tool not registered: ${name}`);
	return registration.tool;
}

function execute(tool: ReturnType<typeof toolByName>, input: Record<string, unknown>): Promise<RuntimeToolResult> {
	return tool.execute({
		sessionId: "s",
		turnId: "t",
		toolCallId: "c",
		input,
		signal: new AbortController().signal,
	} as never);
}

function createEnvironment(
	files: Map<string, string>,
	binaryFiles?: Map<string, Uint8Array>,
	behaviour?: { missingExecutables?: boolean },
) {
	const fake = createFakeHost(files, binaryFiles, behaviour);
	const environment = createSshCodingToolEnvironment({
		connection: fake.connection,
		remoteCwd: REMOTE_CWD,
		editPathPolicy: { getRejectionReason: () => undefined },
		writePathPolicy: { getRejectionReason: () => undefined },
	});
	return { ...fake, environment };
}

function textOf(result: RuntimeToolResult): string {
	return result.content
		.map((item) => (item.type === "text" ? item.text : ""))
		.join("")
		.trim();
}

describe("远程项目的 Agent 工具", () => {
	it.each(["SSH", "WSL"])(
		"%s reads one large log stream, preserves split UTF-8 and rejects oversized whole documents",
		async (mode) => {
			const block = Buffer.alloc(1024 * 1024, 97);
			let requests = 0;
			const runner: SshProcessRunner = {
				async run({ onStdout, signal }) {
					requests++;
					for (let i = 0; i < 33 && !signal?.aborted; i++) onStdout?.(block);
					const tail = encode("\n中文\nend");
					onStdout?.(tail.subarray(0, 2));
					onStdout?.(tail.subarray(2));
					return { exitCode: 0, stdout: encode(""), stderr: "", aborted: !!signal?.aborted };
				},
			};
			const connection =
				mode === "SSH"
					? new SshConnection(host, { runner })
					: new WslConnection({ id: "test", label: "test", distro: "test" }, { runner });
			const environment = createSshCodingToolEnvironment({
				connection,
				remoteCwd: REMOTE_CWD,
				editPathPolicy: { getRejectionReason: () => undefined },
				writePathPolicy: { getRejectionReason: () => undefined },
				readOptions: { preserveFullText: (path) => path.endsWith("SKILL.md") },
			});
			onTestFinished(() => environment.dispose());
			const tool = toolByName(environment.registrations, "read");
			expect(textOf(await execute(tool, { path: "output.log", offset: 2, limit: 1 }))).toBe(
				"2:中文\n\n[1 more lines in file. Use offset=3 to continue.]",
			);
			await expect(execute(tool, { path: "SKILL.md" })).rejects.toMatchObject({
				details: { code: "read_file_too_large" },
			});
			expect(requests).toBe(2);
		},
	);

	it("read 读到的是远端文件内容", async () => {
		const files = new Map([["/srv/app/main.ts", "export const answer = 42;\n"]]);
		const { environment } = createEnvironment(files);

		const result = await execute(toolByName(environment.registrations, "read"), { path: "main.ts" });

		expect(textOf(result)).toContain("export const answer = 42;");
	});

	it("write 写到远端，内容随即能被 read 读回", async () => {
		const files = new Map<string, string>();
		const { environment } = createEnvironment(files);

		await execute(toolByName(environment.registrations, "write"), {
			path: "notes.md",
			content: "# 远端\n",
		});

		expect(files.get("/srv/app/notes.md")).toBe("# 远端\n");
	});

	it("edit 在远端完成读—改—写，不落本地", async () => {
		const files = new Map([["/srv/app/main.ts", "const port = 3000;\n"]]);
		const { environment } = createEnvironment(files);

		await execute(toolByName(environment.registrations, "edit"), {
			path: "main.ts",
			oldText: "3000",
			newText: "8080",
		});

		expect(files.get("/srv/app/main.ts")).toBe("const port = 8080;\n");
	});

	it("edit 单次读取超过 32 MiB 的远端原文件，以完整原字节修订提交末尾的修改", async () => {
		const path = "/srv/app/notes.txt";
		const prefix = `${"x".repeat(32 * 1024 * 1024)}\r\n1\r\n2\r\n3\r\n4\r\n`;
		const original = `${prefix}old\r\n`;
		const files = new Map([[path, original]]);
		const { environment, commands } = createEnvironment(files);
		onTestFinished(() => environment.dispose());
		const result = await execute(toolByName(environment.registrations, "edit"), {
			path: "notes.txt",
			oldText: "old",
			newText: "new",
		});
		expect(textOf(result)).toContain("Successfully replaced");
		expect(commands.filter((command) => command.startsWith("cat --"))).toHaveLength(1);
		expect(commands.at(-1)).toContain(createHash("sha256").update(original).digest("hex"));
		expect(files.get(path) === `${prefix}new\r\n`).toBe(true);
	});

	it.each(["session", "disposed", "write-session", "write-disposed"])(
		"失效的会话不得读取或提交远端原文：%s",
		async (reason) => {
			const files = new Map([["/srv/app/notes.txt", "old"]]);
			const { connection, commands } = createFakeHost(files);
			let current = "s";
			const environment = createSshCodingToolEnvironment({
				connection,
				remoteCwd: REMOTE_CWD,
				sessionId: current,
				readSessionId: () => current,
				editPathPolicy: { getRejectionReason: () => undefined },
				writePathPolicy: { getRejectionReason: () => undefined },
			});
			const writing = reason.startsWith("write");
			const edit = toolByName(environment.registrations, writing ? "write" : "edit");
			if (reason.endsWith("disposed")) environment.dispose();
			else {
				onTestFinished(() => environment.dispose());
				current = "new-session";
			}
			await expect(
				execute(
					edit,
					writing ? { path: "notes.txt", content: "new" } : { path: "notes.txt", oldText: "old", newText: "new" },
				),
			).rejects.toThrow();
			expect(commands).toEqual([]);
			expect(files.get("/srv/app/notes.txt")).toBe("old");
		},
	);

	it("edit 取消会传到在途的远端读取，不提交迟到的原文", async () => {
		const controller = new AbortController();
		let reading: AbortSignal | undefined;
		let writes = 0;
		const connection = new SshConnection(host, {
			runner: {
				async run(request) {
					const cmd = unwrapLoginShellCommand(String(request.argv.at(-1)));
					if (request.stdin) writes++;
					if (cmd.startsWith("cat --")) {
						reading = request.signal;
						controller.abort();
					}
					const stdout = cmd.startsWith("uname")
						? "Linux\nx86_64\n"
						: cmd.includes("tengen-mutation-target")
							? mutationTarget("/srv/app/notes.txt")
							: "old";
					return { exitCode: 0, stdout: encode(stdout), stderr: "", aborted: false };
				},
			},
		});
		const environment = createSshCodingToolEnvironment({
			connection,
			remoteCwd: REMOTE_CWD,
			sessionId: "s",
			editPathPolicy: { getRejectionReason: () => undefined },
			writePathPolicy: { getRejectionReason: () => undefined },
		});
		onTestFinished(() => environment.dispose());
		const edit = toolByName(environment.registrations, "edit");
		const input = { path: "notes.txt", oldText: "old", newText: "new" };
		await expect(
			edit.execute({ sessionId: "s", turnId: "t", toolCallId: "c", input, signal: controller.signal }),
		).rejects.toThrow();
		expect(reading?.aborted).toBe(true);
		expect(writes).toBe(0);
	});

	it.each(["edit", "write"])("%s 探测原文件时失联，不报文件缺失也不继续覆盖", async (name) => {
		const sent: string[] = [];
		const connection = new SshConnection(host, {
			runner: {
				async run(request) {
					const cmd = unwrapLoginShellCommand(String(request.argv.at(-1)));
					if (cmd.startsWith("uname"))
						return { exitCode: 0, stdout: encode("Linux\nx86_64\n"), stderr: "", aborted: false };
					if (cmd.includes("tengen-mutation-target"))
						return { exitCode: 255, stdout: encode(""), stderr: "disconnected", aborted: false };
					// exec 在传输断连后会尝试收尾探测进程组，不是文件操作。
					if (cmd.includes("kill -TERM")) return { exitCode: 0, stdout: encode(""), stderr: "", aborted: false };
					sent.push(request.stdin ? "write" : "mkdir");
					return { exitCode: 0, stdout: encode(""), stderr: "", aborted: false };
				},
			},
		});
		const environment = createSshCodingToolEnvironment({
			connection,
			remoteCwd: REMOTE_CWD,
			editPathPolicy: { getRejectionReason: () => undefined },
			writePathPolicy: { getRejectionReason: () => undefined },
		});
		onTestFinished(() => environment.dispose());
		const input =
			name === "edit"
				? { path: "notes.txt", oldText: "old", newText: "new" }
				: { path: "notes.txt", content: "new" };
		await expect(execute(toolByName(environment.registrations, name), input)).rejects.toMatchObject({
			verdict: "unverifiable",
		});
		expect(sent).toEqual([]);
	});

	it("带修订编辑已送达但未获回执时，不改走无条件写，也不发成功通知", async () => {
		const digest = createHash("sha256")
			.update(readFileSync(import.meta.filename))
			.digest("hex");
		const writes: string[] = [];
		const connection = new SshConnection(host, {
			helper: { resolveBinary: () => import.meta.filename },
			runner: {
				async run(request) {
					const cmd = unwrapLoginShellCommand(String(request.argv.at(-1)));
					if (cmd.includes("sha256sum")) request.onStdout?.(encode(digest));
					if (request.stdin) writes.push("exec");
					return {
						stdout: encode(
							cmd.startsWith("uname")
								? "Linux\nx86_64\n"
								: cmd.includes("tengen-mutation-target")
									? mutationTarget("/srv/app/main.txt")
									: "/home/test",
						),
						exitCode: 0,
						stderr: "",
						aborted: false,
					};
				},
				open(request) {
					return {
						write(bytes) {
							const { id, method, params } = JSON.parse(new TextDecoder().decode(bytes));
							if (method === "fs.writeFile") {
								writes.push(params.expectedRevision);
								helper?.close();
								return;
							}
							const result =
								method === "hello"
									? { protocolVersion: "1.1.0" }
									: method === "fs.stat"
										? { entry: { name: "main.txt", kind: "file", size: 3, modifiedMs: 0 } }
										: { size: 3, data: Buffer.from("old").toString("base64") };
							request.onStdout(encode(`${JSON.stringify({ id, result })}\n`));
						},
						end() {},
						kill() {},
						exited: new Promise(() => {}),
					};
				},
			},
		});
		const helper = await connection.helper();
		if (!helper) throw new Error("Missing helper");
		const environment = createSshCodingToolEnvironment({
			connection,
			remoteCwd: REMOTE_CWD,
			editPathPolicy: { getRejectionReason: () => undefined },
			writePathPolicy: { getRejectionReason: () => undefined },
			onFileMutated() {
				writes.push("committed");
			},
		});
		onTestFinished(() => {
			environment.dispose();
			helper.close();
		});
		const result = execute(toolByName(environment.registrations, "edit"), {
			path: "main.txt",
			oldText: "old",
			newText: "new",
		});
		const outcome = await Promise.allSettled([result]);
		expect(writes).toEqual([createHash("sha256").update("old").digest("hex")]);
		expect(outcome[0]).toMatchObject({ status: "rejected", reason: { verdict: "unverifiable" } });
	});

	it("ls 列的是远端目录", async () => {
		const files = new Map([
			["/srv/app/main.ts", "x"],
			["/srv/app/readme.md", "y"],
		]);
		const { environment } = createEnvironment(files);

		const result = await execute(toolByName(environment.registrations, "ls"), { path: "." });

		expect(textOf(result)).toContain("main.ts");
		expect(textOf(result)).toContain("readme.md");
	});

	it("bash 在远端的项目目录里执行，且不透传本机环境变量", async () => {
		const { environment, commands } = createEnvironment(new Map());

		await execute(toolByName(environment.registrations, "bash"), { command: "npm test" });

		const userCommand = commands.find((command) => command.includes("npm test"));
		expect(userCommand).toBeDefined();
		// 登录 shell：nvm/pyenv 只在 profile 里改 PATH，非交互 shell 读不到。
		expect(userCommand).toContain("-l -c");
		// 整段脚本会作为 -c 的单个参数再引用一层，所以这里看到的是二次转义后的形式。
		expect(userCommand).toContain("cd '\\''/srv/app'\\''");
		// 本机的 PATH、代理和凭据不该出现在远端命令里。
		expect(userCommand).not.toContain("export PATH=");
	});

	it("~ 指的是远端的家目录，不是本机的", async () => {
		const files = new Map<string, string>();
		const { environment } = createEnvironment(files);

		await execute(toolByName(environment.registrations, "write"), { path: "~/notes.md", content: "hi" });

		expect([...files.keys()]).toEqual(["/home/dev/notes.md"]);
	});

	it("read 能把远端的图片交给模型看，而不是当成二进制文件拒掉", async () => {
		const png = Uint8Array.from(
			Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
				"base64",
			),
		);
		const { environment } = createEnvironment(new Map(), new Map([["/srv/app/logo.png", png]]));

		const result = await execute(toolByName(environment.registrations, "read"), { path: "logo.png" });

		expect(result.content.some((item) => item.type === "image")).toBe(true);
	});

	it("宿主交给模型的本机路径（粘贴的图片、技能资料）在远程会话里读的是本机", async () => {
		const localRoot = mkdtempSync(join(tmpdir(), "tengen-local-artifacts-"));
		onTestFinished(() => rmSync(localRoot, { recursive: true, force: true }));
		writeFileSync(join(localRoot, "reference.md"), "LOCAL SKILL REFERENCE\n");
		const fake = createFakeHost(new Map([["/srv/app/main.ts", "remote"]]));
		const environment = createSshCodingToolEnvironment({
			connection: fake.connection,
			remoteCwd: REMOTE_CWD,
			editPathPolicy: { getRejectionReason: () => undefined },
			writePathPolicy: { getRejectionReason: () => undefined },
			localReadRoots: [localRoot],
		});
		const read = toolByName(environment.registrations, "read");

		expect(textOf(await execute(read, { path: join(localRoot, "reference.md") }))).toContain("LOCAL SKILL REFERENCE");
		// 挂载目录之外的路径照旧读远端，哪怕本机恰好也有同名文件。
		expect(textOf(await execute(read, { path: "/srv/app/main.ts" }))).toContain("remote");
		// 用 `..` 跳出挂载目录不算在其下。
		await expect(execute(read, { path: join(localRoot, "../outside.md") })).rejects.toThrow();
		expect(fake.commands.some((command) => command.includes("reference.md"))).toBe(false);
	});

	it("远端会话的本地例外根不能通过链接访问根外内容，拒绝后不改向远端读取", async () => {
		const dir = mkdtempSync(join(import.meta.dirname, ".read-roots-"));
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		const root = join(dir, "artifacts");
		mkdirSync(root);
		writeFileSync(join(dir, "other.txt"), "not granted");
		const path = join(root, "link.txt");
		symlinkSync(join(dir, "other.txt"), path, "file");
		const fake = createFakeHost(new Map());
		const environment = createSshCodingToolEnvironment({
			connection: fake.connection,
			remoteCwd: REMOTE_CWD,
			localReadRoots: [root],
			editPathPolicy: { getRejectionReason: () => undefined },
			writePathPolicy: { getRejectionReason: () => undefined },
		});
		onTestFinished(() => environment.dispose());
		await expect(execute(toolByName(environment.registrations, "read"), { path })).rejects.toThrow();
		expect(fake.commands).toEqual([]);
	});

	it("远端工作区内的绝对和相对路径均不会误读本机同名文件", async () => {
		const root = mkdtempSync(join(import.meta.dirname, ".read-collision-"));
		onTestFinished(() => rmSync(root, { recursive: true, force: true }));
		writeFileSync(join(root, "main.ts"), "local");
		const remoteCwd = root.replace(/^[A-Za-z]:/, "").replaceAll("\\", "/");
		const path = `${remoteCwd}/main.ts`;
		const fake = createFakeHost(new Map([[path, "remote"]]));
		const environment = createSshCodingToolEnvironment({
			connection: fake.connection,
			remoteCwd,
			localReadRoots: [root],
			editPathPolicy: { getRejectionReason: () => undefined },
			writePathPolicy: { getRejectionReason: () => undefined },
		});
		onTestFinished(() => environment.dispose());
		const read = toolByName(environment.registrations, "read");
		expect(textOf(await execute(read, { path: "main.ts" }))).toBe("1:remote");
		expect(textOf(await execute(read, { path }))).toBe("1:remote");
	});

	it("可读取会话开始后创建的本机资料目录，首次使用不能沿新链接授权", async () => {
		const dir = mkdtempSync(join(import.meta.dirname, ".late-root-"));
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		const root = join(dir, "docs");
		const other = join(dir, "other");
		const fake = createFakeHost(new Map());
		const env = createSshCodingToolEnvironment({
			connection: fake.connection,
			remoteCwd: REMOTE_CWD,
			localReadRoots: [root, other],
			editPathPolicy: { getRejectionReason: () => undefined },
			writePathPolicy: { getRejectionReason: () => undefined },
		});
		onTestFinished(() => env.dispose());
		mkdirSync(root);
		writeFileSync(join(root, "guide.md"), "local");
		symlinkSync(root, other, process.platform === "win32" ? "junction" : "dir");
		const read = toolByName(env.registrations, "read");
		expect(textOf(await execute(read, { path: join(root, "guide.md") }))).toBe("1:local");
		await expect(execute(read, { path: join(other, "guide.md") })).rejects.toThrow();
		expect(fake.commands).toEqual([]);
	});

	it.each(["redirect", "replace"])("本机只读根在远程会话创建后被 %s 时不授予新目录", async (kind) => {
		const dir = mkdtempSync(join(import.meta.dirname, ".read-identity-"));
		onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
		const root = join(dir, "allowed");
		mkdirSync(root);
		const fake = createFakeHost(new Map());
		const environment = createSshCodingToolEnvironment({
			connection: fake.connection,
			remoteCwd: REMOTE_CWD,
			localReadRoots: [root],
			editPathPolicy: { getRejectionReason: () => undefined },
			writePathPolicy: { getRejectionReason: () => undefined },
		});
		onTestFinished(() => environment.dispose());
		renameSync(root, `${root}.old`);
		if (kind === "redirect") symlinkSync(dir, root, process.platform === "win32" ? "junction" : "dir");
		else mkdirSync(root);
		const path = join(root, "other.txt");
		writeFileSync(path, "not granted");
		await expect(execute(toolByName(environment.registrations, "read"), { path })).rejects.toMatchObject({
			details: { code: "read_permission_denied" },
		});
		expect(fake.commands).toEqual([]);
	});

	it("取消四次在途读取后，在 helper 回执前不向同一会话派发第五次", async () => {
		const digest = createHash("sha256")
			.update(readFileSync(import.meta.filename))
			.digest("hex");
		let markStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const replies: Array<() => void> = [];
		const connection = new SshConnection(host, {
			helper: { resolveBinary: () => import.meta.filename },
			runner: {
				async run(request) {
					const command = unwrapLoginShellCommand(String(request.argv.at(-1)));
					if (command.includes("sha256sum")) request.onStdout?.(encode(digest));
					const stdout = encode(command.startsWith("uname") ? "Linux\nx86_64\n" : "/home/test");
					return { stdout, exitCode: 0, stderr: "", aborted: false };
				},
				open(request) {
					return {
						write(bytes) {
							const { id, method } = JSON.parse(new TextDecoder().decode(bytes));
							const reply = (result: unknown) => request.onStdout(encode(`${JSON.stringify({ id, result })}\n`));
							if (method === "hello") return reply({ protocolVersion: "1.1.0" });
							replies.push(() => reply({ size: 2, data: "b2s=" }));
							if (replies.length === 4) markStarted();
							if (replies.length > 4) replies.at(-1)?.();
						},
						end() {},
						kill() {},
						exited: new Promise(() => {}),
					};
				},
			},
		});
		const helper = await connection.helper();
		if (!helper) throw new Error("Missing helper");
		const env = createSshCodingToolEnvironment({
			connection,
			remoteCwd: REMOTE_CWD,
			sessionId: "s",
			editPathPolicy: { getRejectionReason: () => undefined },
			writePathPolicy: { getRejectionReason: () => undefined },
		});
		onTestFinished(() => {
			env.dispose();
			helper.close();
		});
		const read = toolByName(env.registrations, "read");
		const controller = new AbortController();
		const input = { path: "main.ts" };
		const pending = Promise.allSettled(
			Array.from({ length: 4 }, (_, i) =>
				read.execute({
					sessionId: "s",
					turnId: "t",
					toolCallId: String(i),
					input,
					signal: controller.signal,
				}),
			),
		);
		await started;
		controller.abort();
		expect((await pending).map((r) => r.status)).toEqual(Array(4).fill("rejected"));
		const next = execute(read, input);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(replies).toHaveLength(4);
		for (const reply of replies.slice()) reply();
		expect(textOf(await next)).toBe("1:ok");
		expect(replies).toHaveLength(5);
	});

	it("取消与会话释放均不得触发远端读取，另一会话仍能使用共享连接", async () => {
		const fake = createFakeHost(new Map([["/srv/app/main.ts", "still available"]]));
		const make = () =>
			createSshCodingToolEnvironment({
				connection: fake.connection,
				remoteCwd: REMOTE_CWD,
				editPathPolicy: { getRejectionReason: () => undefined },
				writePathPolicy: { getRejectionReason: () => undefined },
			});
		const first = make();
		const second = make();
		onTestFinished(() => second.dispose());
		const read = toolByName(first.registrations, "read");
		const input = { path: "main.ts" };
		await expect(
			read.execute({ sessionId: "s", turnId: "t", toolCallId: "c", input, signal: AbortSignal.abort() }),
		).rejects.toThrow();
		first.dispose();
		await expect(execute(read, input)).rejects.toThrow();
		expect(fake.commands).toEqual([]);
		expect(textOf(await execute(toolByName(second.registrations, "read"), input))).toContain("still available");
	});

	it("bash 超时后告诉模型超时了多久，并保留已经产生的输出", async () => {
		const { environment } = createEnvironment(new Map());

		const error = await execute(toolByName(environment.registrations, "bash"), {
			command: "sleep 999",
			timeout: 5,
		}).catch((e: unknown) => e);

		expect(String((error as Error).message)).toContain("partial output");
		expect(String((error as Error).message)).toContain("timed out after 5 seconds");
	});

	it("工具集与本地项目一致，搜索工具也在", async () => {
		const { environment } = createEnvironment(new Map());

		const names = environment.registrations.map((registration) => registration.tool.name);
		expect(names).toEqual(["read", "edit", "write", "ls", "grep", "glob", "find", "dir_tree", "bash"]);
	});

	it("远端没装 ripgrep 时明说，并指给模型可用的替代办法", async () => {
		const files = new Map([["/srv/app/main.ts", "x"]]);
		const { environment } = createEnvironment(files, undefined, { missingExecutables: true });

		const error = await execute(toolByName(environment.registrations, "grep"), { pattern: "x" }).catch(
			(e: unknown) => e,
		);

		expect(String((error as Error).message)).toContain("not installed on the remote host 构建机");
		expect(String((error as Error).message)).toContain("bash tool");
	});
});
