import { execFile } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";

const PACKAGING_TEST_TIMEOUT_MS = 120_000;

function runNodePackagingTests() {
	return new Promise((resolve, reject) => {
		execFile(
			process.execPath,
			["--test", "scripts/build-inno-installer.node-test.mjs", "scripts/windows-executable-branding.node-test.mjs"],
			{
				cwd: join(import.meta.dirname, "../../apps/desktop"),
				encoding: "utf8",
				timeout: PACKAGING_TEST_TIMEOUT_MS,
			},
			(error, stdout, stderr) => {
				if (error && typeof error.code !== "number") {
					reject(error);
					return;
				}
				resolve({
					status: error ? error.code : 0,
					stdout,
					stderr,
				});
			},
		);
	});
}

it(
	"runs the Node contracts for Windows Inno + WebView2 installer packaging and branding",
	async () => {
		// On a cold Windows CI runner, the real-binary test compiles the Go WebView2
		// installer shell (fetching Go modules / toolchain on first run), which exceeds
		// Vitest's 5s default timeout.
		const result = await runNodePackagingTests();
		expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
	},
	PACKAGING_TEST_TIMEOUT_MS,
);
