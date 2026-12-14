import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { RUNTIME_MANIFEST, runtimeVersion } from "./paths";
import { installRuntimeArchive, runtimeTar } from "./runtime-archive-installer";

let testRoot = "";

beforeEach(async () => {
	testRoot = await mkdtemp(join(tmpdir(), "tengen-runtime-archive-"));
});

afterEach(async () => {
	await rm(testRoot, { recursive: true, force: true });
});

describe("installRuntimeArchive", () => {
	it("offers matching Node 24 archives and checksums on every supported platform", () => {
		const version = runtimeVersion("node");
		expect(version).toMatch(/^24\.\d+\.\d+$/);
		const { platforms } = RUNTIME_MANIFEST.node;
		for (const os of ["darwin", "linux", "win32"]) {
			for (const arch of ["arm64", "x64"]) {
				const dir = `node-v${version}-${os === "win32" ? "win" : os}-${arch}`;
				const archive = os === "win32" ? "zip" : "tar.gz";
				expect(platforms[`${os}-${arch}`]).toEqual({
					dir,
					archive,
					filename: `${dir}.${archive}`,
					sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
				});
			}
		}
	});

	it("extracts a complete runtime before replacing the target directory", async () => {
		const sourceRoot = join(testRoot, "source");
		const sourceRuntime = join(sourceRoot, "runtime", "bin");
		await mkdir(sourceRuntime, { recursive: true });
		await writeFile(join(sourceRuntime, "tool"), "new-runtime", "utf8");

		const archivePath = join(testRoot, "runtime.tar.gz");
		const archive = spawnSync(runtimeTar, ["-czf", archivePath, "-C", sourceRoot, "runtime"], {
			encoding: "utf8",
		});
		expect(archive.status, archive.stderr || archive.stdout).toBe(0);

		const targetDirectory = join(testRoot, "managed", "24.24.0");
		await mkdir(targetDirectory, { recursive: true });
		await writeFile(join(targetDirectory, "stale"), "stale", "utf8");

		await installRuntimeArchive({
			archivePath,
			archiveType: "tar.gz",
			innerDirectory: "runtime",
			targetDirectory,
		});

		await expect(readFile(join(targetDirectory, "bin", "tool"), "utf8")).resolves.toBe("new-runtime");
		await expect(readFile(join(targetDirectory, "stale"), "utf8")).rejects.toThrow();
		await expect(readdir(join(testRoot, "managed"))).resolves.toEqual(["24.24.0"]);
	});

	it.runIf(process.platform === "win32")("extracts the Node ZIP format used by Windows releases", async () => {
		const sourceRoot = join(testRoot, "source");
		const sourceRuntime = join(sourceRoot, "node-v24.24.0-win-x64");
		await mkdir(sourceRuntime, { recursive: true });
		await writeFile(join(sourceRuntime, "node.exe"), "node-runtime", "utf8");

		const archivePath = join(testRoot, "node.zip");
		const archive = spawnSync(runtimeTar, ["-a", "-cf", archivePath, "-C", sourceRoot, "node-v24.24.0-win-x64"], {
			encoding: "utf8",
		});
		expect(archive.status, archive.stderr || archive.stdout).toBe(0);

		const targetDirectory = join(testRoot, "managed", "24.24.0");
		await installRuntimeArchive({
			archivePath,
			archiveType: "zip",
			innerDirectory: "node-v24.24.0-win-x64",
			targetDirectory,
		});

		await expect(readFile(join(targetDirectory, "node.exe"), "utf8")).resolves.toBe("node-runtime");
	});

	it("preserves an existing runtime when extraction fails", async () => {
		const targetDirectory = join(testRoot, "managed", "3.13.12");
		await mkdir(targetDirectory, { recursive: true });
		await writeFile(join(targetDirectory, "python.exe"), "existing-runtime", "utf8");
		const archivePath = join(testRoot, "broken.tar.gz");
		await writeFile(archivePath, "not an archive", "utf8");

		await expect(
			installRuntimeArchive({
				archivePath,
				archiveType: "tar.gz",
				innerDirectory: "python",
				targetDirectory,
			}),
		).rejects.toThrow("extract failed");

		await expect(readFile(join(targetDirectory, "python.exe"), "utf8")).resolves.toBe("existing-runtime");
		await expect(readdir(join(testRoot, "managed"))).resolves.toEqual(["3.13.12"]);
	});
});

it("does not replace an existing installation when validation fails after extraction", async () => {
	const source = join(testRoot, "source");
	const targetDirectory = join(testRoot, "managed", "24.24.0");
	await mkdir(join(source, "runtime"), { recursive: true });
	await mkdir(targetDirectory, { recursive: true });
	await writeFile(join(source, "runtime", "tool"), "bad new runtime");
	await writeFile(join(targetDirectory, "tool"), "old runtime");
	const archivePath = join(testRoot, "runtime.tar.gz");
	const archive = spawnSync(runtimeTar, ["-czf", archivePath, "-C", source, "runtime"], { encoding: "utf8" });
	expect(archive.status, archive.stderr).toBe(0);
	await expect(
		installRuntimeArchive({
			archivePath,
			archiveType: "tar.gz",
			innerDirectory: "runtime",
			targetDirectory,
			validate: async () => {
				throw new Error("incorrect interpreter");
			},
		}),
	).rejects.toThrow("incorrect interpreter");
	await expect(readFile(join(targetDirectory, "tool"), "utf8")).resolves.toBe("old runtime");
	await expect(readdir(join(testRoot, "managed"))).resolves.toEqual(["24.24.0"]);
});
