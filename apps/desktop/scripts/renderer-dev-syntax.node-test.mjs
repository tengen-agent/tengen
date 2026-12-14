import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveConfig, transformWithOxc } from "vite";

test("renderer development modules preserve resource disposal on Electron 45", async () => {
	const configFile = fileURLToPath(new URL("../vite.config.ts", import.meta.url));
	const config = await resolveConfig({ configFile }, "serve");
	assert.equal(config.oxc.target, "chrome156");
	const source = "export function close(resource: Disposable) { using disposable = resource; }";
	const { code } = await transformWithOxc(source, "syntax.ts", config.oxc);
	const { close } = await import(`data:text/javascript,${encodeURIComponent(code)}`);
	let disposed = false;
	close({ [Symbol.dispose]() { disposed = true; } });
	assert.equal(disposed, true);
});
