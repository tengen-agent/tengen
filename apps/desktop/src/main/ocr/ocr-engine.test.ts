import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { ocrEngineBaseUrl, PP_OCRV5_ENGINE } from "./ocr-engine.js";

it("pins all downloadable OCR assets and matches the ORT runtime bundled through @ocr-web/core", () => {
	const require = createRequire(import.meta.url);
	const ocrRequire = createRequire(require.resolve("@ocr-web/core"));
	const dist = dirname(ocrRequire.resolve("onnxruntime-web"));
	const ortPackage: unknown = JSON.parse(readFileSync(join(dist, "..", "package.json"), "utf8"));
	const version = PP_OCRV5_ENGINE.onnxruntimeWebVersion;
	const names = PP_OCRV5_ENGINE.files.map(({ name }) => name);
	expect(ortPackage).toMatchObject({ name: "onnxruntime-web", version });
	expect(names).toEqual([
		"ort-wasm-simd-threaded.jsep.mjs",
		"ort-wasm-simd-threaded.jsep.wasm",
		"ppocrv5_det.onnx",
		"ppocrv5_rec.onnx",
		"ppocrv5_dict.txt",
	]);
	for (const file of PP_OCRV5_ENGINE.files) {
		if (file.name.startsWith("ort-wasm")) {
			const content = readFileSync(join(dist, file.name));
			expect(content.byteLength).toBe(file.size);
			expect(createHash("sha256").update(content).digest("hex")).toBe(file.sha256);
			expect(file.urls).toContain(`https://cdn.jsdelivr.net/npm/onnxruntime-web@${version}/dist/${file.name}`);
		} else {
			expect(file.sha256).toMatch(/^[a-f0-9]{64}$/);
			expect(file.urls).toContain(
				`https://cdn.jsdelivr.net/gh/tengen-agent/tengen-ocr-models@v0.1.0/models/${file.name}`,
			);
		}
	}
});

it("builds local asset URLs even when the installation path contains spaces and URL delimiters", () => {
	const directory = resolve("OCR engine #1", PP_OCRV5_ENGINE.id);
	const base = ocrEngineBaseUrl(directory);
	const assetName = "ppocrv5_rec.onnx";
	expect(base).toMatch(/OCR%20engine%20%231\//);
	expect(fileURLToPath(new URL(assetName, base))).toBe(join(directory, assetName));
});
