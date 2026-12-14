import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createLauncherSource, ensureMacosAdHocSignature } from "./dev-cli-shim";

it("forwards the RPC handshake, last frame, stderr and exit status across the dev launcher", async () => {
	const appRoot = await mkdtemp(join(tmpdir(), "tengen dev shim-"));
	try {
		const mainEntryPath = join(appRoot, "fake-electron.mjs");
		const entry = join(appRoot, "launcher.mjs");
		await writeFile(
			mainEntryPath,
			`
			let input = "";
			for await (const chunk of process.stdin) input += chunk;
			console.error("diagnostic");
			console.log(JSON.stringify({ input, arg: process.argv[2] }));
			process.exitCode = 3;
		`,
		);
		await writeFile(entry, createLauncherSource({ appRoot, mainEntryPath, electronPath: process.execPath }));
		const result = spawnSync(process.execPath, [entry, "arg with spaces"], {
			encoding: "utf8",
			input: "hello\n",
			timeout: 5000,
		});
		expect(result.status, result.stderr).toBe(3);
		expect(result.stderr.trim()).toBe("diagnostic");
		expect(JSON.parse(result.stdout)).toEqual({ input: "hello\n", arg: "arg with spaces" });
	} finally {
		await rm(appRoot, { recursive: true, force: true });
	}
});

function recordingExec(failures: ReadonlySet<string> = new Set()) {
	const calls: string[][] = [];
	return {
		calls,
		exec: async (file: string, args: readonly string[]) => {
			calls.push([file, ...args]);
			if (failures.has(args[0] ?? "")) throw new Error(`${args[0]} failed`);
			return undefined;
		},
	};
}

describe("ensureMacosAdHocSignature", () => {
	it("leaves a binary alone when its signature is already valid", async () => {
		const { calls, exec } = recordingExec();

		await expect(ensureMacosAdHocSignature("/dev/tengen-cli-app", { platform: "darwin", exec })).resolves.toBe(false);

		expect(calls).toEqual([["codesign", "--verify", "/dev/tengen-cli-app"]]);
	});

	it("re-signs ad hoc when the signature does not match the binary, so macOS stops killing it", async () => {
		const { calls, exec } = recordingExec(new Set(["--verify"]));

		await expect(ensureMacosAdHocSignature("/dev/tengen-cli-app", { platform: "darwin", exec })).resolves.toBe(true);

		expect(calls).toEqual([
			["codesign", "--verify", "/dev/tengen-cli-app"],
			["codesign", "--force", "--sign", "-", "/dev/tengen-cli-app"],
		]);
	});

	it("does nothing on platforms without macOS code signing", async () => {
		const { calls, exec } = recordingExec();

		await expect(ensureMacosAdHocSignature("C:/dev/tengen-cli-app.exe", { platform: "win32", exec })).resolves.toBe(
			false,
		);
		await expect(ensureMacosAdHocSignature("/dev/tengen-cli-app", { platform: "linux", exec })).resolves.toBe(false);

		expect(calls).toEqual([]);
	});

	it("reports which binary could not be re-signed instead of leaving a silently broken CLI", async () => {
		const { exec } = recordingExec(new Set(["--verify", "--force"]));

		await expect(ensureMacosAdHocSignature("/dev/tengen-cli-app", { platform: "darwin", exec })).rejects.toThrow(
			"/dev/tengen-cli-app",
		);
	});
});
