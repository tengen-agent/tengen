import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { it } from "vitest";

const run = promisify(execFile);
const script = fileURLToPath(
	new URL("../../../../../../scripts/conversation-content-width.node-test.mjs", import.meta.url),
);

it("keeps real Electron conversation geometry, reading position and width preferences across resize and restart", async () => {
	const args = [process.execPath, "--test", script];
	if (process.platform === "linux" && !process.env.DISPLAY) {
		await run("xvfb-run", ["-a", ...args], { timeout: 120_000 });
	} else {
		await run(args[0], args.slice(1), { timeout: 120_000 });
	}
}, 130_000);
