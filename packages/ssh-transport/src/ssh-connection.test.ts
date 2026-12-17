import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { type AddressInfo, createServer, type Server } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { SshOperationAbortedError, SshRemoteCommandError, SshTransportError } from "./errors.js";
import type {
	SshChannelInvocation,
	SshProcessInvocation,
	SshProcessResult,
	SshProcessRunner,
} from "./process-runner.js";
import { buildKillCommand, buildRemoteCommand, buildWriteFileCommand } from "./remote-command.js";
import { SshConnection } from "./ssh-connection.js";
import type { SshHost } from "./ssh-host.js";
import { unwrapLoginShellCommand } from "./testing.js";

const host: SshHost = { id: "build-01", label: "构建机", target: "build", source: "manual" };

function encode(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

function ok(stdout: string): SshProcessResult {
	return { exitCode: 0, stdout: encode(stdout), stderr: "", aborted: false };
}

/** 这次调用真正要远端 `/bin/sh` 执行的命令行。 */
function commandOf(invocation: SshProcessInvocation): string {
	return unwrapLoginShellCommand(String(invocation.argv.at(-1)));
}

/** 按远端命令内容依次应答，并记录每次调用，便于断言真正发出去的是什么。 */
function createRunner(reply: (remoteCommand: string) => SshProcessResult): {
	runner: SshProcessRunner;
	calls: SshProcessInvocation[];
} {
	const calls: SshProcessInvocation[] = [];
	const runner: SshProcessRunner = {
		run: async (invocation) => {
			calls.push(invocation);
			return reply(commandOf(invocation));
		},
	};
	return { runner, calls };
}

function connect(reply: (remoteCommand: string) => SshProcessResult) {
	const { runner, calls } = createRunner(reply);
	return { connection: new SshConnection(host, { runner, controlPath: "/tmp/cp" }), calls };
}

describe("远端平台探测", () => {
	it("Linux 用 GNU stat，macOS 用 BSD stat", async () => {
		const linux = connect(() => ok("Linux\nx86_64\n"));
		await expect(linux.connection.probePlatform()).resolves.toMatchObject({
			os: "Linux",
			arch: "x86_64",
			statFlavor: "gnu",
		});

		const mac = connect(() => ok("Darwin\narm64\n"));
		await expect(mac.connection.probePlatform()).resolves.toMatchObject({ statFlavor: "bsd" });
	});

	it("结果缓存，不会每次操作都多一次往返", async () => {
		const { connection, calls } = connect(() => ok("Linux\nx86_64\n"));
		await connection.probePlatform();
		await connection.probePlatform();
		expect(calls).toHaveLength(1);
	});
});

describe("远端文件读写", () => {
	it("读文件走原始字节，不经登录 shell——profile 的输出会混进文件内容", async () => {
		const { connection, calls } = connect(() => ok("file body"));
		await expect(connection.readFile("/srv/a.txt")).resolves.toEqual(encode("file body"));
		const remoteCommand = commandOf(calls[0]);
		expect(remoteCommand).toBe("cat -- '/srv/a.txt'");
		expect(remoteCommand).not.toContain("SHELL");
	});

	it("无 helper 的受管读取交由执行器限时收尾，超时不重发，普通读取不变", async () => {
		const calls: SshProcessInvocation[] = [];
		const connection = new SshConnection(host, {
			runner: {
				async run(request) {
					calls.push(request);
					if (!request.timeoutMs) return ok("ordinary");
					return { ...ok("partial"), exitCode: null, aborted: true, timedOut: true };
				},
			},
		});
		await expect(connection.readFile("/slow", undefined, { waitForHelperSettlement: true })).rejects.toMatchObject({
			name: "SshOperationAbortedError",
			verdict: "unverifiable",
			reason: "timeout",
		});
		await expect(connection.readFile("/ordinary")).resolves.toEqual(encode("ordinary"));
		expect(calls.map(commandOf)).toEqual(["cat -- '/slow'", "cat -- '/ordinary'"]);
		expect(calls[0].timeoutMs).toBeGreaterThan(0);
		expect(calls[0].timeoutMs).toBeLessThanOrEqual(240_000);
		expect(calls[1].timeoutMs).toBeUndefined();
	});

	it("首次解析 ~ 等待认证有时限，超时不缓存，下一次成功后才复用家目录", async () => {
		const { connection, calls } = connect(() => {
			if (calls.length === 1) return { ...ok("/partial"), exitCode: null, aborted: true, timedOut: true };
			return ok("/home/test");
		});
		await expect(connection.expandRemotePath("~/file")).rejects.toMatchObject({
			verdict: "unverifiable",
			reason: "timeout",
		});
		expect(calls.map((call) => call.timeoutMs)).toEqual([240_000]);
		await expect(connection.expandRemotePath("~/file")).resolves.toBe("/home/test/file");
		await expect(connection.expandRemotePath("~/next")).resolves.toBe("/home/test/next");
		expect(calls.map((call) => call.timeoutMs)).toEqual([240_000, 240_000]);
	});

	it("无 helper 时在派发前取消，不发起 ssh exec", async () => {
		const { connection, calls } = connect(() => ok("unexpected"));
		const controller = new AbortController();
		const read = connection.readFile("/cancelled", controller.signal, { waitForHelperSettlement: true });
		queueMicrotask(() => controller.abort());
		await expect(read).rejects.toMatchObject({ verdict: "unverifiable", reason: "aborted" });
		expect(calls).toHaveLength(0);
	});

	it("写文件先写同目录临时文件再 mv，内容走 stdin 而不是命令行", async () => {
		const { connection, calls } = connect(() => ok(""));
		await connection.writeFile("/srv/a.txt", encode("hello"));
		const remoteCommand = commandOf(calls[0]);
		expect(remoteCommand).toBe(
			buildWriteFileCommand("/srv/a.txt", remoteCommand.match(/\.tengen-tmp-[a-z0-9]+/)?.[0] ?? "", undefined, 5),
		);
		expect(calls[0].stdin).toEqual(encode("hello"));
	});

	it("读一个不存在的文件，报的是远端命令失败而不是传输故障", async () => {
		const { connection } = connect(() => ({
			exitCode: 1,
			stdout: new Uint8Array(),
			stderr: "cat: /srv/x: No such file or directory",
			aborted: false,
		}));
		await expect(connection.readFile("/srv/x")).rejects.toBeInstanceOf(SshRemoteCommandError);
	});
});

describe("streamFile 普通通道", () => {
	it("只发一次原始字节读取，按块交付且不重复追加 runner 的 stdout", async () => {
		const requests: SshProcessInvocation[] = [];
		const connection = new SshConnection(host, {
			runner: {
				async run(request) {
					requests.push(request);
					request.onStdout?.(Uint8Array.of(0, 255));
					request.onStdout?.(encode("尾"));
					return ok("duplicate");
				},
			},
		});
		const chunks: Uint8Array[] = [];
		await connection.streamFile("/a b", new AbortController().signal, (chunk) => chunks.push(chunk));
		expect(chunks).toEqual([Uint8Array.of(0, 255), encode("尾")]);
		expect(requests.map(commandOf)).toEqual(["cat -- '/a b'"]);
		expect(requests[0].timeoutMs).toBe(240_000);
	});

	it("仅返回 stdout 的替身仍可读取；超时不交付部分结果", async () => {
		const { connection, calls } = connect(() =>
			calls.length === 1 ? ok("whole") : { ...ok("partial"), aborted: true, timedOut: true },
		);
		const chunks: Uint8Array[] = [];
		const read = () => connection.streamFile("/test", new AbortController().signal, (chunk) => chunks.push(chunk));
		await read();
		await expect(read()).rejects.toMatchObject({ verdict: "unverifiable", reason: "timeout" });
		expect(chunks).toEqual([encode("whole")]);
	});

	it("消费失败取消执行器，忽略后续输出并保留原错", async () => {
		let stopped = false;
		const connection = new SshConnection(host, {
			runner: {
				async run(request) {
					request.onStdout?.(encode("first"));
					stopped = request.signal?.aborted === true;
					request.onStdout?.(encode("late"));
					return { ...ok(""), aborted: stopped };
				},
			},
		});
		const error = new Error("too large");
		const chunks: Uint8Array[] = [];
		await expect(
			connection.streamFile("/test", new AbortController().signal, (chunk) => {
				chunks.push(chunk);
				throw error;
			}),
		).rejects.toBe(error);
		expect(stopped).toBe(true);
		expect(chunks).toEqual([encode("first")]);
	});
});

describe("helper 文件操作", () => {
	async function connectHelper(
		answer?: (range: { offset: number; length: number }) => unknown,
		offline = () => false,
	) {
		const digest = createHash("sha256")
			.update(await readFile(import.meta.filename))
			.digest("hex");
		const commands: string[] = [];
		let reply!: (id: number, result: unknown) => void;
		const reads: number[] = [];
		const connection = new SshConnection(host, {
			helper: { resolveBinary: () => import.meta.filename },
			runner: {
				async run(request) {
					const cmd = commandOf(request);
					commands.push(cmd);
					if (cmd.includes("sha256sum")) request.onStdout?.(encode(digest));
					return ok(cmd.startsWith("uname") ? "Linux\nx86_64\n" : "/home/test");
				},
				open(request) {
					if (offline()) throw new Error("offline");
					reply = (id, result) => request.onStdout(encode(`${JSON.stringify({ id, result })}\n`));
					return {
						write(bytes) {
							const frame = JSON.parse(new TextDecoder().decode(bytes));
							if (frame.method === "hello") reply(frame.id, { protocolVersion: "1.1.0" });
							else if (frame.method === "pty.open") reply(frame.id, { id: "terminal" });
							else if (frame.method === "pty.close") reply(frame.id, {});
							else {
								reads.push(frame.id);
								if (answer && frame.method === "fs.readFile") reply(frame.id, answer(frame.params));
							}
						},
						end() {},
						kill() {},
						exited: new Promise(() => {}),
					};
				},
			},
		});
		const helper = await connection.helper();
		if (!helper) throw new Error("Missing test helper");
		commands.length = 0;
		return { connection, helper, commands, reads, reply };
	}

	it("曾可用的 helper 首次重连失败后可再次建立，且并发请求仍复用同一通道", async () => {
		let offline = false;
		const { connection, helper } = await connectHelper(undefined, () => offline);
		helper.close();
		offline = true;
		expect(await connection.helper()).toBeUndefined();
		offline = false;
		const [first, second] = await Promise.all([connection.helper(), connection.helper()]);
		expect(first?.isClosed).toBe(false);
		expect(second).toBe(first);
		first?.close();
	});

	describe("streamFile 受管 helper", () => {
		const block = 1024 * 1024;
		const data = Buffer.alloc(block, 255).toString("base64");
		it("正长度分段消费，最后一段不越过文件大小", async () => {
			const ranges: number[][] = [];
			const { connection, helper, commands } = await connectHelper(({ offset, length }) => {
				ranges.push([offset, length]);
				return { size: block + 1, data: offset ? "QQ==" : data };
			});
			const chunks: Uint8Array[] = [];
			await connection.streamFile("/test", new AbortController().signal, (chunk) => chunks.push(chunk));
			expect(ranges).toEqual([
				[0, block],
				[block, 1],
			]);
			expect(chunks.map((chunk) => [chunk.length, chunk[0]])).toEqual([
				[block, 255],
				[1, 65],
			]);
			expect(commands).toEqual([]);
			helper.close();
		});

		it.each(["short", "changed", "closed"])("第二段 %s 不交付、不改走普通通道", async (failure) => {
			const { connection, helper, commands } = await connectHelper(({ offset }) => {
				if (!offset) return { size: block + 2, data };
				return { size: block + (failure === "changed" ? 1 : 2), data: "QQ==" };
			});
			const sizes: number[] = [];
			const stream = connection.streamFile("/test", new AbortController().signal, (chunk) => {
				sizes.push(chunk.length);
				if (failure === "closed") helper.close();
			});
			await expect(stream).rejects.toMatchObject({ name: "SshTransportError", verdict: "unverifiable" });
			expect(sizes).toEqual([block]);
			expect(commands).toEqual([]);
			helper.close();
		});

		it("空文件正常结束，消费中断后同一 helper 仍可用", async () => {
			const { connection, helper, reads, commands } = await connectHelper(() =>
				reads.length === 1 ? { size: block + 1, data } : { size: 0, data: "" },
			);
			const signal = new AbortController().signal;
			const error = new Error("consumer stopped");
			await expect(
				connection.streamFile("/large", signal, () => {
					throw error;
				}),
			).rejects.toBe(error);
			const chunks: Uint8Array[] = [];
			await connection.streamFile("/empty", signal, (chunk) => chunks.push(chunk));
			expect(chunks).toEqual([]);
			expect(reads).toHaveLength(2);
			expect(commands).toEqual([]);
			helper.close();
		});

		it("分段读取和整文件受管读取共享未决额度，超时后迟到数据不交付", async () => {
			const { connection, helper, reads, reply, commands } = await connectHelper();
			const signal = new AbortController().signal;
			const chunks: Uint8Array[] = [];
			const stream = () => connection.streamFile("/test", signal, (chunk) => chunks.push(chunk));
			vi.useFakeTimers();
			try {
				const fileReads = Array.from({ length: 15 }, () =>
					connection.readFile("/slow", signal, { waitForHelperSettlement: true }),
				);
				const batch = Promise.allSettled([stream(), ...fileReads]);
				await vi.advanceTimersByTimeAsync(60_000);
				expect((await batch)[0]).toMatchObject({ status: "rejected", reason: { reason: "timeout" } });
				await expect(stream()).rejects.toBeInstanceOf(SshTransportError);
				reply(reads[15], { size: 1, data: "QQ==" });
				await vi.advanceTimersByTimeAsync(0);
				const next = stream();
				reply(reads[16], { size: 1, data: "Qg==" });
				await next;
				expect(chunks).toEqual([Buffer.from("B")]);
				expect(commands).toEqual([]);
			} finally {
				helper.close();
				vi.useRealTimers();
			}
		});

		it("在途取消等待原回执，取消后不发送下一段", async () => {
			const { connection, helper, reads, reply, commands } = await connectHelper();
			const controller = new AbortController();
			const chunks: Uint8Array[] = [];
			const stream = connection.streamFile("/test", controller.signal, (chunk) => chunks.push(chunk));
			controller.abort();
			const settled = Promise.allSettled([stream]);
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(await Promise.race([settled, Promise.resolve("pending")])).toBe("pending");
			reply(reads[0], { size: block + 1, data });
			await expect(stream).rejects.toMatchObject({ reason: "aborted" });
			expect(reads).toHaveLength(1);
			expect(chunks).toEqual([]);
			expect(commands).toEqual([]);
			helper.close();
		});
	});

	it.each([
		["readFile", (c: SshConnection) => c.readFile("/test")],
		["readFileHead", (c: SshConnection) => c.readFileHead("/test", 8)],
		["readFileRange", (c: SshConnection) => c.readFileRange("/test", 2, 8)],
		["stat", (c: SshConnection) => c.stat("/test")],
		["writeFile", (c: SshConnection) => c.writeFile("/test", encode("data"))],
		["makeDirectory", (c: SshConnection) => c.makeDirectory("/test")],
		["rename", (c: SshConnection) => c.rename("/test", "/new")],
		["remove", (c: SshConnection) => c.remove("/test")],
		["createEntry", (c: SshConnection) => c.createEntry("/test", "file")],
	] as const)("%s 已派发但回执前断连，结果不可核实且不再执行第二次", async (_, invoke) => {
		const { connection, helper, commands, reads } = await connectHelper();
		const pending = invoke(connection);
		expect(reads).toHaveLength(1);
		helper.close();
		const [result] = await Promise.allSettled([pending]);
		expect(commands).toEqual([]);
		expect(result).toMatchObject({
			status: "rejected",
			reason: { name: "SshTransportError", hostId: host.id, verdict: "unverifiable" },
		});
	});

	it.each(["writeFile", "makeDirectory"])("%s 选择 helper 时取消，不派发也不切换通道重试", async (name) => {
		const { connection, helper, commands, reads } = await connectHelper();
		const controller = new AbortController();
		vi.spyOn(helper, "isClosed", "get").mockImplementationOnce(() => {
			controller.abort();
			return false;
		});
		const pending =
			name === "writeFile"
				? connection.writeFile("/test", encode("data"), controller.signal, "a".repeat(64))
				: connection.makeDirectory("/test", controller.signal);
		helper.close();
		await expect(pending).rejects.toMatchObject({ verdict: "unverifiable", reason: "aborted" });
		expect(reads).toEqual([]);
		expect(commands).toEqual([]);
	});

	it("同一目标已有写入未结算时，另一个旧修订不能同时提交", async () => {
		const { connection, helper, reads, reply, commands } = await connectHelper();
		const revision = createHash("sha256").update("before").digest("hex");
		const first = connection.writeFile("/test", encode("one"), undefined, revision);
		const second = connection.writeFile("/test", encode("two"), undefined, revision);
		const results = Promise.allSettled([first, second]);
		for (const id of reads) reply(id, {});
		expect(await results).toMatchObject([
			{ status: "fulfilled" },
			{ status: "rejected", reason: { stderr: "ECONFLICT" } },
		]);
		const retry = connection.writeFile("/test", encode("third"));
		reply(reads.at(-1)!, {});
		await retry;
		expect(commands).toEqual([]);
		helper.close();
	});

	it("派发前 helper 已关闭，新读取仍通过 ssh exec 执行一次", async () => {
		const { connection, helper, commands, reads } = await connectHelper();
		helper.close();
		await expect(connection.readFile("/test")).resolves.toEqual(encode("/home/test"));
		expect(reads).toEqual([]);
		expect(commands).toEqual(["cat -- '/test'"]);
	});

	it.each(["reply", "close"])("受管读取取消后，等到真实回执或通道关闭才结算（%s）", async (mode) => {
		const { connection, helper, commands, reads, reply } = await connectHelper();
		const controller = new AbortController();
		const options = { waitForHelperSettlement: true };
		const pending = connection.readFile("/managed", controller.signal, options);
		const outcome = Promise.allSettled([pending]);
		controller.abort();
		// 同通道的直接调用必须立即取消；此时受管请求尚未收到自己的回执。
		const direct = new AbortController();
		const other = connection.readFile("/other", direct.signal);
		direct.abort();
		await expect(other).rejects.toBeInstanceOf(SshOperationAbortedError);
		await expect(connection.readFile("/never", controller.signal, options)).rejects.toBeInstanceOf(
			SshOperationAbortedError,
		);
		expect(reads).toHaveLength(2);
		expect(await Promise.race([outcome, Promise.resolve("pending")])).toBe("pending");
		if (mode === "reply") reply(reads[0], { data: "QQ==" });
		else helper.close();
		await expect(outcome).resolves.toEqual([{ status: "rejected", reason: expect.any(SshOperationAbortedError) }]);
		expect(commands).toEqual([]);
		helper.close();
	});

	it("受管读取无回执时限时结算，未决配额只由真实回执释放，且不阻断 PTY", async () => {
		const { connection, helper, commands, reads, reply } = await connectHelper();
		const controller = new AbortController();
		const read = (signal?: AbortSignal) => connection.readFile("/slow", signal, { waitForHelperSettlement: true });
		vi.useFakeTimers();
		try {
			const batch = Promise.allSettled(
				Array.from({ length: 16 }, (_, i) => read(i === 0 ? controller.signal : undefined)),
			);
			controller.abort();
			await vi.advanceTimersByTimeAsync(60_000);
			const results = await Promise.race([batch, Promise.resolve("pending" as const)]);
			if (results === "pending") throw new Error("Managed reads never settled");
			for (const [i, result] of results.entries()) {
				expect(result).toMatchObject({
					status: "rejected",
					reason: {
						name: "SshOperationAbortedError",
						verdict: "unverifiable",
						reason: i === 0 ? "aborted" : "timeout",
					},
				});
			}
			await expect(read()).rejects.toMatchObject({ name: "SshTransportError", verdict: "unverifiable" });
			expect(reads).toHaveLength(16);
			const pty = await connection.openPty({ cwd: "/srv", cols: 80, rows: 24 });
			expect(pty.backend).toBe("helper");
			const direct = connection.readFile("/direct");
			reply(reads[16], { data: "Qg==" });
			await expect(direct).resolves.toEqual(Buffer.from("B"));
			reply(reads[0], { data: "QQ==" });
			await vi.advanceTimersByTimeAsync(0);
			const next = read();
			reply(reads[17], { data: "Qw==" });
			await expect(next).resolves.toEqual(Buffer.from("C"));
			expect(vi.getTimerCount()).toBe(0);
			expect(commands).toEqual([]);
			pty.close();
		} finally {
			helper.close();
			vi.useRealTimers();
		}
	});

	it.each(["late", "closed", "range"])("取消后不接收迟到内容或改走另一条通道（%s）", async (mode) => {
		const { connection, helper, commands, reads, reply } = await connectHelper();
		const controller = new AbortController();
		const pending =
			mode === "range"
				? connection.readFileRange("/test", 2, 8, controller.signal)
				: connection.readFile("/test", controller.signal);
		controller.abort();
		if (mode !== "closed") {
			const other = connection.readFile("/other");
			reply(reads[0], { data: "QQ==" });
			reply(reads[1], { data: "Qg==" });
			expect(Buffer.from(await other).toString()).toBe("B");
		}
		helper.close();
		await expect(pending).rejects.toBeInstanceOf(SshOperationAbortedError);
		await expect(connection.readFile("/never", controller.signal)).rejects.toBeInstanceOf(SshOperationAbortedError);
		expect(commands).toEqual([]);
	});
});

describe("目录列举", () => {
	it("解析出类型、大小与修改时间，并去掉 find 的 ./ 前缀", async () => {
		const { connection } = connect((remoteCommand) =>
			remoteCommand.includes("uname")
				? ok("Linux\nx86_64\n")
				: ok("directory\t4096\t1700000000\t./src\nregular file\t12\t1700000001\t./a b.txt\n"),
		);
		await expect(connection.listDirectory("/srv")).resolves.toEqual([
			{ name: "src", kind: "directory", sizeBytes: 4096, modifiedAtSeconds: 1700000000 },
			{ name: "a b.txt", kind: "file", sizeBytes: 12, modifiedAtSeconds: 1700000001 },
		]);
	});

	it("路径不存在时 stat 返回 null——这是远端给出的答复", async () => {
		const { connection } = connect((remoteCommand) =>
			remoteCommand.includes("uname") ? ok("Linux\nx86_64\n") : ok(""),
		);
		await expect(connection.stat("/srv/missing")).resolves.toBeNull();
	});
});

describe("失败分类（ADR-0124 执行边界）", () => {
	it.each(["ENOENT", "no-exit-code"])("读文件时本机进程异常 %s 不能冒充远端答复", async (failure) => {
		const { connection, calls } = connect(() => {
			if (failure === "ENOENT") throw Object.assign(new Error("spawn ssh ENOENT"), { code: "ENOENT" });
			return { ...ok("partial"), exitCode: null };
		});
		await expect(connection.readFile("/file", undefined, { waitForHelperSettlement: true })).rejects.toMatchObject({
			name: "SshTransportError",
			hostId: host.id,
			verdict: "unverifiable",
		});
		expect(calls.map(commandOf)).toEqual(["cat -- '/file'"]);
	});

	it("ssh 退出 255 判为传输故障，判定是 unverifiable 而不是 exited", async () => {
		const { connection } = connect(() => ({
			exitCode: 255,
			stdout: new Uint8Array(),
			stderr: "ssh: connect to host build port 22: Connection refused",
			aborted: false,
		}));
		const error = await connection.readFile("/srv/a").catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SshTransportError);
		expect((error as SshTransportError).verdict).toBe("unverifiable");
	});

	it("Windows 上 ssh 以 -1 退出（Node 报成 4294967295）同样是传输故障", async () => {
		// 远端命令的退出码只能落在 0–255，这个值只可能是本机 ssh 自己给的。
		const { connection } = connect(() => ({
			exitCode: 4294967295,
			stdout: new Uint8Array(),
			stderr: "Read from remote host 192.0.2.10: Unknown error",
			aborted: false,
		}));
		const error = await connection.probePlatform().catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SshTransportError);
		expect((error as Error).message).toMatch(/^Cannot reach 构建机: Read from remote host/);
	});

	it("取消同样是 unverifiable：远端可能已经执行完了", async () => {
		const { connection } = connect(() => ({
			exitCode: null,
			stdout: new Uint8Array(),
			stderr: "",
			aborted: true,
		}));
		const error = await connection.exec("make").catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SshOperationAbortedError);
		expect((error as SshOperationAbortedError).verdict).toBe("unverifiable");
	});

	it("超时与取消分得开，调用方才能告诉模型「跑太久了」而不是「被取消了」", async () => {
		const { connection } = connect((remoteCommand) =>
			remoteCommand.includes("uname")
				? ok("Linux\nx86_64\n")
				: { exitCode: null, stdout: new Uint8Array(), stderr: "", aborted: true, timedOut: true },
		);
		const error = await connection.exec("make").catch((e: unknown) => e);
		expect((error as SshOperationAbortedError).reason).toBe("timeout");
	});

	it("取消的那一刻就去远端杀进程组，不等本地 ssh 自己退出", async () => {
		// 没有 pty，关通道不会让远端进程结束；而远端进程攥着 stdout 时，本地 ssh 也未必退得出来。
		const calls: SshProcessInvocation[] = [];
		const controller = new AbortController();
		const runner: SshProcessRunner = {
			run: (invocation) => {
				calls.push(invocation);
				const remoteCommand = commandOf(invocation);
				if (remoteCommand.includes("uname")) return Promise.resolve(ok("Linux\nx86_64\n"));
				if (!remoteCommand.includes("npm run dev")) return Promise.resolve(ok(""));
				// 用户命令一直不结束，直到被掐断。
				return new Promise((resolve) => {
					invocation.signal?.addEventListener("abort", () =>
						resolve({ exitCode: null, stdout: new Uint8Array(), stderr: "", aborted: true }),
					);
				});
			},
		};
		const connection = new SshConnection(host, { runner, controlPath: "/tmp/cp" });

		const pending = connection.exec("npm run dev", { signal: controller.signal }).catch((e: unknown) => e);
		await vi.waitFor(() => expect(calls).toHaveLength(2));
		controller.abort();

		const error = await pending;
		expect(error).toBeInstanceOf(SshOperationAbortedError);
		expect((error as SshOperationAbortedError).reason).toBe("aborted");
		const commands = calls.map((call) => commandOf(call));
		const token = commands[1].match(/tengen-exec-[0-9a-f]+/)?.[0] ?? "";
		expect(commands[2]).toBe(buildKillCommand(token));
	});

	it("超时由连接自己计时，到点同样先杀远端再报超时", async () => {
		const calls: string[] = [];
		const runner: SshProcessRunner = {
			run: (invocation) => {
				const remoteCommand = commandOf(invocation);
				calls.push(remoteCommand);
				if (remoteCommand.includes("uname")) return Promise.resolve(ok("Linux\nx86_64\n"));
				if (!remoteCommand.includes("sleep 999")) return Promise.resolve(ok(""));
				return new Promise((resolve) => {
					invocation.signal?.addEventListener("abort", () =>
						resolve({ exitCode: null, stdout: new Uint8Array(), stderr: "", aborted: true }),
					);
				});
			},
		};
		const connection = new SshConnection(host, { runner, controlPath: "/tmp/cp" });

		const error = await connection.exec("sleep 999", { timeoutMs: 30 }).catch((e: unknown) => e);

		expect((error as SshOperationAbortedError).reason).toBe("timeout");
		expect(calls.some((command) => command.includes("kill -TERM"))).toBe(true);
	});

	it("本地 ssh 被外部杀掉时不报成功：远端命令的结局不可知", async () => {
		const { connection } = connect((remoteCommand) =>
			remoteCommand.includes("uname")
				? ok("Linux\nx86_64\n")
				: { exitCode: null, stdout: new Uint8Array(), stderr: "", aborted: false },
		);
		await expect(connection.exec("make")).rejects.toBeInstanceOf(SshTransportError);
	});

	it("命令返回非零是 exited——远端确实回答了", async () => {
		const { connection } = connect(() => ({
			exitCode: 2,
			stdout: new Uint8Array(),
			stderr: "boom",
			aborted: false,
		}));
		const error = await connection.makeDirectory("/srv/x").catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SshRemoteCommandError);
		expect((error as SshRemoteCommandError).verdict).toBe("exited");
		expect((error as SshRemoteCommandError).exitCode).toBe(2);
	});
});

