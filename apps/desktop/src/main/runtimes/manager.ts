import { readdir, rm } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";
import { getAppLogger } from "../logger.js";
import { GitToolManager } from "./git-tool.js";
import { installManagedRuntime } from "./managed-runtime-install.js";
import { binDirsFor, installDir, platformEntry, runtimesDir, runtimeVersion } from "./paths.js";
import { detectManagedRuntimes, detectSystemRuntime } from "./runtime-probe.js";
import {
	isRuntimeCompatible,
	normalizeRuntimePath,
	type RuntimeCandidate,
	selectRuntime,
} from "./runtime-selection.js";
import type { GitToolStatus, RuntimeStatus, RuntimesStatus, RuntimeType } from "./types.js";

const log = getAppLogger("runtimes");
const runtimeTypes = ["node", "python"] as const;

interface RuntimeOptions {
	env: NodeJS.ProcessEnv;
	probeSystem: typeof detectSystemRuntime;
	probeManaged: typeof detectManagedRuntimes;
	install: typeof installManagedRuntime;
	remove: (type: RuntimeType) => Promise<void>;
	git: Pick<GitToolManager, "detect" | "applyEnv" | "getStatus" | "install" | "shouldBlockGitCommand">;
}

function pathKey(env: NodeJS.ProcessEnv): string {
	return Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
}

async function removeManagedRuntime(type: RuntimeType): Promise<void> {
	const root = join(runtimesDir(), type);
	const entries = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
		throw error;
	});
	// Only delete interpreter versions, not shared npm/pip data or temporary directories.
	for (const entry of entries) {
		if (entry.isDirectory() && /^\d+\.\d+\.\d+$/.test(entry.name)) {
			await rm(installDir(type, entry.name), { recursive: true, force: true });
		}
	}
}

export class RuntimeManager {
	private readonly pathEnvKey: string;
	private readonly baselinePath: string;
	private readonly system: Partial<Record<RuntimeType, RuntimeCandidate[]>> = {};
	private readonly managed: Partial<Record<RuntimeType, RuntimeCandidate[]>> = {};
	private readonly installing = new Map<
		RuntimeType,
		{ controller: AbortController; result: Promise<RuntimeStatus> }
	>();
	private readonly removing = new Set<RuntimeType>();
	private probing?: Promise<void>;
	private probed = false;

	constructor(
		private readonly options: RuntimeOptions = {
			env: process.env,
			probeSystem: detectSystemRuntime,
			probeManaged: detectManagedRuntimes,
			install: installManagedRuntime,
			remove: removeManagedRuntime,
			git: new GitToolManager(),
		},
	) {
		this.pathEnvKey = pathKey(options.env);
		this.baselinePath = options.env[this.pathEnvKey] ?? "";
	}

	private probeEnv(): NodeJS.ProcessEnv {
		return { ...this.options.env, [this.pathEnvKey]: this.baselinePath };
	}

	private selection(type: RuntimeType) {
		return selectRuntime(type, this.system[type] ?? [], this.managed[type] ?? []);
	}

	private async probe(): Promise<void> {
		await Promise.all(
			runtimeTypes.map(async (type) => {
				const env = this.probeEnv();
				const [system, managed] = await Promise.all([
					this.options.probeSystem(type, this.baselinePath, env),
					this.options.probeManaged(type, env).catch((error: unknown) => {
						log.warn(`Could not inspect private ${type} runtimes`, error);
						return [];
					}),
				]);
				this.system[type] = system;
				this.managed[type] = managed;
			}),
		);
		this.applyEnv();
		this.options.git.detect();
		this.probed = true;
	}

	private refresh(): Promise<void> {
		this.probing ??= this.probe().finally(() => {
			this.probing = undefined;
		});
		return this.probing;
	}

	initialize(): Promise<void> {
		return this.probing ?? (this.probed ? Promise.resolve() : this.refresh());
	}

