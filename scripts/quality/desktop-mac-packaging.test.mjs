import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";

it("runs the Node contracts for macOS signing, builder options, and DMG verification", () => {
	const result = spawnSync(
		process.execPath,
		[
			"--test",
			"scripts/desktop-build-environment.test.mjs",
			"scripts/merge-mac-update-metadata.node-test.mjs",
			"scripts/merge-windows-update-metadata.node-test.mjs",
			"scripts/run-electron-builder.node-test.mjs",
			"scripts/verify-mac-adhoc-dmg.node-test.mjs",
		],
		{ cwd: join(import.meta.dirname, "../../apps/desktop"), encoding: "utf8" },
	);
	if (result.error) throw result.error;
	expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
});
