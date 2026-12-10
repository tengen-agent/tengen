import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import type { ForegroundCommandOperations } from "@tengen/runtime-tools";
import { getNodeShellCommandPrefix, prependCommandPrefixes } from "../../coding/host/node-shell.js";
import { getSandboxShellGrant } from "../sandbox-permissions.js";
import type { NodeSandboxEnvironment } from "./contracts.js";
import { buildWindowsSandboxPolicy } from "./windows-policy.js";

const WINDOWS_SANDBOX_HOST_FILENAME = "tengen-windows-sandbox-host.exe";
const WINDOWS_SANDBOX_HOST_RELATIVE_DIRS = [
	"sandbox/windows",
	"sandbox/bin",
	"sandbox/windows-sandbox-cli",
	"sandbox",
] as const;
const ENV_WHITELIST = [
	"PATH",
	"PATHEXT",
	"SystemRoot",
	"COMSPEC",
	"USERPROFILE",
	"HOME",
	"LOCALAPPDATA",
	"APPDATA",
	"ProgramFiles",
	"ProgramFiles(x86)",
	"ProgramData",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_CACHE_HOME",
	"npm_config_registry",
	"npm_config_prefix",
	"npm_config_cache",
	"npm_config_userconfig",
	"NPM_CONFIG_REGISTRY",
	"NPM_CONFIG_PREFIX",
	"NPM_CONFIG_CACHE",
	"NPM_CONFIG_USERCONFIG",
	"PIP_INDEX_URL",
	"PIP_TRUSTED_HOST",
	"PIP_CONFIG_FILE",
	"PIP_CACHE_DIR",
	"MISE_INSTALLS_DIR",
	"MISE_DATA_DIR",
	"MISE_CONFIG_DIR",
	"MISE_SHIMS_DIR",
	"MISE_GLOBAL_CONFIG_FILE",
	"SCOOP",
	"SCOOP_GLOBAL",
	"TENGEN_MANAGED_PYTHON_SITE_PACKAGES",
	"TENGEN_MANAGED_PYTHON_SCRIPTS",
	"TENGEN_HOME",
	"TENGEN_ACTION_RPC_ENDPOINT_FILE",
	"TENGEN_DESKTOP_EXE",
	"TENGEN_CLI_APP_PATH",
] as const;

const MISE_ENV_KEYS = [
	"MISE_INSTALLS_DIR",
	"MISE_DATA_DIR",
	"MISE_CONFIG_DIR",
	"MISE_SHIMS_DIR",
	"MISE_GLOBAL_CONFIG_FILE",
] as const;

type WindowsSandboxBackend = "auto" | "elevated" | "unelevated";

export function resolveWindowsSandboxHostPath(explicitPath?: string): string {
	const moduleDir = dirname(fileURLToPath(import.meta.url));
	const runtimeCoreRootCandidates = [
		resolvePath(moduleDir, "../.."),
		resolvePath(moduleDir, "../../../packages/runtime-core"),
		resolvePath(moduleDir, "../../../runtime-core"),
		resolvePath(moduleDir, "../../../../runtime-core"),
		resolvePath(process.cwd(), "packages/runtime-core"),
		resolvePath(process.cwd(), "../runtime-core"),
		resolvePath(process.cwd(), "runtime-core"),
	];
	const autoDetectedCandidates = runtimeCoreRootCandidates.flatMap((rootDir) =>
		WINDOWS_SANDBOX_HOST_RELATIVE_DIRS.map((relativeDir) =>
			resolvePath(rootDir, relativeDir, WINDOWS_SANDBOX_HOST_FILENAME),
		),
	);
	const candidates = [explicitPath, process.env.TENGEN_WINDOWS_SANDBOX_HOST_PATH, ...autoDetectedCandidates].filter(
		(value): value is string => typeof value === "string" && value.trim().length > 0,
	);

	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}

	const searched = candidates.map((item) => `  - ${item}`).join("\n");
	throw new Error(
		`Windows sandbox host not found. Set TENGEN_WINDOWS_SANDBOX_HOST_PATH or place ${WINDOWS_SANDBOX_HOST_FILENAME} in packages/runtime-core/sandbox/bin.` +
			`\nSearched:\n${searched}`,
	);
}

