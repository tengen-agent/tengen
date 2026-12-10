import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { app, BrowserWindow, dialog, type WebContents } from "electron";
import { getDesktopCredentialVault } from "../credentials/desktop-credential-vault.js";
import { mainT } from "../i18n/index.js";
import { getAppLogger } from "../logger.js";
import { findGitOnPath } from "../runtimes/git-detection.js";
import { GitSshPassphrases } from "./git-ssh-passphrases.js";
import { createGitSshTransport } from "./git-ssh-transport.js";
import { askSshPromptInRenderer } from "./ssh-prompt-broker.js";

const run = promisify(execFile);
const log = getAppLogger("git-ssh");
const SSH_ENV = [
	"SSH_AUTH_SOCK",
	"SSH_AGENT_PID",
	"GIT_SSH",
	"GIT_SSH_COMMAND",
	"GIT_SSH_VARIANT",
	"SSH_ASKPASS",
	"SSH_ASKPASS_REQUIRE",
	"DISPLAY",
	"WAYLAND_DISPLAY",
	"XAUTHORITY",
] as const;

export function gitNetworkOperation(args: readonly string[]): "fetch" | "pull" | "push" | undefined {
	if (args[0] === "fetch" && args.length === 2 && args[1] === "--all") return "fetch";
	if (args[0] === "pull" && args.length === 1) return "pull";
	if (
		args[0] === "push" &&
		(args.length === 1 ||
			(args.length === 4 && args[1] === "-u" && !args[2].startsWith("-") && !args[3].startsWith("-")))
	)
		return "push";
}

function findOpenSsh(
	git: string | undefined,
	env: NodeJS.ProcessEnv,
): { ssh: string; sshUsesMsysFork?: boolean } | undefined {
	if (process.platform === "win32") {
		const bundled =
			git &&
			[resolve(dirname(git), "../usr/bin/ssh.exe"), resolve(dirname(git), "../../usr/bin/ssh.exe")].find(existsSync);
		if (bundled) return { ssh: bundled, sshUsesMsysFork: true };
		const systemRoot = env.SystemRoot ?? env.SYSTEMROOT;
		if (!systemRoot) return;
		const ssh = join(systemRoot, "System32", "OpenSSH", "ssh.exe");
		return existsSync(ssh) ? { ssh } : undefined;
	}
	const ssh = ["/usr/bin/ssh", "/bin/ssh"].find(existsSync);
	return ssh ? { ssh } : undefined;
}

function findLauncher(): { launcher: string; entry: string } | undefined {
	const tag = `${process.platform}-${process.arch}`;
	const directory = app.isPackaged
		? join(process.resourcesPath, "cli-app", "bin", tag)
		: join(app.getAppPath(), "dist", "git-ssh", tag);
	const launcher = join(directory, process.platform === "win32" ? "tengen-git-ssh.exe" : "tengen-git-ssh");
	const entry = join(directory, "git-ssh-client.cjs");
	return existsSync(launcher) && existsSync(entry) ? { launcher, entry } : undefined;
}

export interface GitSshOperation {
	readonly env: NodeJS.ProcessEnv;
	finish(success: boolean): void;
}

export async function prepareGitSshOperation(options: {
	readonly cwd: string;
	readonly env: NodeJS.ProcessEnv;
	readonly operation: "fetch" | "pull" | "push";
	readonly owner: WebContents;
	readonly onPromptActive: (active: boolean) => void;
	readonly onCancel: () => void;
}): Promise<GitSshOperation> {
	const { cwd, operation, owner } = options;
	const env = { ...options.env };
	for (const key of SSH_ENV) {
		const value = process.env[key];
		if (value !== undefined) env[key] = value;
	}
	const fallback: GitSshOperation = { env, finish: () => undefined };
	// Configured wrappers are the user's authentication path; never give them Tengen's credentials.
	if (env.GIT_SSH || env.GIT_SSH_COMMAND || env.GIT_SSH_VARIANT || env.SSH_ASKPASS) return fallback;
	const launcher = findLauncher();
	const git = findGitOnPath({
		platform: process.platform,
		pathValue: env.PATH ?? env.Path ?? "",
		exists: existsSync,
		run: () => ({ status: null, stdout: "", stderr: "" }),
	});
	const ssh = findOpenSsh(git, env);
	if (!launcher || !ssh || !git) return fallback;
	try {
		await run(git, ["config", "--get-regexp", "^(core\\.sshcommand|ssh\\.variant)$"], {
			cwd,
			env,
			windowsHide: true,
			timeout: 3_000,
		});
		return fallback;
	} catch (error) {
		// A missing match returns 1. Unreadable or invalid config is not permission to replace it.
		if (!(error instanceof Error && "code" in error && error.code === 1)) return fallback;
	}
	if (owner.isDestroyed()) return fallback;
	let waiting = 0;
	const passphrases = new GitSshPassphrases({
		cwd,
		operation,
		vault: getDesktopCredentialVault(),
		ask: async (request, signal) => {
			if (waiting++ === 0) options.onPromptActive(true);
			try {
				const answer = await askSshPromptInRenderer(request, { owner, signal });
				if (!answer.ok && !signal.aborted) options.onCancel();
				return answer;
			} finally {
				if (--waiting === 0) options.onPromptActive(false);
			}
		},
		onStorageError: (action) => {
			log.warn("Git SSH credential storage failed", { action });
			if (action !== "write" || owner.isDestroyed()) return;
			const window = BrowserWindow.fromWebContents(owner);
			if (window && !window.isDestroyed()) {
				void dialog
					.showMessageBox(window, { type: "warning", message: mainT("gitSsh.notSaved") })
					.catch(() => log.warn("Could not notify the user about Git SSH storage failure"));
			}
		},
	});
	try {
		const transport = await createGitSshTransport({
			...launcher,
			...ssh,
			cwd,
			env,
			node: app.getPath("exe"),
			prompt: passphrases.prompt,
		});
		let finished = false;
		return {
			env: { ...env, ...transport.env },
			finish: (success) => {
				if (finished) return;
				finished = true;
				transport.close();
				passphrases.finish(success);
			},
		};
	} catch {
		log.warn("Could not initialize Git SSH prompt channel");
		return fallback;
	}
}