describe("用户命令执行", () => {
	it("先建立连接再跑命令：认证不能受调用方那条短超时的约束", async () => {
		// 口令、2FA 和指纹确认只发生在第一条命令上。若它跟着「这条命令该跑多久」的
		// 超时走，用户还在输密码时 ssh 就被杀了，表现为输完密码却提示连接失败。
		const { connection, calls } = connect((remoteCommand) =>
			remoteCommand.includes("uname") ? ok("Linux\nx86_64\n") : ok(""),
		);

		await connection.exec("npm test", { timeoutMs: 1_000 });

		expect(commandOf(calls[0])).toContain("uname");
		expect(calls[0].timeoutMs).toBeGreaterThan(60_000);
	});

	it("带工作目录与流式输出，退出码原样返回而不抛", async () => {
		const onStdout = vi.fn();
		const { connection, calls } = connect((remoteCommand) =>
			// 第一条命令是建立连接的平台探测；用户命令才是被测的那一条。
			remoteCommand.includes("uname")
				? ok("Linux\nx86_64\n")
				: { exitCode: 1, stdout: encode("test failed"), stderr: "", aborted: false },
		);
		await expect(connection.exec("npm test", { cwd: "/srv/app", onStdout })).resolves.toMatchObject({
			exitCode: 1,
		});
		// 引用语义由 remote-command 的测试守住，这里只证明 cwd 确实被透传下去。
		const userCommand = calls.map((call) => commandOf(call)).at(-1);
		const processToken = userCommand?.match(/tengen-exec-[0-9a-f]+/)?.[0];
		expect(userCommand).toBe(buildRemoteCommand("npm test", { cwd: "/srv/app", processToken }));
	});
});

