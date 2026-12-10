import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export const runtimeTar =
	process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";

export interface RuntimeArchiveInstallOptions {
	archivePath: string;
	archiveType: "tar.gz" | "zip";
	innerDirectory: string;
	targetDirectory: string;
	signal?: AbortSignal;
	validate?: (directory: string) => Promise<void>;
}

export async function installRuntimeArchive(options: RuntimeArchiveInstallOptions): Promise<void> {
	const { targetDirectory, signal } = options;
	const parent = dirname(targetDirectory);
	await mkdir(parent, { recursive: true });
	const staging = await mkdtemp(join(parent, `.${basename(targetDirectory)}-extract-`));
	let safeToClean = true;
	try {
		const payload = join(staging, "payload");
		await mkdir(payload);
		try {
			await run(runtimeTar, ["-xf", options.archivePath, "-C", payload], {
				timeout: 180_000,
				windowsHide: true,
				signal,
			});
		} catch (cause) {
			throw new Error(`${options.archiveType} extract failed`, { cause });
		}
		const prepared = join(payload, options.innerDirectory);
		if (!(await lstat(prepared)).isDirectory()) throw new Error("Runtime archive payload is not a directory");
		await options.validate?.(prepared);
		signal?.throwIfAborted();
		// Keep the old directory until the new tree has passed validation and is ready to publish.
		const backup = join(staging, "backup");
		const existed = await rename(targetDirectory, backup).then(
			() => true,
			(error: unknown) => {
				if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return false;
				throw error;
			},
		);
		try {
			await rename(prepared, targetDirectory);
		} catch (cause) {
			if (existed) {
				safeToClean = false;
				await rename(backup, targetDirectory);
				safeToClean = true;
			}
			throw cause;
		}
	} finally {
		if (safeToClean) await rm(staging, { recursive: true, force: true });
	}
}
