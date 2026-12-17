import type * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import type * as fs from "node:fs";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import type { SandboxShellGrant } from "@tengen/runtime-core/sandbox";
import type { ForegroundCommandOperations } from "@tengen/runtime-tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildWindowsSandboxEnvArgs } from "./commands/windows-host.js";
import { buildWindowsSandboxPolicy } from "./commands/windows-policy.js";
import { findLinuxBubblewrapBinary, resolveLinuxBubblewrapPath } from "./executables.js";
import { createNodeSandboxHost } from "./node-sandbox-host.js";
import { clearSessionGrants, getSandboxShellGrant } from "./sandbox-permissions.js";
import { existingSessionReadOnlyRoots } from "./session-read-only-roots.js";

// 让 Windows 也能验证真实的 Unix 策略生成逻辑，不启动系统沙箱。
const policies = vi.hoisted(() => [] as string[]);
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof fs>();
	const artifact = (path: unknown) => path === "/artifacts/A" || path === "/artifacts/B";
	return {
		...actual,
		existsSync: (path: fs.PathLike) => artifact(path) || actual.existsSync(path),
		realpathSync: (path: fs.PathLike) => (artifact(path) ? path : actual.realpathSync(path)),
	};
});
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof childProcess>()),
	spawn(_binary: string, args: string[]) {
		policies.push(args[0] === "-f" ? readFileSync(args[1], "utf8") : args.join(" "));
		const child = new EventEmitter();
		queueMicrotask(() => child.emit("close", 0));
		return child;
	},
}));

const TEST_SESSION_ID = "node-sandbox-host-test";

afterEach(() => clearSessionGrants(TEST_SESSION_ID));

