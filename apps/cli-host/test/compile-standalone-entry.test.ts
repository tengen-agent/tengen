import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createStandaloneEntry } from "../scripts/compile-standalone-entry.mjs";

const standaloneEntrySource = readFileSync(new URL("../scripts/compile-standalone-entry.mjs", import.meta.url), "utf8");

describe("standalone CLI HTML export wiring", () => {
	it("injects file adapters so compiled --export can read and write sessions", () => {
		expect(standaloneEntrySource).toContain("createCodingAgentHtmlExportRuntime({");
		expect(standaloneEntrySource).toContain("writeFileSync(outputPath, html");
		expect(standaloneEntrySource).toContain("exists: existsSync");
		expect(standaloneEntrySource).toContain("parseCodingAgentHistoricalSessionDocument(readFileSync(path");
		expect(standaloneEntrySource).not.toContain(
			"createCodingAgentHtmlExportRuntime({ assets: { template, css, js, markedJs, highlightJs } })",
		);
	});
});

describe("standalone CLI Photon wasm wiring", () => {
	it("keeps the Agent and guarded RPC commands independent from top-level command dispatch", () => {
		const agent = createStandaloneEntry("agent");
		expect(agent).toContain("await runAgentCli(process.argv.slice(2), { htmlExporter });");
		const rpc = createStandaloneEntry("rpc");
		expect(rpc).toContain('await import("../src/agent-rpc-cli.ts")');
		expect(rpc).not.toContain("runCli(");
		expect(rpc).toContain("installPhotonWasmPath(");
	});

	it("resolves the emitted wasm next to a Node bundle regardless of the working directory", () => {
		const entry = createStandaloneEntry("cli", { runtime: "node" });
		expect(entry).toContain('import { fileURLToPath } from "node:url";');
		expect(entry).toContain("installPhotonWasmPath(fileURLToPath(new URL(photonWasmAsset, import.meta.url)));");
		expect(entry).toContain("await runCli(process.argv.slice(2), { htmlExporter });");
	});

	it("rejects unknown runtimes instead of emitting a broken entry", () => {
		expect(() => createStandaloneEntry("cli", { runtime: "deno" as "node" })).toThrow(
			"Unsupported standalone runtime",
		);
	});
});
