import { delimiter } from "node:path";
import { describe, expect, it } from "vitest";
import {
	classifyNodeShell,
	createNodeShellEnvironment,
	getNodeShellCommandPrefix,
	isWindowsCmdShell,
	resolveNodeCommandToolName,
	resolveNodeShell,
	resolveNodeShellCommandPrefix,
	WINDOWS_POWERSHELL_UTF8_COMMAND_PREFIX,
} from "../../src/coding/index.js";

describe("Node shell runtime", () => {
	it("validates custom shells and selects matching invocation flags", () => {
		expect(resolveNodeShell({ customShellPath: "C:/tools/bash.exe", fileExists: () => true })).toEqual({
			executable: "C:/tools/bash.exe",
			args: ["-lc"],
		});
		expect(
			resolveNodeShell({
				customShellPath: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
				fileExists: () => true,
			}),
		).toEqual({
			executable: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
			args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"],
		});
		expect(
			resolveNodeShell({
				customShellPath: "C:\\Windows\\System32\\cmd.exe",
				fileExists: () => true,
			}),
		).toEqual({
			executable: "C:\\Windows\\System32\\cmd.exe",
			args: ["/d", "/s", "/c"],
		});
		expect(() =>
			resolveNodeShell({
				customShellPath: "C:/missing/bash.exe",
				settingsPath: "C:/tengen/settings.json",
				fileExists: () => false,
			}),
		).toThrow("Please update shellPath in C:/tengen/settings.json");
	});

	it("prefers Git Bash on Windows while filtering WSL/WindowsApps stubs and avoiding shims when a real install exists", () => {
		const scoopBash = "C:\\Users\\xiao\\scoop\\apps\\git\\current\\bin\\bash.exe";
		expect(
			resolveNodeShell({
				platform: "win32",
				env: { SystemRoot: "C:\\Windows" },
				fileExists: () => false,
				findExecutables: (name) =>
					name === "bash.exe"
						? [
								"C:\\Windows\\System32\\bash.exe",
								"C:\\Users\\xiao\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe",
								"C:\\Users\\xiao\\scoop\\shims\\bash.exe",
								scoopBash,
							]
						: ["C:\\Program Files\\PowerShell\\7\\pwsh.exe"],
			}),
		).toEqual({
			executable: scoopBash,
			args: ["-c"],
		});

		const standardGitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
		expect(
			resolveNodeShell({
				platform: "win32",
				env: { ProgramFiles: "C:\\Program Files" },
				fileExists: (path) => path === standardGitBash,
				findExecutables: (name) =>
					name === "bash.exe"
						? ["C:\\Windows\\System32\\bash.exe", "C:\\Users\\xiao\\scoop\\shims\\bash.exe"]
						: ["C:\\Program Files\\PowerShell\\7\\pwsh.exe"],
			}),
		).toEqual({
			executable: standardGitBash,
			args: ["-c"],
		});

		const customDriveGitBash = "D:\\Tools\\Git\\bin\\bash.exe";
		expect(
			resolveNodeShell({
				platform: "win32",
				env: {},
				fileExists: (path) => path === customDriveGitBash,
				findExecutables: (name) => {
					if (name === "bash.exe") return ["C:\\Windows\\System32\\bash.exe"];
					if (name === "git.exe") return ["D:\\Tools\\Git\\cmd\\git.exe"];
					if (name === "pwsh.exe") return ["C:\\Program Files\\PowerShell\\7\\pwsh.exe"];
					return [];
				},
			}),
		).toEqual({
			executable: customDriveGitBash,
			args: ["-c"],
		});

		// Scoop 安装的 Git 在 PATH 上常只暴露 scoop\shims\git.exe，需能直接命中 apps\git\current 下的 Git Bash。
		const scoopDefaultGitBash = "C:\\Users\\xiao\\scoop\\apps\\git\\current\\bin\\bash.exe";
		expect(
			resolveNodeShell({
				platform: "win32",
				env: { USERPROFILE: "C:\\Users\\xiao" },
				fileExists: (path) => path === scoopDefaultGitBash,
				findExecutables: (name) => {
					if (name === "bash.exe") return ["C:\\Windows\\System32\\bash.exe"];
					if (name === "git.exe") return ["C:\\Users\\xiao\\scoop\\shims\\git.exe"];
					if (name === "pwsh.exe") return ["C:\\Program Files\\PowerShell\\7\\pwsh.exe"];
					return [];
				},
			}),
		).toEqual({
			executable: scoopDefaultGitBash,
			args: ["-c"],
		});

		const shimBash = "C:\\Users\\xiao\\scoop\\shims\\bash.exe";
		expect(
			resolveNodeShell({
				platform: "win32",
				env: {},
				fileExists: () => false,
				findExecutables: (name) => (name === "bash.exe" ? [shimBash] : []),
			}),
		).toEqual({
			executable: shimBash,
			args: ["-c"],
		});
	});

	it("falls back to pwsh, Windows PowerShell, and cmd when Git Bash is unavailable on Windows", () => {
		const pwshFound = new Map([
			["bash.exe", "C:\\Windows\\System32\\bash.exe"],
			["pwsh.exe", "C:\\Program Files\\PowerShell\\7\\pwsh.exe"],
			["powershell.exe", "C:/Windows/powershell.exe"],
		]);
		expect(
			resolveNodeShell({
				platform: "win32",
				env: { SystemRoot: "C:\\Windows" },
				fileExists: () => false,
				findExecutable: (name) => pwshFound.get(name),
			}),
		).toEqual({
			executable: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
			args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"],
		});

		const found = new Map([["powershell.exe", "C:/Windows/powershell.exe"]]);
		expect(
			resolveNodeShell({
				platform: "win32",
				env: {},
				fileExists: () => false,
				findExecutable: (name) => found.get(name),
			}),
		).toEqual({
			executable: "C:/Windows/powershell.exe",
			args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"],
		});
		expect(
			resolveNodeShell({ platform: "win32", env: {}, fileExists: () => false, findExecutable: () => undefined }),
		).toEqual({ executable: "cmd.exe", args: ["/d", "/s", "/c"] });
	});

	it("classifies command tool names and Windows PowerShell UTF-8 prefixes consistently", () => {
		expect(resolveNodeCommandToolName("C:\\Program Files\\Git\\bin\\bash.exe")).toBe("bash");
		expect(resolveNodeCommandToolName("/bin/bash")).toBe("bash");
		expect(resolveNodeCommandToolName("C:\\Program Files\\PowerShell\\7\\pwsh.exe")).toBe("shell");
		expect(resolveNodeCommandToolName("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")).toBe(
			"shell",
		);
		expect(resolveNodeCommandToolName("C:\\Windows\\System32\\cmd.exe")).toBe("shell");
		expect(isWindowsCmdShell("C:\\Windows\\System32\\cmd.exe")).toBe(true);
		expect(isWindowsCmdShell("C:\\Program Files\\Git\\bin\\bash.exe")).toBe(false);

		expect(getNodeShellCommandPrefix("C:/tools/pwsh.exe", "win32")).toBe(WINDOWS_POWERSHELL_UTF8_COMMAND_PREFIX);
		expect(getNodeShellCommandPrefix("C:\\Program Files\\Git\\bin\\bash.exe", "win32")).toBeUndefined();
		expect(getNodeShellCommandPrefix("/usr/bin/pwsh", "linux")).toBeUndefined();
	});

	it("prepends the managed bin directory exactly once", () => {
		const binDirectory = process.platform === "win32" ? "C:/tengen/bin" : "/tengen/bin";
		const initialPath =
			process.platform === "win32"
				? ["C:/Windows", "C:/tools"].join(delimiter)
				: ["/usr/local/bin", "/usr/bin"].join(delimiter);
		const first = createNodeShellEnvironment(binDirectory, {
			Path: initialPath,
			BASH_ENV: "C:\\Users\\xiao\\.bashrc",
			KEEP: "value",
		});
		const second = createNodeShellEnvironment(binDirectory, first);
		expect(first.Path).toBe([binDirectory, initialPath].join(delimiter));
		expect(second.Path).toBe(first.Path);
		expect(second.BASH_ENV).toBe("C:\\Users\\xiao\\.bashrc");
		expect(second.KEEP).toBe("value");
	});
});