describe("远端端口与进程", () => {
	it("ssh exec 路径下多问一次 ps 补上启动时间，22 照样列出但标成敏感", async () => {
		const { connection, calls } = connect((command) => {
			if (command.startsWith("uname")) return ok("Linux\nx86_64\n");
			if (command.includes("@tengen-listeners")) {
				return ok(
					[
						"@tengen-listeners ss",
						'LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=1234,fd=23))',
						'LISTEN 0 128 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=800,fd=3))',
					].join("\n"),
				);
			}
			if (command.includes("ps -o pid=")) return ok("1234 00:10 node server.js\n");
			return ok("");
		});

		const scan = await connection.listListeningPorts();

		// 一次 ps 问完所有 pid，不按端口逐个往返。
		expect(calls.filter((call) => commandOf(call).includes("ps -o pid="))).toHaveLength(1);
		const app = scan.ports.find((port) => port.port === 3000);
		expect(app).toMatchObject({ command: "node server.js", sensitive: false });
		expect(app?.startedAt).toBeLessThanOrEqual(Date.now() - 10_000);
		expect(scan.ports.find((port) => port.port === 22)).toMatchObject({ sensitive: true, processName: "sshd" });
	});

	it("ps 失败只是少了时间，扫描本身照常返回", async () => {
		const { connection } = connect((command) => {
			if (command.startsWith("uname")) return ok("Linux\nx86_64\n");
			if (command.includes("@tengen-listeners")) {
				return ok('@tengen-listeners ss\nLISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=1234,fd=23))\n');
			}
			return { exitCode: 127, stdout: encode(""), stderr: "ps: not found", aborted: false };
		});

		const scan = await connection.listListeningPorts();

		expect(scan.ports).toHaveLength(1);
		expect(scan.ports[0]).toMatchObject({ port: 3000, processName: "node", sensitive: false });
		expect(scan.ports[0]?.startedAt).toBeUndefined();
	});

	it("终止进程：退出、还活着、没权限三种结局分得开", async () => {
		const exited = connect(() => ok(""));
		await expect(exited.connection.terminateProcess(1234)).resolves.toEqual({ exited: true });
		expect(commandOf(exited.calls[0])).toContain("kill -s TERM 1234");

		const alive = connect(() => ({ exitCode: 3, stdout: encode(""), stderr: "", aborted: false }));
		await expect(alive.connection.terminateProcess(1234, { force: true })).resolves.toEqual({ exited: false });
		expect(commandOf(alive.calls[0])).toContain("kill -s KILL 1234");

		const denied = connect(() => ({
			exitCode: 1,
			stdout: encode(""),
			stderr: "kill: (800) - Operation not permitted",
			aborted: false,
		}));
		await expect(denied.connection.terminateProcess(800)).rejects.toThrow(/Operation not permitted/);
	});
});

