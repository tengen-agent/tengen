/**
 * @param {"cli" | "agent"} entry
 * @param {{ runtime?: "bun" | "node" }} [options]
 *   `bun`: Bun `--compile` 单文件可执行，Photon wasm 嵌入二进制，导入值就是可读路径。
 *   `node`: 供 Node / Electron-as-Node 运行的 ESM bundle，wasm 作为同目录资源输出，
 *   导入值是相对 bundle 的路径，需要按 import.meta.url 解析。
 */
export function createStandaloneEntry(entry, { runtime = "bun" } = {}) {
	if (runtime !== "bun" && runtime !== "node") throw new Error(`Unsupported standalone runtime: ${runtime}`);
	const runtimeImport =
		entry === "agent"
			? 'import { runAgentCli } from "../src/run-agent-cli.ts";'
			: 'import { runCli } from "../src/run-cli.ts";';
	const runtimeCall =
		entry === "agent"
			? "await runAgentCli(process.argv.slice(2), { htmlExporter });"
			: "await runCli(process.argv.slice(2), { htmlExporter });";
	const photonWasmPath =
		runtime === "node" ? "fileURLToPath(new URL(photonWasmAsset, import.meta.url))" : "photonWasmAsset";
	return [
		runtimeImport,
		'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
		...(runtime === "node" ? ['import { fileURLToPath } from "node:url";'] : []),
		'import { createCodingAgentHtmlExportRuntime } from "../../../packages/coding-agent/src/public-api/export-html.ts";',
		'import { parseCodingAgentHistoricalSessionDocument } from "../../../packages/coding-agent/src/public-api/historical-sessions.ts";',
		'import { installBuiltinThemeDocuments } from "../../../packages/coding-agent/src/modes/interactive/theme/theme.ts";',
		'import { installPhotonModuleLoader, installPhotonWasmPath } from "../../../packages/runtime-node/src/coding/tools/read/photon.ts";',
		'import template from "../../../packages/coding-agent/src/export-html/assets/template.html" with { type: "text" };',
		'import css from "../../../packages/coding-agent/src/export-html/assets/template.css" with { type: "text" };',
		'import js from "../../../packages/coding-agent/src/export-html/assets/template.js" with { type: "text" };',
		'import markedJs from "../../../packages/coding-agent/src/export-html/assets/vendor/marked.min.js" with { type: "text" };',
		'import highlightJs from "../../../packages/coding-agent/src/export-html/assets/vendor/highlight.min.js" with { type: "text" };',
		'import darkTheme from "../../../packages/coding-agent/src/modes/interactive/theme/dark.json";',
		'import lightTheme from "../../../packages/coding-agent/src/modes/interactive/theme/light.json";',
		'import photonWasmAsset from "../../../packages/coding-agent/node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm" with { type: "file" };',
		"",
		"const htmlExporter = createCodingAgentHtmlExportRuntime({",
		"	assets: { template, css, js, markedJs, highlightJs },",
		"	writer: { write: (outputPath, html) => writeFileSync(outputPath, html, \"utf8\") },",
		"	legacySessions: {",
		"		exists: existsSync,",
		"		read: (path) => parseCodingAgentHistoricalSessionDocument(readFileSync(path, \"utf8\")),",
		"	},",
		"});",
		"installBuiltinThemeDocuments({ dark: darkTheme, light: lightTheme });",
		`installPhotonWasmPath(${photonWasmPath});`,
		'installPhotonModuleLoader(() => import("../../../packages/coding-agent/node_modules/@silvia-odwyer/photon-node/photon_rs.js"));',
		runtimeCall,
		"",
	].join("\n");
}
