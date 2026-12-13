import { describe, expect, it } from "vitest";
import type { SshProcessInvocation, SshProcessResult, SshProcessRunner } from "./process-runner.js";
import { SshConnectionManager } from "./ssh-connection-manager.js";
import { unwrapLoginShellCommand } from "./testing.js";
import { WslConnection } from "./wsl-connection.js";

function encode(text: string): Uint8Array {
	return new TextEncoder().encode(text);
}

function ok(stdout = ""): SshProcessResult {
	return { exitCode: 0, stdout: encode(stdout), stderr: "", aborted: false };
}

function createRunner(reply: (remoteCommand: string) => SshProcessResult): {
	runner: SshProcessRunner;
	calls: SshProcessInvocation[];
} {
	const calls: SshProcessInvocation[] = [];
	const runner: SshProcessRunner = {
		run: async (invocation) => {
			calls.push(invocation);
			return reply(unwrapLoginShellCommand(String(invocation.argv.at(-1))));
		},
	};
	return { runner, calls };
}

const host = { id: "wsl-ubuntu", label: "WSL：Ubuntu", distro: "Ubuntu" };

function connect(reply: (remoteCommand: string) => SshProcessResult) {
	const { runner, calls } = createRunner(reply);
	return { connection: new WslConnection(host, { runner }), calls };
}

describe("WSL 连接（替身 runner）", () => {
	it("把命令串交给 wsl.exe 的 exec 形式（`--` 会重解析参数，必须用 `--exec`）", async () => {
		const { connection, calls } = connect(() => ok(""));
		await connection.exec("echo hi");

		const argv = calls.at(-1)?.argv ?? [];
		expect(argv.slice(0, 5)).toEqual(["-d", "Ubuntu", "--exec", "/bin/sh", "-c"]);
	});

	it("cwd 由共享的远端脚本负责，不需要 WSL 的 --cd", async () => {
		const { connection, calls } = connect(() => ok("Linux\nx86_64\n"));
		await connection.exec("echo hi", { cwd: "/srv/app" });

		const command = String(calls.at(-1)?.argv.at(-1));
		expect(command).toMatch(/cd .*\/srv\/app/);
	});

	it("文件操作复用同一套远端命令（读写走原始字节，不经过登录 shell）", async () => {
		const { connection, calls } = connect((command) => (command.startsWith("cat ") ? ok("内容") : ok("")));

		await expect(connection.readFile("/srv/app/a.txt")).resolves.toEqual(encode("内容"));
		expect(unwrapLoginShellCommand(String(calls.at(-1)?.argv.at(-1)))).toContain("cat -- '/srv/app/a.txt'");
	});

	it("平台探测认出 Linux，不需要特殊分支", async () => {
		const { connection } = connect(() => ok("Linux\nx86_64\n"));

		await expect(connection.probePlatform()).resolves.toMatchObject({ os: "Linux", statFlavor: "gnu" });
	});

	it("端口转发直接视为完成：WSL 2 的端口本来就在本机 localhost 上", async () => {
		const { connection, calls } = connect(() => ok("Linux\nx86_64\n"));

		await expect(connection.forwardPort(5173, 5173)).resolves.toBeUndefined();
		// 没有为转发起任何进程。
		expect(calls.filter((call) => String(call.argv.at(-1)).includes("-L"))).toEqual([]);
	});

	it("交互式终端不走这条连接，明确报错而不是起一个假的 pty", async () => {
		const { connection } = connect(() => ok(""));

		await expect(connection.openPty()).rejects.toThrow(/opened through a local pty/);
	});
});

it("连接管理器按 host kind 分派，WSL 不读取 SSH 凭据或启用 SSH helper", () => {
	const { runner } = createRunner(() => ok());
	const manager = new SshConnectionManager({
		runner,
		resolveHost: (id) => ({ id, label: "Ubuntu", target: "Ubuntu", source: "manual", kind: "wsl" }),
		resolveEnv: () => {
			throw new Error("SSH credentials must not be accessed");
		},
	});
	expect(manager.connection(host.id)).toBeInstanceOf(WslConnection);
	const old = manager.connection(host.id);
	manager.invalidate(host.id);
	expect(manager.connection(host.id)).not.toBe(old);
});