describe("不复用连接时的端口转发", () => {
	/** 一个能开通道的执行器：`ssh -N` 被替换成 `behave` 描述的行为。 */
	function connectWithChannels(
		behave: (localPort: number) => { exited: Promise<{ exitCode: number | null; stderr: string }>; kill: () => void },
	) {
		const opened: SshChannelInvocation[] = [];
		const runner: SshProcessRunner = {
			run: async () => ok("Linux\nx86_64\n"),
			open: (invocation) => {
				opened.push(invocation);
				const spec = invocation.argv[invocation.argv.indexOf("-L") + 1] ?? "";
				const channel = behave(Number(spec.split(":")[0]));
				return { write: () => {}, end: () => {}, kill: channel.kill, exited: channel.exited };
			},
		};
		return { connection: new SshConnection(host, { runner }), opened };
	}

	async function freePort(): Promise<number> {
		const server = createServer();
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const port = (server.address() as AddressInfo).port;
		await new Promise((resolve) => server.close(resolve));
		return port;
	}

	it("本机端口能连上即算建成；撤销时结束那个 ssh 进程", async () => {
		const localPort = await freePort();
		let server: Server | undefined;
		let finish: (exit: { exitCode: number | null; stderr: string }) => void = () => {};
		const { connection, opened } = connectWithChannels((port) => {
			// 模拟 ssh 认证花了一点时间才开始监听。
			setTimeout(() => {
				server = createServer((socket) => socket.destroy()).listen(port, "127.0.0.1");
			}, 150);
			return {
				exited: new Promise((resolve) => {
					finish = resolve;
				}),
				kill: () => {
					server?.close();
					finish({ exitCode: null, stderr: "" });
				},
			};
		});

		await connection.forwardPort(localPort, 3000);
		expect(opened).toHaveLength(1);
		// 同一条转发再要一次不会多起一个进程。
		await connection.forwardPort(localPort, 3000);
		expect(opened).toHaveLength(1);

		await connection.cancelPortForward(localPort, 3000);
		await connection.forwardPort(localPort, 3000);
		expect(opened).toHaveLength(2);
		await connection.cancelPortForward(localPort, 3000);
	});

	it("ssh 在转发建成前退出时，把它给的原因报出来", async () => {
		const localPort = await freePort();
		const { connection } = connectWithChannels(() => ({
			exited: Promise.resolve({
				exitCode: 255,
				stderr: "channel_setup_fwd_listener_tcpip: cannot listen to port\n",
			}),
			kill: () => {},
		}));

		const error = await connection.forwardPort(localPort, 3000).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(SshTransportError);
		expect((error as Error).message).toMatch(/cannot listen to port/);
	});
});

