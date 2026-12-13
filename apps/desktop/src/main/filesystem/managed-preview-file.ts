import { type FileHandle, open, realpath, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { getTengenHomePath } from "@tengen/action-rpc";

const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/** The configured home itself may be a symlink, but its managed children cannot redirect. */
export async function openManagedPreviewFile(
	segments: readonly string[],
): Promise<{ handle: FileHandle; size: number }> {
	for (const part of segments) {
		if (
			!/^[a-zA-Z0-9._-]+$/.test(part) ||
			part.endsWith(".") ||
			(process.platform === "win32" && WINDOWS_DEVICE.test(part))
		) {
			throw new Error("Invalid preview path segment");
		}
	}
	const root = await realpath(getTengenHomePath());
	const expected = join(root, ...segments);
	const canonical = await realpath(expected);
	// Reject redirects even between two buckets or plugin namespaces in the same home.
	if (relative(expected, canonical) !== "") throw new Error("Redirected preview resource");
	const before = await stat(canonical, { bigint: true });
	if (!before.isFile() || before.nlink !== 1n) throw new Error("Invalid preview resource");
	const handle = await open(canonical, "r");
	try {
		const current = await handle.stat({ bigint: true });
		if (
			current.dev !== before.dev ||
			current.ino !== before.ino ||
			current.nlink !== 1n ||
			relative(expected, await realpath(canonical)) !== ""
		) {
			throw new Error("Preview resource changed while opening");
		}
		return { handle, size: Number(current.size) };
	} catch (error) {
		await handle.close();
		throw error;
	}
}
