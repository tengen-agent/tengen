import { spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const compileScriptPath = fileURLToPath(new URL("../scripts/compile-standalone.mjs", import.meta.url));
const codingAgentPackageJson = fileURLToPath(new URL("../../../packages/coding-agent/package.json", import.meta.url));

interface ProcessResult {
	readonly code: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

function runProcess(command: string, args: readonly string[], cwd: string): Promise<ProcessResult> {
	return new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(command, [...args], { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		child.once("error", rejectPromise);
		child.once("exit", (code) => resolvePromise({ code, stdout, stderr }));
	});
}

/**
 * Desktop 安装包里的 `tengen` 由 Go 启动器用 Electron 自带的 Node 运行这份 bundle，
 * 布局与 Resources/coding-agent 相同：bundle 在 dist/ 下，上一级是 coding-agent 的 package.json。
 */
describe("tengen CLI bundle for Electron's Node runtime", () => {
	let root: string;
	let bundle: string;

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "tengen-cli-node-bundle-"));
		await mkdir(join(root, "dist"), { recursive: true });
		await copyFile(codingAgentPackageJson, join(root, "package.json"));
		bundle = join(root, "dist", "tengen-cli.mjs");
		const build = await runProcess(
			process.platform === "win32" ? "bun.exe" : "bun",
			[compileScriptPath, "--runtime", "node", "--outfile", bundle],
			root,
		);
		expect(build.code, `${build.stdout}\n${build.stderr}`).toBe(0);
	}, 180_000);

	afterAll(async () => {
		await rm(root, { force: true, recursive: true });
	});

	it("emits one ESM entry and the Photon wasm beside it", async () => {
		expect((await readdir(join(root, "dist"))).sort()).toEqual(["photon_rs_bg.wasm", "tengen-cli.mjs"]);
	});

	it("runs the top-level, action and version commands on plain Node from any directory", async () => {
		const elsewhere = tmpdir();
		const help = await runProcess(process.execPath, [bundle, "--help"], elsewhere);
		expect(help.code, help.stderr).toBe(0);
		expect(help.stdout).toContain("tengen action <subcommand> [options]");

		const action = await runProcess(process.execPath, [bundle, "action", "--help"], elsewhere);
		expect(action.code, action.stderr).toBe(0);
		expect(action.stdout).toContain("tengen action search [query]");

		const { version } = JSON.parse(await readFile(codingAgentPackageJson, "utf8")) as { version: string };
		const versionResult = await runProcess(process.execPath, [bundle, "--version"], elsewhere);
		expect(versionResult.code, versionResult.stderr).toBe(0);
		expect(versionResult.stdout.trim()).toBe(version);
	}, 60_000);

	it("refuses a Bun executable target in Node mode", async () => {
		const result = await runProcess(
			process.platform === "win32" ? "bun.exe" : "bun",
			[compileScriptPath, "--runtime", "node", "--target", "bun-linux-x64", "--outfile", join(root, "x.mjs")],
			root,
		);
		expect(result.code).not.toBe(0);
		expect(result.stderr).toContain("omit it with --runtime node");
	});
});
