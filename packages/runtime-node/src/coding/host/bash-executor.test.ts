import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createNodeHostBashExecutor } from "./bash-executor.js";

describe("Node Bash host", () => {
	it("preserves sanitized output, streaming and exit status", async () => {
		const chunks: string[] = [];
		const executor = createNodeHostBashExecutor({
			resolveShell: () => ({ executable: process.execPath, args: ["-e"] }),
		});

		const result = await executor.execute(
			"process.stdout.write('\\u001b[31mstdout\\r\\n');process.stderr.write('stderr');process.exitCode=7",
			{ onChunk: (chunk) => chunks.push(chunk) },
		);

		expect(result.output).toBe("stdout\nstderr");
		expect(result.output).toBe(chunks.join(""));
		expect(result).toMatchObject({ exitCode: 7, cancelled: false, truncated: false });
	});

	it("优先使用调用的工作目录，并保留宿主目录、环境和一次命令前缀", async () => {
		const fallback = dirname(import.meta.dirname);
		const executor = createNodeHostBashExecutor({
			resolveShell: () => ({
				executable: process.execPath,
				args: ["-e"],
				commandPrefix: "process.stdout.write(process.env.MARKER);",
			}),
			workingDirectory: () => fallback,
			environment: () => ({ MARKER: "prefix:" }),
		});
		const command = "process.stdout.write(process.cwd())";
		const result = await executor.execute(command, { cwd: import.meta.dirname });
		expect(result.output).toBe(`prefix:${realpathSync.native(import.meta.dirname)}`);
		expect((await executor.execute(command)).output).toBe(`prefix:${realpathSync.native(fallback)}`);
	});

	it.each(["ssh://host/project", "SSH://host/project"])("本机宿主拒绝远端目录 %s，不解析本机 shell", async (cwd) => {
		const executor = createNodeHostBashExecutor({
			resolveShell: () => {
				throw new Error("Unexpected local shell");
			},
			workingDirectory: () => cwd,
		});
		await expect(executor.execute("ignored", { cwd })).rejects.toThrow(/SSH workspace/i);
		await expect(executor.execute("ignored")).rejects.toThrow(/SSH workspace/i);
	});

	it("收到首段输出后取消，保留已有输出且不返回成功码", async () => {
		const controller = new AbortController();
		const executor = createNodeHostBashExecutor({
			resolveShell: () => ({ executable: process.execPath, args: ["-e"] }),
		});
		const result = await executor.execute("process.stdout.write('ready');setTimeout(() => {}, 10000)", {
			signal: controller.signal,
			onChunk: () => controller.abort(),
		});
		expect(result).toMatchObject({ output: "ready", cancelled: true, exitCode: undefined, truncated: false });
	});

	it("启动失败不得返回已取消或误报成功", async () => {
		const executor = createNodeHostBashExecutor({
			resolveShell: () => ({ executable: join(import.meta.dirname, "missing-bash-test"), args: [] }),
		});
		await expect(executor.execute("ignored")).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("settles when a daemon keeps inherited output pipes open after the shell exits", async () => {
		const executor = createNodeHostBashExecutor({
			resolveShell: () => ({ executable: process.execPath, args: ["-e"] }),
		});
		const startedAt = Date.now();

		const result = await executor.execute(createDaemonCommand());

		expect(result).toMatchObject({ exitCode: 0, cancelled: false });
		expect(Date.now() - startedAt).toBeLessThan(2_500);
	});

	it("keeps the pre-aborted result contract", async () => {
		const controller = new AbortController();
		controller.abort();
		const executor = createNodeHostBashExecutor({
			resolveShell: () => ({ executable: process.execPath, args: ["-e"] }),
		});

		await expect(executor.execute("setTimeout(() => {}, 1000)", { signal: controller.signal })).resolves.toEqual({
			output: "",
			exitCode: undefined,
			cancelled: true,
			truncated: false,
		});
	});

	it("显式注入的操作可以自行处理远端目录，不套本机前缀或取消语义", async () => {
		const executor = createNodeHostBashExecutor({
			resolveShell: () => {
				throw new Error("Unexpected local shell");
			},
		});
		const result = await executor.executeWithOperations("print", "ssh://host/project", {
			async exec(command, cwd, { onData }) {
				onData(Buffer.from(`${cwd}:${command}`));
				return { exitCode: null };
			},
		});
		expect(result).toMatchObject({ output: "ssh://host/project:print", exitCode: undefined, cancelled: false });
	});

	it("uses the operation boundary without spawning a second process", async () => {
		const executor = createNodeHostBashExecutor({
			resolveShell: () => ({ executable: process.execPath, args: ["-e"] }),
		});
		const operations = {
			exec: vi.fn(async (_command: string, _cwd: string, options: { onData: (data: Buffer) => void }) => {
				options.onData(Buffer.from("operation output"));
				return { exitCode: 3 };
			}),
		};

		await expect(executor.executeWithOperations("command", "C:/workspace", operations)).resolves.toMatchObject({
			output: "operation output",
			exitCode: 3,
			cancelled: false,
		});
		expect(operations.exec).toHaveBeenCalledOnce();
	});
});

function createDaemonCommand(): string {
	const daemonScript = "setTimeout(() => process.exit(0), 5000)";
	return [
		"const { spawn } = require('node:child_process')",
		`const child = spawn(process.execPath, ['-e', ${JSON.stringify(daemonScript)}], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] })`,
		"child.unref()",
	].join(";");
}
