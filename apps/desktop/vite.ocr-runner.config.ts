import { cpSync, mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import engine from "./src/main/ocr/engine-manifest.json";

// Resolve dependency package locations without depending on workspace
// hoisting layout. createRequire works regardless of bun's .bun store
// symlink layout because we resolve through `import.meta.url`. Newer
// packages restrict their `exports` map and reject `<pkg>/package.json`
// style lookups, so we resolve a known entry and back out to the package
// root instead.
const require = createRequire(import.meta.url);
const pdfjsEntryPath = require.resolve("pdfjs-dist");
const pdfjsBuildDir = resolve(dirname(pdfjsEntryPath), "../build");

const outDir = resolve(process.cwd(), "dist/ocr-runner");
const coreRequire = createRequire(require.resolve("@ocr-web/core"));
const ortPackagePath = resolve(dirname(coreRequire.resolve("onnxruntime-web")), "../package.json");
const ortPackage: unknown = JSON.parse(readFileSync(ortPackagePath, "utf8"));
if (typeof ortPackage !== "object" || !ortPackage || !("version" in ortPackage) || ortPackage.version !== engine.onnxruntimeWebVersion) {
	throw new Error(`OCR runner requires onnxruntime-web ${engine.onnxruntimeWebVersion} to match its downloadable engine`);
}

// The OCR runner is a standalone hidden-window page loaded via file://.
// Only the pdf.js worker ships with the app (./pdf/pdf.worker.min.mjs), so
// reading PDF text layers and rendering pages works without the OCR engine.
// onnxruntime-web's wasm and the PP-OCRv5 models are installed on demand into
// the Tengen user directory (ADR-0176) and passed to the runner as a URL.
// We hand-roll a tiny copy plugin (instead of vite-plugin-static-copy)
// because the latter preserves absolute source paths under `dest/` when
// given absolute src globs, which scatters files into deep directories.
function copyOcrRunnerAssets(): Plugin {
	return {
		name: "tengen-ocr-runner-copy-assets",
		apply: "build",
		generateBundle(_options, bundle) {
			// onnxruntime-web references its wasm via `new URL(..., import.meta.url)`;
			// the runner loads it from the installed engine instead, so never emit it.
			for (const [fileName, item] of Object.entries(bundle)) {
				if (item.type === "asset" && fileName.startsWith("assets/ort-wasm-") && fileName.endsWith(".wasm")) {
					delete bundle[fileName];
				}
			}
		},
		writeBundle(options) {
			const pdfOut = join(options.dir ?? outDir, "pdf");
			mkdirSync(pdfOut, { recursive: true });
			cpSync(join(pdfjsBuildDir, "pdf.worker.min.mjs"), join(pdfOut, "pdf.worker.min.mjs"));
		},
	};
}

export default defineConfig({
	root: "src/renderer-ocr",
	base: "./",
	plugins: [copyOcrRunnerAssets()],
	build: {
		outDir,
		emptyOutDir: true,
		assetsInlineLimit: 0,
		target: "esnext",
		rolldownOptions: {
			input: resolve(process.cwd(), "src/renderer-ocr/index.html"),
		},
	},
	optimizeDeps: {
		exclude: ["onnxruntime-web"],
	},
});
