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
	const command = process.platform === "linux" && !process.env.DISPLAY ? ["xvfb-run", "-a", ...args] : args;
	try {
		await run(command[0], command.slice(1), { timeout: 120_000 });
	} catch (error) {
		// node --test 会把断言位置和 Playwright 的等待详情写入 stdout，execFile 的错误消息不会携带它。
		if (error instanceof Error && "stdout" in error && error.stdout) {
			throw new Error(`${error.message}\n${error.stdout}`, { cause: error });
		}
		throw error;
	}
}, 130_000);