function resolveTengenCliAppPath(env: NodeSandboxEnvironment | undefined): string | undefined {
	const value = env?.TENGEN_CLI_APP_PATH ?? process.env.TENGEN_CLI_APP_PATH;
	return typeof value === "string" && value.length > 0 && existsSync(value) ? value : undefined;
}

async function createTengenCliShim(
	tempRoot: string,
	env: NodeSandboxEnvironment | undefined,
): Promise<string | undefined> {
	const tengenCliAppPath = resolveTengenCliAppPath(env);
	if (!tengenCliAppPath) return undefined;
	const shimDir = join(tempRoot, "bin");
	await mkdir(shimDir, { recursive: true });
	await copyFile(tengenCliAppPath, join(shimDir, "tengen.exe"));
	return shimDir;
}

function readEnvIgnoreCase(env: NodeSandboxEnvironment, key: string): string | undefined {
	const target = key.toLowerCase();
	for (const [entryKey, value] of Object.entries(env)) {
		if (entryKey.toLowerCase() === target && typeof value === "string" && value.length > 0) {
			return value;
		}
	}
	return undefined;
}

function hasMiseEnvironment(env: NodeSandboxEnvironment): boolean {
	for (const key of MISE_ENV_KEYS) {
		if (readEnvIgnoreCase(env, key)) return true;
	}
	const pathValue = readEnvIgnoreCase(env, "PATH") ?? "";
	return pathValue.split(";").some((entry) => {
		const normalized = entry
			.trim()
			.replace(/^"(.*)"$/, "$1")
			.replaceAll("/", "\\")
			.toLowerCase();
		return normalized.includes("\\mise\\") || normalized.endsWith("\\mise");
	});
}

export function buildWindowsSandboxEnvArgs(
	sourceEnv: NodeSandboxEnvironment | undefined,
	tempRoot: string,
	tengenShimDir: string | undefined,
): string[] {
	const baseEnv = sourceEnv ?? process.env;
	const args: string[] = ["--clear-env"];
	for (const key of ENV_WHITELIST) {
		const rawValue = readEnvIgnoreCase(baseEnv, key);
		const value =
			key === "PATH" && tengenShimDir
				? [tengenShimDir, rawValue].filter((item): item is string => Boolean(item)).join(delimiter)
				: key === "TENGEN_CLI_APP_PATH"
					? resolveTengenCliAppPath(sourceEnv)
					: rawValue;
		if (typeof value === "string" && value.length > 0) args.push("--env", `${key}=${value}`);
	}
	if (hasMiseEnvironment(baseEnv)) {
		// 沙箱内将 mise 缓存与状态目录重定向到 tempRoot，避免尝试写宿主目录失败。
		args.push(
			"--env",
			`MISE_CACHE_DIR=${join(tempRoot, "mise-cache")}`,
			"--env",
			`MISE_STATE_DIR=${join(tempRoot, "mise-state")}`,
		);
	}
	args.push("--env", `TEMP=${tempRoot}`, "--env", `TMP=${tempRoot}`, "--env", "TENGEN_WINDOWS_SANDBOX=1");
	return args;
}

function resolveWindowsSandboxBackend(): WindowsSandboxBackend {
	const raw = process.env.TENGEN_WINDOWS_SANDBOX_BACKEND?.trim().toLowerCase();
	return raw === "auto" || raw === "elevated" || raw === "unelevated" ? raw : "auto";
}

/**
 * Windows sandbox intentionally uses native PowerShell / cmd instead of Git Bash:
 * tengen-windows-sandbox-host's restricted token denies MSYS2's CreateNamedPipe signal
 * pipe initialization (Win32 error 5 / STATUS_DLL_INIT_FAILED).
 */