describe("Node sandbox host", () => {
	it("grants Git Bash its MSYS runtime but not unrelated parent directories or writable roots", () => {
		const git = resolve("tools", "portable-git");
		const options = {
			cwd: resolve("repo"),
			tempRoot: resolve("tmp"),
			fileExists: (path: string) => path === join(git, "usr", "bin", "msys-2.0.dll"),
		};
		const policy = buildWindowsSandboxPolicy({ ...options, shellCommandPath: join(git, "bin", "bash.exe") });
		expect(policy.allowReadRoots).toContain(join(git, "usr", "bin"));
		expect(policy.allowReadRoots).not.toContain(dirname(git));
		expect(policy.allowWriteRoots).not.toContain(join(git, "usr", "bin"));
		const other = buildWindowsSandboxPolicy({ ...options, shellCommandPath: resolve("user", "bin", "bash.exe") });
		expect(other.allowReadRoots).not.toContain(resolve("user"));
		expect(other.allowReadRoots).not.toContain(resolve("user", "usr", "bin"));
	});
	it.each(["win32", "linux", "darwin"] as const)(
		"selects the %s host without resolving platform binaries when operations are injected",
		(platform) => {
			const operations = createOperations();
			const host = createNodeSandboxHost({ platform, commandOperations: operations });

			expect(host?.platform).toBe(platform);
			expect(host?.commandOperations).toBe(operations);
		},
	);

	it.each(["linux", "darwin"] as const)("%s 复用命令工具时只读放行启动时的会话产物", async (platform) => {
		policies.length = 0;
		let session = "A";
		const host = createNodeSandboxHost({
			platform,
			linuxBubblewrapPath: process.execPath,
			macosSandboxExecPath: process.execPath,
			resolveShell: () => ({ executable: "/bin/sh", args: ["-c"] }),
			get sessionReadOnlyRoots() {
				return [`/artifacts/${session}`];
			},
		});
		if (!host) throw new Error("Missing Node sandbox host");
		const exec = () =>
			host.commandOperations.exec("true", import.meta.dirname, {
				onData: () => {},
				env: { PATH: "", TENGEN_HOME: import.meta.dirname, TENGEN_CLI_APP_PATH: "" },
			});
		const first = exec();
		session = "B";
		await first;
		await exec();
		const allow = (id: string) =>
			platform === "linux"
				? `--ro-bind /artifacts/${id} /artifacts/${id}`
				: `(allow file-read* (subpath "/artifacts/${id}"))`;
		expect(policies[0]).toContain(allow("A"));
		expect(policies[0]).not.toContain("/artifacts/B");
		expect(policies[1]).toContain(allow("B"));
		expect(policies[1]).not.toContain("/artifacts/A");
	});

	it("自定义宿主根允许初始别名，但不能在会话内改指另一份数据", async () => {
		const home = await mkdtemp(join(import.meta.dirname, ".alias-"));
		try {
			const alias = join(home, "agent");
			const root = join(alias, "tool-results", "A");
			const link = (id: string) => symlink(join(home, id), alias, process.platform === "win32" ? "junction" : "dir");
			for (const dir of ["first", "second"]) await mkdir(join(home, dir, "tool-results", "A"), { recursive: true });
			await link("first");
			const host = createNodeSandboxHost({ commandOperations: createOperations(), sessionReadOnlyRoots: [root] });
			if (!host) throw new Error("Missing sandbox");
			expect(host.isSessionReadOnlyPath(join(root, "result"))).toBe(true);
			await rename(alias, `${alias}.old`);
			await link("second");
			expect(host.isSessionReadOnlyPath(join(root, "result"))).toBe(false);
			expect(host.isSessionReadOnlyPath(join(home, "second", "tool-results", "A", "result"))).toBe(false);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});

	it.each(["session", "category"])("拒绝将 %s 产物目录重定向给另一会话，命令也不能挂载", async (kind) => {
		const home = await mkdtemp(join(import.meta.dirname, ".artifact-"));
		try {
			const bucket = join(home, "tool-results");
			const root = join(bucket, "A");
			const other = join(home, "other");
			const host = createNodeSandboxHost({ commandOperations: createOperations(), sessionReadOnlyRoots: [root] });
			if (!host) throw new Error("Missing sandbox");
			await mkdir(root, { recursive: true });
			await writeFile(join(root, "result"), "A");
			expect(host.isSessionReadOnlyPath(join(root, "result"))).toBe(true);
			const replaced = kind === "session" ? root : bucket;
			const target = kind === "session" ? other : join(other, "A");
			await mkdir(target, { recursive: true });
			await writeFile(join(target, "result"), "B");
			await rename(replaced, `${replaced}.old`);
			await symlink(other, replaced, process.platform === "win32" ? "junction" : "dir");
			expect(host.isSessionReadOnlyPath(join(target, "result"))).toBe(false);
			expect(host.isSessionReadOnlyPath(join(root, "result"))).toBe(false);
			expect(existingSessionReadOnlyRoots([root])).toEqual([]);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});

	it("does not claim unsupported Node platforms", () => {
		expect(createNodeSandboxHost({ platform: "aix", commandOperations: createOperations() })).toBeUndefined();
	});

	it("selects configured, bundled and system Bubblewrap without an external which command", async () => {
		const root = await mkdtemp(join(tmpdir(), "tengen-sandbox-binaries-"));
		const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
		try {
			const bin = join(root, "bin");
			await mkdir(bin);
			await mkdir(join(root, "bwrap"));
			const system = join(bin, "bwrap");
			const bundledPath = join(root, "bundled");
			await writeFile(system, "", { mode: 0o755 });
			await writeFile(bundledPath, "", { mode: 0o755 });
			vi.stubEnv("PATH", [root, bin].join(delimiter));
			vi.stubEnv("TENGEN_LINUX_BWRAP_PATH", "");

			expect(resolveLinuxBubblewrapPath()).toBe(system);
			expect(findLinuxBubblewrapBinary({ bundledPath })).toEqual({ path: bundledPath, backend: "bundled-bwrap" });

			vi.stubEnv("TENGEN_LINUX_BWRAP_PATH", "bwrap");
			expect(findLinuxBubblewrapBinary({ bundledPath })).toEqual({ path: system, backend: "system-bwrap" });
			vi.stubEnv("PATH", bin);
			expect(resolveLinuxBubblewrapPath("./bundled")).toBe(bundledPath);
			expect(() => resolveLinuxBubblewrapPath("bundled")).toThrow("Linux sandbox requires bubblewrap");
		} finally {
			cwd.mockRestore();
			vi.unstubAllEnvs();
			await rm(root, { recursive: true, force: true });
		}
	});

	it("resolves workspace boundaries and propagates shell grants through the Node context", async () => {
		const workspace = await mkdtemp(join(tmpdir(), "tengen-node-sandbox-workspace-"));
		const outside = await mkdtemp(join(tmpdir(), "tengen-node-sandbox-outside-"));
		try {
			const host = createNodeSandboxHost({ platform: "win32", commandOperations: createOperations() });
			if (!host) throw new Error("Missing Node sandbox host");
			const insideAccess = await host.resolveWorkspacePathAccess(join(workspace, "missing.txt"), workspace);
			const outsideAccess = await host.resolveWorkspacePathAccess(join(outside, "missing.txt"), workspace);
			expect(insideAccess.allowed).toBe(true);
			expect(outsideAccess.allowed).toBe(false);

			const grant: SandboxShellGrant = { allowReadRoots: [outside], allowWriteRoots: [outside] };
			await host.runWithShellGrant(workspace, grant, async () => {
				expect(getSandboxShellGrant(workspace)).toEqual(grant);
			});
			expect(getSandboxShellGrant(workspace)).toBeUndefined();
		} finally {
			await rm(workspace, { recursive: true, force: true });
			await rm(outside, { recursive: true, force: true });
		}
	});

	it("builds a closed-network Windows policy from host paths and an explicit grant", () => {
		const cwd = resolve("C:/workspace");
		const tempRoot = resolve("C:/temp/sandbox");
		const grantRoot = resolve("C:/shared/output");
		const policy = buildWindowsSandboxPolicy({
			cwd,
			tempRoot,
			shellCommandPath: resolve("C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"),
			grant: { allowReadRoots: [grantRoot], allowWriteRoots: [grantRoot] },
			env: { SystemRoot: resolve("C:/Windows"), APPDATA: resolve("C:/Users/test/AppData/Roaming") },
		});

		expect(policy.allowNetwork).toBe(false);
		expect(policy.allowReadRoots).toEqual(expect.arrayContaining([cwd, tempRoot, grantRoot]));
		expect(policy.allowWriteRoots).toEqual(expect.arrayContaining([cwd, tempRoot, grantRoot]));
		expect(policy.denyReadRoots).toContain(resolve("C:/Users/test/AppData/Roaming/Tengen"));
		expect(policy.denyWriteRoots).toEqual(policy.denyReadRoots);
		expect(policy.allowReadRoots).toContain(
			dirname(resolve("C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe")),
		);
		expect(policy.allowReadRoots.some((root) => root.toLowerCase().includes("mise"))).toBe(false);
	});

	it("grants read-only Windows sandbox access to Scoop apps/shims and mise roots without expanding write roots or removing deny roots", () => {
		const cwd = resolve("C:/workspace");
		const tempRoot = resolve("C:/temp/sandbox");
		const homeDir = "C:\\Users\\xiao";
		const miseInstalls = "C:\\mise";
		const miseShims = "C:\\Users\\xiao\\AppData\\Local\\mise\\shims";
		const miseConfig = "C:\\Users\\xiao\\.config\\mise";
		const scoopShims = "C:\\Users\\xiao\\scoop\\shims";
		const scoopApps = "C:\\Users\\xiao\\scoop\\apps";
		const scoopMiseShim = `${scoopShims}\\mise.shim`;
		const scoopMiseRoot = `${scoopApps}\\mise`;
		const existingPaths = new Set([
			miseInstalls,
			miseShims,
			miseConfig,
			scoopShims,
			scoopApps,
			scoopMiseShim,
			scoopMiseRoot,
		]);

		const appData = "C:\\Users\\xiao\\AppData\\Roaming";
		const policy = buildWindowsSandboxPolicy({
			cwd,
			tempRoot,
			shellCommandPath: resolve("C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"),
			homeDir,
			env: {
				SystemRoot: resolve("C:/Windows"),
				USERPROFILE: homeDir,
				APPDATA: appData,
				LOCALAPPDATA: "C:\\Users\\xiao\\AppData\\Local",
				MISE_INSTALLS_DIR: miseInstalls,
				Path: `${scoopShims};${miseShims}`,
			},
			fileExists: (path) => existingPaths.has(path),
			readTextFile: () => 'path = "C:\\Users\\xiao\\scoop\\apps\\mise\\current\\bin\\mise.exe"\n',
		});

		expect(policy.allowReadRoots).toEqual(
			expect.arrayContaining([
				resolve(miseInstalls),
				resolve(miseShims),
				resolve(miseConfig),
				resolve(scoopShims),
				resolve(scoopApps),
				resolve(scoopMiseRoot),
			]),
		);
		// mise / scoop 目录仅允许只读，绝不进入可写目录；敏感拒绝目录保持完整。
		expect(policy.allowWriteRoots).not.toContain(resolve(miseInstalls));
		expect(policy.allowWriteRoots).not.toContain(resolve(miseShims));
		expect(policy.allowWriteRoots).not.toContain(resolve(scoopShims));
		expect(policy.allowWriteRoots).not.toContain(resolve(scoopApps));
		expect(policy.allowWriteRoots).not.toContain(resolve(scoopMiseRoot));
		expect(policy.denyReadRoots).toContain(resolve(join(appData, "Tengen")));

		// 即使未安装 mise，仅配置 Scoop 时也应只读放行 scoop/shims 与 scoop/apps。
		const scoopOnlyPolicy = buildWindowsSandboxPolicy({
			cwd,
			tempRoot,
			shellCommandPath: resolve("C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"),
			homeDir,
			env: {
				SystemRoot: resolve("C:/Windows"),
				SCOOP: "D:\\scoop",
			},
			fileExists: (path) => path === "D:\\scoop\\shims" || path === "D:\\scoop\\apps",
		});
		expect(scoopOnlyPolicy.allowReadRoots).toEqual(
			expect.arrayContaining([resolve("D:\\scoop\\shims"), resolve("D:\\scoop\\apps")]),
		);
		expect(scoopOnlyPolicy.allowWriteRoots).not.toContain(resolve("D:\\scoop\\apps"));
	});

	it("isolates Windows user/AppData dirs into tempRoot while forwarding explicit Scoop/mise/npm toolchain env vars", () => {
		const tempRoot = resolve("C:/temp/sandbox");
		const miseEnvArgs = buildWindowsSandboxEnvArgs(
			{
				Path: "C:\\Users\\xiao\\scoop\\apps\\mise\\current\\bin;C:\\Users\\xiao\\AppData\\Local\\mise\\shims",
				PATHEXT: ".COM;.EXE;.BAT;.CMD",
				USERPROFILE: "C:\\Users\\xiao",
				LOCALAPPDATA: "C:\\Users\\xiao\\AppData\\Local",
				APPDATA: "C:\\Users\\xiao\\AppData\\Roaming",
				XDG_CONFIG_HOME: "C:\\Users\\xiao\\.config",
				MISE_INSTALLS_DIR: "C:\\mise",
				MISE_CONFIG_DIR: "C:\\Users\\xiao\\.config\\mise",
				SCOOP: "C:\\Users\\xiao\\scoop",
				SECRET_TOKEN: "must-not-leak",
			},
			tempRoot,
			undefined,
			{ fileExists: () => false },
		);

		expect(miseEnvArgs).toContain("PATHEXT=.COM;.EXE;.BAT;.CMD");
		expect(miseEnvArgs).toContain(`USERPROFILE=${join(tempRoot, "home")}`);
		expect(miseEnvArgs).toContain(`HOME=${join(tempRoot, "home")}`);
		expect(miseEnvArgs).toContain(`APPDATA=${join(tempRoot, "appdata", "roaming")}`);
		expect(miseEnvArgs).toContain(`LOCALAPPDATA=${join(tempRoot, "appdata", "local")}`);
		expect(miseEnvArgs).toContain(`XDG_CONFIG_HOME=${join(tempRoot, "xdg", "config")}`);
		expect(miseEnvArgs).toContain("MISE_INSTALLS_DIR=C:\\mise");
		expect(miseEnvArgs).toContain("MISE_CONFIG_DIR=C:\\Users\\xiao\\.config\\mise");
		expect(miseEnvArgs).toContain("MISE_DATA_DIR=C:\\Users\\xiao\\AppData\\Local\\mise");
		expect(miseEnvArgs).toContain("MISE_SHIMS_DIR=C:\\Users\\xiao\\AppData\\Local\\mise\\shims");
		expect(miseEnvArgs).toContain("SCOOP=C:\\Users\\xiao\\scoop");
		expect(miseEnvArgs).toContain(`MISE_CACHE_DIR=${join(tempRoot, "mise-cache")}`);
		expect(miseEnvArgs).toContain(`MISE_STATE_DIR=${join(tempRoot, "mise-state")}`);
		expect(miseEnvArgs).toContain(`npm_config_cache=${join(tempRoot, "npm-cache")}`);
		expect(miseEnvArgs.some((arg) => arg.startsWith("PATH=C:\\Users\\xiao\\scoop\\apps\\mise\\current\\bin"))).toBe(
			true,
		);
		expect(miseEnvArgs.some((arg) => arg.includes("SECRET_TOKEN"))).toBe(false);

		const plainEnvArgs = buildWindowsSandboxEnvArgs({ PATH: "C:\\Windows\\System32" }, tempRoot, undefined, {
			fileExists: () => false,
		});
		expect(plainEnvArgs.some((arg) => arg.startsWith("MISE_CACHE_DIR="))).toBe(false);
		expect(plainEnvArgs.some((arg) => arg.startsWith("MISE_STATE_DIR="))).toBe(false);
		expect(plainEnvArgs).toContain(`npm_config_cache=${join(tempRoot, "npm-cache")}`);
	});
});

function createOperations(): ForegroundCommandOperations {
	return {
		async exec() {
			return { exitCode: 0 };
		},
	};
}
