import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { it } from "vitest";

const run = promisify(execFile);
const script = fileURLToPath(new URL("../../../../../../scripts/markdown-link-icon.node-test.mjs", import.meta.url));

it("keeps Markdown link badges aligned with their text in Chromium", async () => {
	try {
		await run(process.execPath, ["--test", script], {
			env: {
				...process.env,
				NODE_ENV: "production",
				TENGEN_TEST_BROWSER: process.env.TENGEN_TEST_BROWSER || "chrome",
			},
			timeout: 65_000,
		});
	} catch (error) {
		const output = error instanceof Error && "stdout" in error ? String(error.stdout ?? "") : "";
		throw new Error(`Markdown link badge layout failed:\n${output}`, { cause: error });
	}
}, 70_000);
