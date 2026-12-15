import { createCodingAgentHistoricalSessionCatalog } from "@tengen/coding-agent/historical-sessions";
import { CompositeRuntimeSessionCatalog, type RuntimeSessionCatalog } from "@tengen/runtime-core";
import { FileConversationRuntimeSessionCatalog } from "@tengen/runtime-node/conversation";
import { createCliHistoricalSessionHost } from "../historical-session-host.js";
import { createCliSessionArtifactCleaner } from "./cli-session-artifacts.js";

export interface CliRuntimeSessionCatalogOptions {
	readonly cwd: string;
	readonly sessionDir: string;
	readonly agentDir: string;
}

/** CLI 会话选择使用的格式兼容组合；不创建或恢复活动 Session。 */
export function createCliRuntimeSessionCatalog(options: CliRuntimeSessionCatalogOptions): RuntimeSessionCatalog {
	return new CompositeRuntimeSessionCatalog([
		createCodingAgentHistoricalSessionCatalog(
			createCliHistoricalSessionHost({ cwd: options.cwd, agentDir: options.agentDir }),
		),
		new FileConversationRuntimeSessionCatalog({
			roots: [{ cwd: options.cwd, sessionDir: options.sessionDir }],
			artifactCleaner: createCliSessionArtifactCleaner(options.agentDir),
		}),
	]);
}
