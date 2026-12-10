import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { executablePathFor, runtimesDir, runtimeVersion } from "./paths.js";
import {
	compareRuntimeVersions,
	isRuntimeCompatible,
	parseRuntimeVersion,
	type RuntimeCandidate,
	systemRuntimeDirectories,
} from "./runtime-selection.js";
import type { RuntimeType } from "./types.js";

const run = promisify(execFile);

export async function readRuntimeVersion(
	type: RuntimeType,
	path: string,
	env: NodeJS.ProcessEnv,
	signal?: AbortSignal,
): Promise<string | undefined> {
	try {
		const result = await run(path, ["--version"], { env, signal, timeout: 2500, windowsHide: true });
		return parseRuntimeVersion(type, result.stdout || result.stderr);
	} catch (error) {
		if (signal?.aborted) throw error;
		return undefined;
	}
}

export async function detectSystemRuntime(
	type: RuntimeType,
	pathValue: string,
	env: NodeJS.ProcessEnv,
): Promise<RuntimeCandidate[]> {
	const windows = process.platform === "win32";
	const names = type === "node" ? ["node"] : windows ? ["python", "python3"] : ["python3", "python"];
	const paths = systemRuntimeDirectories(pathValue, runtimesDir(), process.platform)
		.flatMap((directory) => names.map((name) => join(directory, windows ? `${name}.exe` : name)))
		.filter(existsSync);
	const signal = AbortSignal.timeout(4000);
	const detected = await Promise.all(
		paths.map(async (path) => {
			const version = await readRuntimeVersion(type, path, env, signal).catch(() => undefined);
			return version ? { path, version } : undefined;
		}),
	);
	return detected.filter((candidate) => candidate !== undefined);
}

export async function detectManagedRuntimes(type: RuntimeType, env: NodeJS.ProcessEnv): Promise<RuntimeCandidate[]> {
	const entries = await readdir(join(runtimesDir(), type), { withFileTypes: true }).catch((error: unknown) => {
		if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
		throw error;
	});
	const recommended = runtimeVersion(type);
	const versions = entries
		.filter((entry) => entry.isDirectory() && isRuntimeCompatible(type, entry.name))
		.map((entry) => entry.name);
	versions.sort((left, right) =>
		left === recommended ? -1 : right === recommended ? 1 : compareRuntimeVersions(right, left),
	);
	const detected = await Promise.all(
		versions.map(async (version) => {
			const path = executablePathFor(type, version);
			return existsSync(path) && (await readRuntimeVersion(type, path, env)) === version
				? { path, version }
				: undefined;
		}),
	);
	return detected.filter((candidate) => candidate !== undefined);
}