describe("shell 种类", () => {
	it("沙盒自动模式仍使用原生 shell，显式选择 Git Bash 才进入登录模式", () => {
		const options = {
			platform: "win32" as const,
			sandbox: true,
			env: {},
			fileExists: () => true,
			findExecutable: (name: string) => `C:/tools/${name}`,
		};
		expect(resolveNodeShell(options).executable).toBe("C:/tools/pwsh.exe");
		expect(resolveNodeShell({ ...options, customShellPath: "D:/Git/bin/bash.exe" })).toEqual({
			executable: "D:/Git/bin/bash.exe",
			args: ["-lc"],
		});
		expect(resolveNodeShellCommandPrefix("pwsh.exe", "custom", "win32")).toBe(
			`custom\n${WINDOWS_POWERSHELL_UTF8_COMMAND_PREFIX}`,
		);
		expect(resolveNodeShellCommandPrefix("bash.exe", "custom", "win32")).toBe("custom");
	});
	it.each([
		["C:\\Program Files\\Git\\bin\\bash.exe", "posix"],
		["C:\\Program Files\\Git\\usr\\bin\\bash.exe", "posix"],
		["/bin/zsh", "posix"],
		["/usr/bin/dash", "posix"],
		["C:\\Program Files\\PowerShell\\7\\pwsh.exe", "powershell"],
		["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "powershell"],
		["C:\\Windows\\System32\\cmd.exe", "cmd"],
		["C:\\Windows\\System32\\wsl.exe", "wsl-launcher"],
		["/usr/bin/wsl", "wsl-launcher"],
		// WSL 的 bash.exe 与 Git Bash 同名，只能靠位置区分。
		["C:\\Windows\\System32\\bash.exe", "wsl-launcher"],
		["C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe", "wsl-launcher"],
		// fish、nushell 不接受 `-lc` 的语义，落回 unknown 的 `-c`。
		["/usr/local/bin/fish", "unknown"],
		["C:\\tools\\nu.exe", "unknown"],
	] as const)("%s → %s", (shellPath, kind) => {
		expect(classifyNodeShell(shellPath)).toBe(kind);
	});

	it("Git Bash 用登录 shell 拿 profile 里的 PATH，其他程序不猜参数", () => {
		const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
		expect(resolveNodeShell({ customShellPath: gitBash, fileExists: () => true }).args).toEqual(["-lc"]);
		expect(resolveNodeShell({ customShellPath: "C:\\tools\\nu.exe", fileExists: () => true }).args).toEqual(["-c"]);
	});

	it("WSL 启动器被明确拒绝，而不是拼出 `wsl.exe -c` 让每条命令都失败", () => {
		for (const shellPath of [
			"C:\\Windows\\System32\\wsl.exe",
			"C:\\Windows\\System32\\bash.exe",
			"C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe",
		]) {
			expect(() => resolveNodeShell({ customShellPath: shellPath, fileExists: () => true })).toThrow(
				/is a WSL launcher, not a shell/,
			);
		}
	});
});
