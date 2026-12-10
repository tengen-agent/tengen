import { homedir } from "node:os";
import { join } from "node:path";
import { CLAUDE_CODE_HOOK_PROFILE_ID } from "./claude-code/hooks/profile.js";
import { LATEST_CODEX_HOOK_PROFILE_ID } from "./codex/hooks/latest/profile.js";
import type { HookConfigLayer, HookConfigSource } from "./hooks/types.js";

/** Project / user config directory basename (brand default). */
export const TENGEN_HOOK_CONFIG_DIR_NAME = ".tengen";

export interface BuildDefaultHookConfigLayersOptions {
	/** Session project working directory. */
	cwd: string;
	/**
	 * Tengen user data root.
	 * Default: `~/.tengen` (HOME / USERPROFILE / os.homedir()).
	 * Coding Agent should pass `getTengenHomePath()` so `TENGEN_HOME` applies.
	 */
	tengenHome?: string;
	/**
	 * Project config directory name under cwd. Default: `.tengen`.
	 * Override only for tests or non-standard layouts.
	 */
	configDirName?: string;
	/**
	 * Override home directory (tests). Default: HOME / USERPROFILE / os.homedir().
	 * Used only when `tengenHome` is omitted.
	 */
	homeDir?: string;
	/** Environment for HOME resolution. Default process.env. */
	env?: NodeJS.ProcessEnv;
}

/**
 * Build host config layers for ecosystem hook discovery under Tengen paths only.
 *
 * Mirrors official Codex/Claude directory layout **inside** Tengen roots:
 *
 * 1. User:
 *    - `<tengenHome>/.codex/hooks.json`
 *    - `<tengenHome>/.claude/settings.json`
 * 2. Project:
 *    - `<cwd>/.tengen/.codex/hooks.json`
 *    - `<cwd>/.tengen/.claude/settings.json`
 *    - `<cwd>/.tengen/.claude/settings.local.json`
 *
 * Does **not** read top-level official homes (`~/.codex`, `~/.claude`, project
 * `.codex` / `.claude` at cwd root). Hosts that need those must pass explicit layers.
 *
 * Each source carries `profileId` so Codex and Claude adapters never claim each other's files.
 * Missing files are ignored at discovery time (ENOENT).
 *
 * File formats match the original ecosystems (Codex `hooks.json`; Claude settings with `"hooks"`).
 */
export function buildDefaultHookConfigLayers(options: BuildDefaultHookConfigLayersOptions): HookConfigLayer[] {
	const env = options.env ?? process.env;
	const homeDir = options.homeDir ?? resolveHomeDir(env);
	const tengenHome = options.tengenHome ?? join(homeDir, TENGEN_HOOK_CONFIG_DIR_NAME);
	const configDirName = options.configDirName ?? TENGEN_HOOK_CONFIG_DIR_NAME;
	const projectTengenDir = join(options.cwd, configDirName);

	const userCodexDir = join(tengenHome, ".codex");
	const userClaudeDir = join(tengenHome, ".claude");
	const projectCodexDir = join(projectTengenDir, ".codex");
	const projectClaudeDir = join(projectTengenDir, ".claude");

	return [
		{
			directory: userCodexDir,
			enabled: true,
			label: "tengen-user-codex",
			sources: [codexSource(join(userCodexDir, "hooks.json"))],
		},
		{
			directory: userClaudeDir,
			enabled: true,
			label: "tengen-user-claude",
			sources: [claudeSource(join(userClaudeDir, "settings.json"))],
		},
		{
			directory: projectCodexDir,
			enabled: true,
			label: "tengen-project-codex",
			sources: [codexSource(join(projectCodexDir, "hooks.json"))],
		},
		{
			directory: projectClaudeDir,
			enabled: true,
			label: "tengen-project-claude",
			sources: [
				claudeSource(join(projectClaudeDir, "settings.json")),
				claudeSource(join(projectClaudeDir, "settings.local.json")),
			],
		},
	];
}

function codexSource(path: string): HookConfigSource {
	return { path, profileId: LATEST_CODEX_HOOK_PROFILE_ID };
}

function claudeSource(path: string): HookConfigSource {
	return { path, profileId: CLAUDE_CODE_HOOK_PROFILE_ID };
}

function resolveHomeDir(env: NodeJS.ProcessEnv): string {
	const fromEnv = env.HOME || env.USERPROFILE;
	if (fromEnv && fromEnv.length > 0) return fromEnv;
	return homedir();
}
