import { describe, expect, it } from "vitest";
import {
	createTerminalEnvironment,
	detectAvailableTerminalShells,
	resolveTerminalShell,
} from "./resolve-terminal-shell.js";

function exists(...paths: string[]): (path: string) => boolean {
	const set = new Set(paths);
	return (path) => set.has(path);
}

describe("resolveTerminalShell（posix）", () => {
	it("优先用 $SHELL，并以登录 shell 启动", () => {
		const shell = resolveTerminalShell({
			platform: "darwin",
			env: { SHELL: "/opt/homebrew/bin/fish" },
			fileExists: exists("/opt/homebrew/bin/fish"),
		});

		expect(shell).toEqual({ file: "/opt/homebrew/bin/fish", args: ["-l"] });
	});

	it("$SHELL 指向不存在的文件时按候选顺序回退", () => {
		const shell = resolveTerminalShell({
			platform: "linux",
			env: { SHELL: "/usr/bin/gone" },
			fileExists: exists("/bin/bash", "/bin/sh"),
		});

		expect(shell.file).toBe("/bin/bash");
	});

	it("什么都找不到时退到 /bin/sh 而不是抛错", () => {
		const shell = resolveTerminalShell({ platform: "linux", env: {}, fileExists: () => false });

		expect(shell).toEqual({ file: "/bin/sh", args: ["-l"] });
	});

	it("绝不带 -c：那是一次性非交互调用的形状", () => {
		const shell = resolveTerminalShell({
			platform: "darwin",
			env: { SHELL: "/bin/zsh" },
			fileExists: exists("/bin/zsh"),
		});

		expect(shell.args).not.toContain("-c");
	});
});

describe("resolveTerminalShell（windows）", () => {
	it("交互式本地终端拒绝 Windows 的 WSL 启动器，提示通过主机打开", () => {
		for (const customShellPath of ["C:/Windows/System32/wsl.exe", "C:/Windows/System32/bash.exe"]) {
			expect(() => resolveTerminalShell({ platform: "win32", customShellPath, fileExists: () => true })).toThrow(
				/WSL launcher/,
			);
		}
	});
	it("优先 pwsh，且不带 -NonInteractive / -Command", () => {
		const pwsh = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
		const shell = resolveTerminalShell({ platform: "win32", env: {}, fileExists: exists(pwsh) });

		expect(shell.file).toBe(pwsh);
		expect(shell.args).toEqual(["-NoLogo"]);
	});

	it("没有 pwsh 时退到系统 powershell", () => {
		const powershell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
		const shell = resolveTerminalShell({ platform: "win32", env: {}, fileExists: exists(powershell) });

		expect(shell.file).toBe(powershell);
	});

	it("都没有时用 COMSPEC，cmd 不需要额外参数", () => {
		const shell = resolveTerminalShell({
			platform: "win32",
			env: { COMSPEC: "D:\\cmd.exe" },
			fileExists: () => false,
		});

		expect(shell).toEqual({ file: "D:\\cmd.exe", args: [] });
	});

	it("按 pwsh 7 > pwsh 5 > cmd > git-bash 顺序探测已安装终端并决定默认优先级", () => {
		const pwsh = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
		const powershell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
		const cmd = "C:\\Windows\\System32\\cmd.exe";
		const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";

		const all = detectAvailableTerminalShells({
			platform: "win32",
			env: {},
			fileExists: exists(pwsh, powershell, cmd, gitBash),
		});
		expect(all).toEqual([
			{ id: "pwsh", path: pwsh },
			{ id: "powershell", path: powershell },
			{ id: "cmd", path: cmd },
			{ id: "git-bash", path: gitBash },
		]);

		// 没有 pwsh 7 时默认落到 pwsh 5
		expect(
			resolveTerminalShell({ platform: "win32", env: {}, fileExists: exists(powershell, cmd, gitBash) }),
		).toEqual({ file: powershell, args: ["-NoLogo"] });

		// 没有 PowerShell 时默认落到 cmd
		expect(resolveTerminalShell({ platform: "win32", env: {}, fileExists: exists(cmd, gitBash) })).toEqual({
			file: cmd,
			args: [],
		});

		// 仅有 Git Bash 时默认落到 git-bash 且以交互登录方式启动
		expect(resolveTerminalShell({ platform: "win32", env: {}, fileExists: exists(gitBash) })).toEqual({
			file: gitBash,
			args: ["--login", "-i"],
		});
	});

	it("按用户选择的 preferredShell 启动对应终端，目标未安装时回退默认优先级", () => {
		const pwsh = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
		const powershell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
		const cmd = "C:\\Windows\\System32\\cmd.exe";
		const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";
		const hasAll = exists(pwsh, powershell, cmd, gitBash);

		expect(
			resolveTerminalShell({ platform: "win32", env: {}, preferredShell: "powershell", fileExists: hasAll }),
		).toEqual({ file: powershell, args: ["-NoLogo"] });
		expect(resolveTerminalShell({ platform: "win32", env: {}, preferredShell: "cmd", fileExists: hasAll })).toEqual({
			file: cmd,
			args: [],
		});
		expect(
			resolveTerminalShell({ platform: "win32", env: {}, preferredShell: "git-bash", fileExists: hasAll }),
		).toEqual({ file: gitBash, args: ["--login", "-i"] });

		// 选了 git-bash 但本机已卸载时，按优先级回退到 pwsh 5
		expect(
			resolveTerminalShell({
				platform: "win32",
				env: {},
				preferredShell: "git-bash",
				fileExists: exists(powershell, cmd),
			}),
		).toEqual({ file: powershell, args: ["-NoLogo"] });
	});

	it("从 PATH 上的 git.exe / Scoop 目录探测 Git Bash，并忽略 WSL 与 WindowsApps 的 bash.exe", () => {
		const scoopGit = "C:\\Users\\alice\\scoop\\apps\\git\\current\\bin\\git.exe";
		const scoopBash = "C:\\Users\\alice\\scoop\\apps\\git\\current\\bin\\bash.exe";
		const wslBash = "C:\\Windows\\System32\\bash.exe";
		const storeBash = "C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe";

		// 只有 WSL/Store bash 时不误报为 Git Bash
		expect(
			detectAvailableTerminalShells({
				platform: "win32",
				env: { PATH: "C:\\Windows\\System32;C:\\Users\\alice\\AppData\\Local\\Microsoft\\WindowsApps" },
				fileExists: exists(wslBash, storeBash),
			}),
		).toEqual([]);

		// 能从 PATH 中的 git.exe 推导出 Scoop Git Bash
		expect(
			detectAvailableTerminalShells({
				platform: "win32",
				env: { PATH: "C:\\Users\\alice\\scoop\\apps\\git\\current\\bin" },
				fileExists: exists(scoopGit, scoopBash),
			}),
		).toEqual([{ id: "git-bash", path: scoopBash }]);
	});

	it("从 PATH 探测非标准路径安装的 pwsh 7，并优先真实安装路径而非 shims", () => {
		const shimPwsh = "C:\\Users\\alice\\scoop\\shims\\pwsh.exe";
		const directPwsh = "D:\\Tools\\PowerShell\\7\\pwsh.exe";

		const shells = detectAvailableTerminalShells({
			platform: "win32",
			env: { PATH: "C:\\Users\\alice\\scoop\\shims;D:\\Tools\\PowerShell\\7" },
			fileExists: exists(shimPwsh, directPwsh),
		});

		expect(shells).toEqual([{ id: "pwsh", path: directPwsh }]);
	});
});

