import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CodemodeSandbox, loadQuickJSWasm } from "@earendil-works/pi-codemode";
import { build } from "vite";
import { expect, it } from "vitest";
import { resolveCodemodeSandboxAssets } from "./agent-runtime/codemode-assets.js";

it("runs scripts in the bundled desktop worker with its staged QuickJS binary", async () => {
	const dir = await mkdtemp(join(tmpdir(), "tengen-codemode-"));
	const assets = resolveCodemodeSandboxAssets(dir);
	try {
		await build({
			configFile: false,
			logLevel: "silent",
			build: {
				lib: {
					entry: fileURLToPath(new URL("./codemode-worker.ts", import.meta.url)),
					formats: ["es"],
					fileName: () => "codemode-worker.js",
				},
				outDir: dir,
				rollupOptions: { external: [/^node:/] },
			},
		});
		await copyFile(createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm"), assets.wasmPath);
		const sandbox = new CodemodeSandbox({
			workerUrl: assets.workerUrl,
			wasm: loadQuickJSWasm(assets.wasmPath),
			tools: [],
		});
		try {
			const result = await sandbox.execute('return [typeof process, typeof require, 6 * 7].join(":")');
			expect(result).toMatchObject({ ok: true, value: "undefined:undefined:42" });
		} finally {
			await sandbox.close();
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 30_000);
