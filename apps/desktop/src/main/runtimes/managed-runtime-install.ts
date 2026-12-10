import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import {
	installDir,
	platformEntry,
	RUNTIME_MANIFEST,
	runtimeExecutableIn,
	runtimesDir,
	runtimeVersion,
} from "./paths.js";
import { installRuntimeArchive } from "./runtime-archive-installer.js";
import { readRuntimeVersion } from "./runtime-probe.js";
import type { RuntimeType } from "./types.js";

const run = promisify(execFile);
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;

async function prepareWindowsPythonCommands(directory: string): Promise<void> {
	// python-build-standalone can omit a python3 and pip command in Windows archives.
	// Keep these wrappers relative so they survive the staging directory rename.
	const scripts = join(directory, "Scripts");
	await mkdir(scripts, { recursive: true });
	await Promise.all([
		writeFile(join(scripts, "python3.cmd"), '@echo off\r\n"%~dp0..\\python.exe" %*\r\n'),
		writeFile(join(scripts, "pip.cmd"), '@echo off\r\n"%~dp0..\\python.exe" -m pip %*\r\n'),
		writeFile(join(scripts, "pip3.cmd"), '@echo off\r\n"%~dp0..\\python.exe" -m pip %*\r\n'),
	]);
}

export async function downloadVerifiedRuntimeArchive(
	url: string,
	path: string,
	sha256: string,
	signal: AbortSignal,
): Promise<void> {
	const response = await fetch(url, { signal });
	if (!response.ok || !response.body) throw new Error(`Runtime download failed: HTTP ${response.status}`);
	const sha = createHash("sha256");
	let bytes = 0;
	await pipeline(
		Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
		new Transform({
			transform(chunk: Buffer, _encoding, callback) {
				bytes += chunk.length;
				if (bytes > MAX_ARCHIVE_BYTES) return callback(new Error("Runtime archive exceeds the download limit"));
				sha.update(chunk);
				callback(null, chunk);
			},
		}),
		createWriteStream(path, { flags: "wx" }),
		{ signal },
	);
	if (sha.digest("hex") !== sha256) throw new Error("Runtime archive SHA-256 mismatch");
}

export async function installManagedRuntime(
	type: RuntimeType,
	env: NodeJS.ProcessEnv,
	signal: AbortSignal,
): Promise<void> {
	const entry = platformEntry(type);
	if (!entry) throw new Error(`Private ${type} installation is not supported on this platform`);
	const version = runtimeVersion(type);
	const release = type === "python" ? RUNTIME_MANIFEST.python.release : "";
	const source = RUNTIME_MANIFEST[type].sources[0];
	if (!source || !/^[0-9a-f]{64}$/.test(entry.sha256))
		throw new Error(`Missing verified download for ${type} ${version}`);
	const url = source.replace("{version}", version).replace("{release}", release).replace("{filename}", entry.filename);
	const root = runtimesDir();
	await mkdir(root, { recursive: true });
	const temporary = await mkdtemp(join(root, `.${type}-download-`));
	try {
		const archivePath = join(temporary, entry.filename);
		await downloadVerifiedRuntimeArchive(
			url,
			archivePath,
			entry.sha256,
			AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
		);
		await installRuntimeArchive({
			archivePath,
			archiveType: entry.archive,
			innerDirectory: entry.dir,
			targetDirectory: installDir(type, version),
			signal,
			validate: async (directory) => {
				const executable = runtimeExecutableIn(type, directory);
				const relativePath = relative(await realpath(directory), await realpath(executable));
				if (
					!relativePath ||
					isAbsolute(relativePath) ||
					relativePath === ".." ||
					relativePath.startsWith(`..${sep}`)
				) {
					throw new Error(`Invalid ${type} executable in archive`);
				}
				const cleanEnv = { ...env };
				for (const key of Object.keys(cleanEnv)) {
					if (/^(PYTHON|PIP_|NODE_OPTIONS$|NODE_PATH$|VIRTUAL_ENV$)/i.test(key)) delete cleanEnv[key];
				}
				if ((await readRuntimeVersion(type, executable, cleanEnv, signal)) !== version) {
					throw new Error(`Invalid ${type} ${version} executable in archive`);
				}
				if (type === "python") {
					await run(executable, ["-I", "-m", "pip", "--version"], {
						env: cleanEnv,
						signal,
						timeout: 10_000,
						windowsHide: true,
					});
					if (process.platform === "win32") await prepareWindowsPythonCommands(directory);
				}
				// Keep the legacy marker so a rolled-back Desktop can reuse this installation.
				await writeFile(join(directory, ".vendor-version"), version);
			},
		});
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
}
