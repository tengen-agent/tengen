import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";

it("runs the Node contracts for Windows Inno + WebView2 installer packaging and branding", () => {
	const result = spawnSync(
		process.execPath,
		["--test", "scripts/build-inno-installer.node-test.mjs", "scripts/windows-executable-branding.node-test.mjs"],
		{ cwd: join(import.meta.dirname, "../../apps/desktop"), encoding: "utf8" },
	);
	if (result.error) throw result.error;
	expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
});
