export interface ShouldSkipWorkspaceInstallOptions {
	readonly ci?: boolean | string;
	readonly cacheInstallHash?: string;
	readonly installHash: string;
	readonly workspaceNodeModulesReady: boolean;
}

export interface ResolvePresetBuildConcurrencyOptions {
	readonly platform?: NodeJS.Platform;
	readonly availableParallelism?: number;
	readonly envConcurrency?: string | number;
}

export declare function shouldSkipWorkspaceInstall(options: ShouldSkipWorkspaceInstallOptions): boolean;
export declare function resolvePresetBuildConcurrency(options?: ResolvePresetBuildConcurrencyOptions): number;
export declare function runPresetPnpm(args: readonly string[], cwd: string, label: string, signal?: AbortSignal): Promise<void>;
export declare function runPresetBuilds<T>(
	entries: readonly T[],
	buildEntry: (entry: T, signal: AbortSignal) => Promise<void> | void,
	concurrency?: number,
): Promise<void>;
