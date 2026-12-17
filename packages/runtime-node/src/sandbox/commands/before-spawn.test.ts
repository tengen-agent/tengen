import type * as childProcess from "node:child_process";
import { EventEmitter, getEventListeners } from "node:events";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import type * as os from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLinuxBubblewrapCommandOperations } from "./linux-bubblewrap.js";
import { createMacosSeatbeltCommandOperations } from "./macos-seatbelt.js";
import { createWindowsSandboxCommandOperations } from "./windows-host.js";

// 真实构建策略、临时配置与 shim，只在进程边界和宿主目录替换为受控环境。
const fixture = vi.hoisted(() => ({ root: "", events: [] as string[] }));
vi.mock("node:os", async (importOriginal) => ({
	...(await importOriginal<typeof os>()),
	tmpdir: () => fixture.root,
	homedir: () => fixture.root,
}));
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof childProcess>()),
	spawn() {
		fixture.events.push("spawn");
		const child = Object.assign(new EventEmitter(), { kill: () => true });
		queueMicrotask(() => child.emit("close", 0));
		return child;
	},
}));

beforeEach(async () => {
	fixture.root = await mkdtemp(join(import.meta.dirname, ".sandbox-spawn-"));
	fixture.events.length = 0;
});
afterEach(async () => {
	await rm(fixture.root, { recursive: true, force: true });
});

it.each(["darwin", "win32"])("%s 异步准备中已取消，不再申请执行许可或启动", async (platform) => {
	const resolveShell = () => ({ executable: "/bin/sh", args: ["-c"] });
	const operations =
		platform === "darwin"
			? createMacosSeatbeltCommandOperations({ resolveShell, sandboxExecPath: process.execPath })
			: createWindowsSandboxCommandOperations(process.execPath, resolveShell);
	const controller = new AbortController();
	const result = operations.exec("true", fixture.root, {
		env: { TENGEN_HOME: fixture.root, PATH: "", TENGEN_CLI_APP_PATH: "" },
		signal: controller.signal,
		onData: () => {},
		beforeSpawn: () => {
			fixture.events.push("check");
		},
	});
	// exec 已暂停于创建临时目录的 await，后续授权检查不得发布本次已取消的会话许可。
	controller.abort(new Error("cancel during preparation"));
	await expect(result).rejects.toBe(controller.signal.reason);
	expect(fixture.events).toEqual([]);
	expect(await readdir(fixture.root)).toEqual([]);
});

describe.each(["linux", "darwin", "win32"] as const)("%s 沙箱启动屏障", (platform) => {
	it.each(["cancel", "revoke", "allow"])("准备完成后再次核对授权和取消：%s", async (decision) => {
		const resolveShell = () => ({ executable: "/bin/sh", args: ["-c"] });
		const operations =
			platform === "linux"
				? createLinuxBubblewrapCommandOperations({ resolveShell, bubblewrapPath: process.execPath })
				: platform === "darwin"
					? createMacosSeatbeltCommandOperations({ resolveShell, sandboxExecPath: process.execPath })
					: createWindowsSandboxCommandOperations(process.execPath, resolveShell);
		const cli =
			platform === "linux"
				? import.meta.filename.replaceAll("\\", "/").replace(/^[A-Za-z]:/, "")
				: import.meta.filename;
		const controller = new AbortController();
		const failure = new Error(decision);
		const result = operations.exec("true", fixture.root, {
			env: { TENGEN_HOME: fixture.root, TENGEN_ACTION_RPC_ENDPOINT_FILE: "", PATH: "", TENGEN_CLI_APP_PATH: cli },
			signal: controller.signal,
			onData: () => {},
			beforeSpawn() {
				const [dir] = readdirSync(fixture.root);
				const artifact = platform === "linux" ? "tengen" : platform === "darwin" ? "profile.sb" : "bin/tengen.exe";
				expect(existsSync(join(fixture.root, dir, artifact))).toBe(true);
				fixture.events.push("check");
				if (decision === "cancel") controller.abort(failure);
				if (decision === "revoke") throw failure;
			},
		});
		if (decision === "allow") {
			await expect(result).resolves.toEqual({ exitCode: 0 });
			expect(fixture.events).toEqual(["check", "spawn"]);
		} else {
			await expect(result).rejects.toBe(failure);
			expect(fixture.events).toEqual(["check"]);
		}
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
		expect(await readdir(fixture.root)).toEqual([]);
	});
});