	/** PATH is process-local; rebuild it against the original order instead of accumulating stale shims. */
	applyEnv(): void {
		const { env, git } = this.options;
		const root = normalizeRuntimePath(runtimesDir(), process.platform);
		const selectedDirectories = runtimeTypes.flatMap((type) => {
			const selected = this.selection(type);
			if (!selected) return [];
			if (selected.source === "managed") return binDirsFor(type, selected.candidate.version);
			// Normally PATH already picks the active system binary. Reorder only to skip an incompatible hit.
			return this.system[type]?.[0] === selected.candidate ? [] : [dirname(selected.candidate.path)];
		});
		const baseline = this.baselinePath.split(delimiter).filter((directory) => {
			if (!directory) return false;
			const normalized = normalizeRuntimePath(directory.replace(/^"(.*)"$/, "$1"), process.platform);
			return normalized !== root && !normalized.startsWith(`${root}${process.platform === "win32" ? "\\" : "/"}`);
		});
		const seen = new Set<string>();
		env[this.pathEnvKey] = [...selectedDirectories, ...baseline]
			.filter((directory) => {
				const normalized = normalizeRuntimePath(directory, process.platform);
				if (seen.has(normalized)) return false;
				seen.add(normalized);
				return true;
			})
			.join(delimiter);
		const python = this.selection("python");
		if (process.platform === "win32" && python?.source === "managed") {
			const directory = installDir("python", python.candidate.version);
			env.TENGEN_MANAGED_PYTHON_SITE_PACKAGES = join(directory, "Lib", "site-packages");
			env.TENGEN_MANAGED_PYTHON_SCRIPTS = join(directory, "Scripts");
		} else {
			delete env.TENGEN_MANAGED_PYTHON_SITE_PACKAGES;
			delete env.TENGEN_MANAGED_PYTHON_SCRIPTS;
		}
		git.applyEnv();
	}

	async getExecutable(type: RuntimeType): Promise<string> {
		await this.initialize();
		const chosen = this.selection(type);
		if (!chosen) throw new Error(`No compatible ${type} runtime. Install one in Tengen’s Environment settings.`);
		return chosen.candidate.path;
	}

	private statusFor(type: RuntimeType): RuntimeStatus {
		const selected = this.selection(type);
		const system = selected?.source === "system" ? selected.candidate : this.system[type]?.[0];
		return {
			type,
			ready: selected !== undefined,
			recommendedVersion: runtimeVersion(type),
			managedVersion: this.managed[type]?.[0]?.version,
			executablePath: selected?.candidate.path,
			activeVersion: selected?.candidate.version,
			activeSource: selected?.source,
			system: system ? { ...system, compatible: isRuntimeCompatible(type, system.version) } : undefined,
			supported: Boolean(platformEntry(type)),
		};
	}

	async getStatus(): Promise<RuntimesStatus> {
		await this.initialize();
		return { node: this.statusFor("node"), python: this.statusFor("python"), git: this.options.git.getStatus() };
	}

	async redetect(): Promise<RuntimesStatus> {
		await this.refresh();
		return this.getStatus();
	}

	reinstall(type: RuntimeType): Promise<RuntimeStatus> {
		if (this.removing.has(type)) return Promise.reject(new Error(`Private ${type} removal is in progress`));
		const existing = this.installing.get(type);
		if (existing) return existing.result;
		const controller = new AbortController();
		const result = this.install(type, controller.signal).finally(() => {
			this.installing.delete(type);
		});
		this.installing.set(type, { controller, result });
		return result;
	}

	private async install(type: RuntimeType, signal: AbortSignal): Promise<RuntimeStatus> {
		await this.initialize();
		signal.throwIfAborted();
		try {
			await this.options.install(type, this.probeEnv(), signal);
		} catch (error) {
			if (signal.aborted) signal.throwIfAborted();
			throw error;
		}
		// A probe started before the atomic install must not publish stale state after it.
		await this.probing;
		await this.redetect();
		return this.statusFor(type);
	}

	cancelInstall(type: RuntimeType): void {
		this.installing.get(type)?.controller.abort();
	}

	async uninstall(type: RuntimeType): Promise<RuntimeStatus> {
		if (this.installing.has(type) || this.removing.has(type))
			throw new Error(`Private ${type} operation is in progress`);
		this.removing.add(type);
		try {
			await this.initialize();
			await this.options.remove(type);
			await this.probing;
			await this.redetect();
			return this.statusFor(type);
		} finally {
			this.removing.delete(type);
		}
	}

	shouldBlockGitCommand(): boolean {
		return this.options.git.shouldBlockGitCommand();
	}

	installGit(): Promise<GitToolStatus> {
		return this.options.git.install();
	}
}

let shared: RuntimeManager | undefined;

export function getRuntimeManager(): RuntimeManager {
	shared ??= new RuntimeManager();
	return shared;
}
