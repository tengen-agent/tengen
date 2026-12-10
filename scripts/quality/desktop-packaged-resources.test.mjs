import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";

it("runs the Node contracts for packaged resources, icon filters, and the afterPack layout check", () => {
	const result = spawnSync(
		process.execPath,
		["--test", "scripts/build-resource-filters.node-test.mjs", "scripts/packaged-resource-contract.node-test.mjs"],
		{ cwd: join(import.meta.dirname, "../../apps/desktop"), encoding: "utf8" },
	);
	if (result.error) throw result.error;
	expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
});
