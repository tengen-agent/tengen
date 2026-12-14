import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const agentRoot = new URL("../../../packages/coding-agent/", import.meta.url);
const agentRequire = createRequire(new URL("package.json", agentRoot));
export const photonModule = agentRequire.resolve("@silvia-odwyer/photon-node");
export const photonWasm = agentRequire.resolve("@silvia-odwyer/photon-node/photon_rs_bg.wasm");

function template(name) {
	return JSON.stringify(readFileSync(new URL(`src/export-html/assets/${name}`, agentRoot), "utf8"));
}

/** 入口在 cli-host 的临时子目录中生成；同一份代码用于 npm、Desktop 和进程合同测试。 */
export function createStandaloneEntry(entry, { runtime = "node" } = {}) {
	if (runtime !== "node") throw new Error(`Unsupported standalone runtime: ${runtime}`);
	if (!["cli", "agent", "rpc"].includes(entry)) throw new Error(`Unsupported standalone entry: ${entry}`);
	const bootstrap = [
		"#!/usr/bin/env node",
		'import { fileURLToPath } from "node:url";',
		'import { installPhotonModuleLoader, installPhotonWasmPath } from "@tengen/runtime-node/coding";',
		'const photonWasmAsset = "./photon_rs_bg.wasm";',
		"installPhotonWasmPath(fileURLToPath(new URL(photonWasmAsset, import.meta.url)));",
		`installPhotonModuleLoader(() => import(${JSON.stringify(photonModule.replaceAll("\\", "/"))}));`,
	];
	// RPC 独立入口负责在宿主初始化前安装 stdout 守卫，不能转入普通 CLI 参数解析。
	if (entry === "rpc") return [...bootstrap, 'await import("../src/agent-rpc-cli.ts");', ""].join("\n");
	return [
		...bootstrap,
		entry === "agent"
			? 'import { runAgentCli } from "../src/run-agent-cli.ts";'
			: 'import { runCli } from "../src/run-cli.ts";',
		'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
		'import { createCodingAgentHtmlExportRuntime } from "@tengen/coding-agent/export-html";',
		'import { parseCodingAgentHistoricalSessionDocument } from "@tengen/coding-agent/historical-sessions";',
		"const htmlExporter = createCodingAgentHtmlExportRuntime({",
		"\tassets: {",
		`\t\ttemplate: ${template("template.html")},`,
		`\t\tcss: ${template("template.css")},`,
		`\t\tjs: ${template("template.js")},`,
		`\t\tmarkedJs: ${template("vendor/marked.min.js")},`,
		`\t\thighlightJs: ${template("vendor/highlight.min.js")},`,
		"\t},",
		'\twriter: { write: (outputPath, html) => writeFileSync(outputPath, html, "utf8") },',
		"\tlegacySessions: {",
		"\t\texists: existsSync,",
		'\t\tread: (path) => parseCodingAgentHistoricalSessionDocument(readFileSync(path, "utf8")),',
		"\t},",
		"});",
		entry === "agent"
			? "await runAgentCli(process.argv.slice(2), { htmlExporter });"
			: "await runCli(process.argv.slice(2), { htmlExporter });",
		"",
	].join("\n");
}
