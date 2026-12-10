import type { SpawnOptions } from "node:child_process";
import crossSpawn from "cross-spawn";

/** The Desktop runtime manager prepares PATH. Let host/project shims resolve normally. */
export function spawnCrossPlatformCommand(file: string, args: readonly string[], options: SpawnOptions) {
	return crossSpawn(file, [...args], options);
}
