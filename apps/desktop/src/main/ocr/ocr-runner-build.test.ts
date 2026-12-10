import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("builds the OCR runner offline with a PDF worker, but no downloadable engine files", async () => {
	const root = await mkdtemp(join(tmpdir(), "tengen-ocr-build-"));
	const desktop = fileURLToPath(new URL("../../../", import.meta.url));
	const vite = join(dirname(createRequire(import.meta.url).resolve("vite/package.json")), "bin", "vite.js");
	try {
		const build = (config: string, target: string): void => {
			const result = spawnSync(process.execPath, [vite, "build", "--config", config, "--outDir", target], {
				cwd: desktop,
				encoding: "utf8",
				timeout: 10_000,
			});
			if (result.error) throw result.error;
			expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
		};
		const devPipeline = await readFile(join(desktop, "scripts/build-dev-processes.mjs"), "utf8");
		expect(devPipeline).toContain('command: ["run", "build:ocr-runner"]');
		expect(devPipeline).not.toMatch(/prepare:ocr-models|resources["'],\s*["']ocr-models/);
		build("vite.ocr-runner.config.ts", root);
		build("vite.ocr-preload.config.ts", join(root, "preload"));
		const files = (await readdir(root, { recursive: true })).map((name) => name.replaceAll("\\", "/"));
		expect(files).toEqual(expect.arrayContaining(["index.html", "pdf/pdf.worker.min.mjs", "preload/index.js"]));
		expect(files.filter((name) => /(?:ort-wasm|ppocrv5_|ocr-models)/i.test(name))).toEqual([]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}, 25_000);