describe("detectAvailableTerminalShells（posix）", () => {
	it("把 $SHELL 放首位，再按固定顺序补充其余已安装 shell，并支持 preferredShell", () => {
		const hasShells = exists("/opt/homebrew/bin/fish", "/bin/zsh", "/bin/bash", "/bin/sh");
		const detected = detectAvailableTerminalShells({
			platform: "darwin",
			env: { SHELL: "/opt/homebrew/bin/fish" },
			fileExists: hasShells,
		});

		expect(detected.map((item) => item.id)).toEqual(["fish", "zsh", "bash", "sh"]);
		expect(
			resolveTerminalShell({
				platform: "darwin",
				env: { SHELL: "/opt/homebrew/bin/fish" },
				preferredShell: "bash",
				fileExists: hasShells,
			}),
		).toEqual({ file: "/bin/bash", args: ["-l"] });
	});
});

describe("自定义 shell", () => {
	it("路径存在时直接采用", () => {
		const shell = resolveTerminalShell({
			platform: "darwin",
			customShellPath: "/usr/local/bin/nu",
			fileExists: exists("/usr/local/bin/nu"),
		});

		expect(shell.file).toBe("/usr/local/bin/nu");
	});

	it("路径不存在时报错，不悄悄换成别的 shell", () => {
		expect(() =>
			resolveTerminalShell({ platform: "darwin", customShellPath: "/nope", fileExists: () => false }),
		).toThrow(/\/nope/);
	});
});

describe("createTerminalEnvironment", () => {
	it("剔除 Tengen 内部变量与 askpass 注入", () => {
		const env = createTerminalEnvironment({
			PATH: "/usr/bin",
			TENGEN_CONFIG_DIR: "/tmp/.tengen",
			ELECTRON_RUN_AS_NODE: "1",
			NODE_OPTIONS: "--import tsx",
			SSH_ASKPASS: "/tmp/askpass",
		});

		expect(env.PATH).toBe("/usr/bin");
		expect(env.TENGEN_CONFIG_DIR).toBeUndefined();
		expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
		expect(env.NODE_OPTIONS).toBeUndefined();
		expect(env.SSH_ASKPASS).toBeUndefined();
	});

	it("声明真彩色终端，否则 TUI 会走降级渲染", () => {
		const env = createTerminalEnvironment({ TERM: "dumb" });

		expect(env.TERM).toBe("xterm-256color");
		expect(env.COLORTERM).toBe("truecolor");
	});
});
