import { posix, win32 } from "node:path";
import type { RuntimeType } from "./types.js";

export interface RuntimeCandidate {
	path: string;
	version: string;
}

export interface RuntimeSelection {
	candidate: RuntimeCandidate;
	source: "system" | "managed";
}

export function parseRuntimeVersion(type: RuntimeType, output: string): string | undefined {
	return (type === "node" ? /^v(\d+\.\d+\.\d+)\s*$/ : /^Python (\d+\.\d+\.\d+)\s*$/).exec(output.trim())?.[1];
}

export function isRuntimeCompatible(type: RuntimeType, version: string): boolean {
	if (!/^\d+\.\d+\.\d+$/.test(version)) return false;
	const [major = 0, minor = 0] = version.split(".").map(Number);
	// This baseline also supports the shipped Vite 7 design engine.
	return type === "node" ? (major === 20 && minor >= 19) || (major === 22 && minor >= 12) || major > 22 : major === 3;
}

export function compareRuntimeVersions(left: string, right: string): number {
	const other = right.split(".").map(Number);
	for (const [i, part] of left.split(".").entries()) {
		const order = Number(part) - (other[i] ?? 0);
		if (order) return order;
	}
	return 0;
}

export function selectRuntime(
	type: RuntimeType,
	system: readonly RuntimeCandidate[],
	managed: readonly RuntimeCandidate[],
): RuntimeSelection | undefined {
	const local = system.find(({ version }) => isRuntimeCompatible(type, version));
	if (local) return { candidate: local, source: "system" };
	const fallback = managed.find(({ version }) => isRuntimeCompatible(type, version));
	return fallback ? { candidate: fallback, source: "managed" } : undefined;
}

export function normalizeRuntimePath(path: string, platform: NodeJS.Platform): string {
	return platform === "win32" ? win32.normalize(path).toLowerCase() : posix.normalize(path);
}

/** Skip our own runtimes and Windows Store aliases (probing the latter can launch the Store). */
export function systemRuntimeDirectories(value: string, root: string, platform: NodeJS.Platform): string[] {
	const paths = platform === "win32" ? win32 : posix;
	const normalizedRoot = normalizeRuntimePath(root, platform);
	const seen = new Set<string>();
	return value.split(paths.delimiter).flatMap((raw) => {
		const directory = raw.replace(/^"(.*)"$/, "$1");
		if (!paths.isAbsolute(directory)) return [];
		const key = normalizeRuntimePath(directory, platform);
		if (
			seen.has(key) ||
			key === normalizedRoot ||
			key.startsWith(`${normalizedRoot}${paths.sep}`) ||
			(platform === "win32" && key.endsWith("\\microsoft\\windowsapps"))
		)
			return [];
		seen.add(key);
		return [directory];
	});
}
