import { join } from "node:path";
import { createCodingAgentCodingToolResultPolicy } from "@tengen/coding-agent/composition";
import { createMcpToolResultPolicy, type McpToolResultPolicy } from "@tengen/runtime-mcp";
import { createNodeResultArtifactStorage, type NodeSessionArtifactStore } from "@tengen/runtime-node/host";
import type { CodingToolResultPolicy } from "@tengen/runtime-tools";

export interface DesktopResultArtifactRuntime {
	readonly codingToolResultPolicy: CodingToolResultPolicy;
	readonly mcpToolResultPolicy: McpToolResultPolicy;
	readonly sessionArtifactCleaner: NodeSessionArtifactStore;
}

export function createDesktopResultArtifactRuntime(agentDir: string): DesktopResultArtifactRuntime {
	const storage = createNodeResultArtifactStorage({
		codingRoot: join(agentDir, "tool-results"),
		mcpRoot: join(agentDir, "mcp-results"),
	});
	return {
		codingToolResultPolicy: createCodingAgentCodingToolResultPolicy({ artifactStore: storage.coding }),
		mcpToolResultPolicy: createMcpToolResultPolicy({ artifactStore: storage.mcp }),
		sessionArtifactCleaner: storage.cleaner,
	};
}