function resolveWindowsShellCommand(): { command: string; args: string[] } {
	const findOnPath = (binary: string): string | undefined => {
		try {
			const result = spawnSync("where", [binary], { encoding: "utf-8", timeout: 5000 });
			if (result.status !== 0 || !result.stdout) return undefined;
			const candidate = result.stdout.trim().split(/\r?\n/)[0];
			return typeof candidate === "string" && candidate.length > 0 && existsSync(candidate) ? candidate : undefined;
		} catch {
			return undefined;
		}
	};

	const pwshPath = findOnPath("pwsh.exe");
	if (pwshPath) return { command: pwshPath, args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"] };
	const powershellPath = findOnPath("powershell.exe");
	if (powershellPath) {
		return { command: powershellPath, args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"] };
	}
	return { command: findOnPath("cmd.exe") ?? "cmd.exe", args: ["/d", "/s", "/c"] };
}

export function createWindowsSandboxCommandOperations(sandboxHostPath?: string): ForegroundCommandOperations {
	const resolvedSandboxHostPath = resolveWindowsSandboxHostPath(sandboxHostPath);
	return {
		exec: (command, cwd, { onData, signal, timeout, env }) =>
			new Promise<{ exitCode: number | null }>((resolve, reject) => {
				void (async () => {
					const tempRoot = await mkdtemp(join(tmpdir(), "tengen-windows-sandbox-"));
					await Promise.all([
						mkdir(join(tempRoot, "home"), { recursive: true }),
						mkdir(join(tempRoot, "mise-cache"), { recursive: true }),
						mkdir(join(tempRoot, "mise-state"), { recursive: true }),
					]);
					const tengenShimDir = await createTengenCliShim(tempRoot, env);
					const shellCommand = resolveWindowsShellCommand();
					const policy = buildWindowsSandboxPolicy({
						cwd,
						shellCommandPath: shellCommand.command,
						tempRoot,
						grant: getSandboxShellGrant(cwd),
						env,
					});
					const args = [
						"--backend",
						resolveWindowsSandboxBackend(),
						"--policy",
						"workspace-write",
						"--policy-cwd",
						cwd,
						"--cwd",
						cwd,
						"--temp-root",
						policy.tempRoot,
						"--network",
						policy.allowNetwork ? "default" : "none",
						...buildWindowsSandboxEnvArgs(env, policy.tempRoot, tengenShimDir),
					];
					for (const root of policy.allowReadRoots) args.push("--read-root", root);
					for (const root of policy.allowWriteRoots) args.push("--write-root", root);
					for (const root of policy.denyReadRoots) args.push("--deny-read-path", root);
					for (const root of policy.denyWriteRoots) args.push("--deny-write-path", root);
					if (typeof timeout === "number" && timeout > 0) {
						args.push("--timeout-ms", String(Math.max(1, Math.floor(timeout * 1000))));
					}
					const resolvedCommand = prependCommandPrefixes(command, [
						getNodeShellCommandPrefix(shellCommand.command),
					]);
					args.push("--", shellCommand.command, ...shellCommand.args, resolvedCommand);
					const child = spawn(resolvedSandboxHostPath, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
					child.stdout?.on("data", onData);
					child.stderr?.on("data", onData);

					const cleanup = (): void => void rm(tempRoot, { recursive: true, force: true });
					const onAbort = () => child.kill();
					if (signal?.aborted) onAbort();
					else signal?.addEventListener("abort", onAbort, { once: true });
					child.on("error", (error) => {
						signal?.removeEventListener("abort", onAbort);
						cleanup();
						reject(error);
					});
					child.on("close", (code) => {
						signal?.removeEventListener("abort", onAbort);
						cleanup();
						if (signal?.aborted) return reject(new Error("aborted"));
						if (code === 192 && typeof timeout === "number" && timeout > 0) {
							return reject(new Error(`timeout:${timeout}`));
						}
						resolve({ exitCode: code });
					});
				})().catch(reject);
			}),
	};
}
