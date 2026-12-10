import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { spawnCrossPlatformCommand } from "./command-launcher.js";

const testRoot = await mkdtemp(join(tmpdir(), "tengen-command-launcher-"));
afterAll(() => rm(testRoot, { recursive: true, force: true }));

describe("plugin command launcher", () => {
	it("launches the toolchain selected in the child PATH instead of overriding it", async () => {
		const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
		const env = { ...process.env, [pathKey]: [dirname(process.execPath), process.env[pathKey]].join(delimiter) };
		const child = spawnCrossPlatformCommand("node", ["--version"], { env, stdio: ["ignore", "pipe", "pipe"] });
		let output = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			output += chunk.toString();
		});
		await expect(
			new Promise<number | null>((resolve, reject) => {
				child.once("error", reject);
				child.once("close", resolve);
			}),
		).resolves.toBe(0);
		expect(output.trim()).toBe(execFileSync(process.execPath, ["--version"], { encoding: "utf8" }).trim());
	});

	it.runIf(process.platform === "win32")("launches Windows cmd shims without caller shell mode", async () => {
		const shimDir = join(testRoot, "cmd shim");
		const shimPath = join(shimDir, "test-tool.cmd");
		await mkdir(shimDir, { recursive: true });
		await writeFile(shimPath, "@echo off\r\necho shim-ready\r\n");

		const child = spawnCrossPlatformCommand(shimPath, [], {
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		let stdout = "";
		child.stdout?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
		});
		const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
			child.once("error", rejectExit);
			child.once("close", resolveExit);
		});

		expect(exitCode).toBe(0);
		expect(stdout.trim()).toBe("shim-ready");
	});
});