/**
 * 一个不是 ssh 的本机 POSIX 主机：argv 完全由子类决定。
 *
 * 本机 WSL 发行版走的就是这条路（docs/adr/wsl-local-posix-host.md）——复用全部文件操作与命令执行，
 * 只把「怎么起一条到 /bin/sh 的路」换掉。
 */
class LocalPosixHost extends SshConnection {
	constructor(runner: SshProcessRunner) {
		super({ id: "local-posix", label: "本机 POSIX" }, { runner });
	}

	protected override buildArgv(remoteCommand: string): string[] {
		return ["local-posix", "--", "/bin/sh", "-c", remoteCommand];
	}
}

describe("传输扩展点", () => {
	it("重写 buildArgv 即可换传输，文件操作与命令执行原样复用", async () => {
		const { runner, calls } = createRunner((command) => ok(command.startsWith("cat ") ? "远端内容" : ""));
		const connection = new LocalPosixHost(runner);

		await expect(connection.readFile("/repo/a.txt")).resolves.toEqual(encode("远端内容"));
		await connection.exec("echo hi", { cwd: "/repo" });

		// 每次调用都走子类的 argv：没有 ssh、也没有登录 shell 包装。
		// （exec 会先探测平台，所以这里断言「全部」而不是固定条数。）
		expect(calls.length).toBeGreaterThanOrEqual(2);
		expect(new Set(calls.map((call) => call.argv[0]))).toEqual(new Set(["local-posix"]));
		expect(new Set(calls.map((call) => call.argv[2]))).toEqual(new Set(["/bin/sh"]));
	});

	it("cwd 仍然由共享的远端脚本负责，不需要传输自己处理", async () => {
		const { runner, calls } = createRunner(() => ok(""));
		await new LocalPosixHost(runner).exec("echo hi", { cwd: "/srv/app" });

		// 脚本在整条命令串里被二次引用，单引号会转义，所以只断言路径本身出现在 `cd` 之后。
		const command = commandOf(calls.at(-1) as SshProcessInvocation);
		expect(command).toContain("/srv/app");
		expect(command).toMatch(/cd .*\/srv\/app/);
	});

	it("非 ssh 主机上要 ssh 专有字段的操作明确报错，而不是拼出一条假命令", async () => {
		const { runner } = createRunner(() => ok(""));
		const connection = new SshConnection(
			{ id: "local-posix", label: "本机 POSIX" },
			{ runner, controlPath: "/tmp/cp" },
		);

		await expect(connection.forwardPort(5173, 5173)).rejects.toThrow(/is not an SSH host/);
	});
});
