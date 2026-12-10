import { getExportTemplateDir } from "@tengen/coding-agent/config";
import { createCodingAgentHtmlExportRuntime } from "@tengen/coding-agent/export-html";
import { parseCodingAgentHistoricalSessionDocument } from "@tengen/coding-agent/historical-sessions";
import { createNodeHtmlExportFileAdapters, nodeSyncTextFileSource } from "@tengen/runtime-node/host";

export function createCliCodingAgentHtmlExportRuntime() {
	return createCodingAgentHtmlExportRuntime(
		createNodeHtmlExportFileAdapters({
			templateDirectory: getExportTemplateDir(),
			readLegacySession: (path) => parseCodingAgentHistoricalSessionDocument(nodeSyncTextFileSource.read(path)),
		}),
	);
}
