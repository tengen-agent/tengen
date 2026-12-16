import { join } from "node:path";
import { createCodingAgentCodingToolResultPolicy } from "@tengen/coding-agent/composition";
import { createMcpToolResultPolicy, type McpToolResultPolicy } from "@tengen/runtime-mcp";
import { createNodeBackgroundTaskStorage, type NodeBackgroundTaskStorage } from "@tengen/runtime-node/coding";
import {
	CompositeNodeSessionArtifactCleaner,
	createNodeResultArtifactStorage,
	type NodeSessionArtifactStore,
	resolveSessionArtifactDirectory,
} from "@tengen/runtime-node/host";
import type { CodingToolResultPolicy } from "@tengen/runtime-tools";

/** agentDir 下按会话分目录的产物根目录；删除会话时这些目录里属于它的子目录一并删除。 */
const TOOL_RESULTS_DIRECTORY = "tool-results";
const MCP_RESULTS_DIRECTORY = "mcp-results";
const BACKGROUND_TASKS_DIRECTORY = "background-tasks";

export interface DesktopResultArtifactRuntime {
	readonly codingToolResultPolicy: CodingToolResultPolicy;
	readonly mcpToolResultPolicy: McpToolResultPolicy;
	readonly sessionArtifactCleaner: NodeSessionArtifactStore;
}

export function createDesktopResultArtifactRuntime(agentDir: string): DesktopResultArtifactRuntime {
	const storage = createNodeResultArtifactStorage({
		codingRoot: join(agentDir, TOOL_RESULTS_DIRECTORY),
		mcpRoot: join(agentDir, MCP_RESULTS_DIRECTORY),
	});
	return {
		codingToolResultPolicy: createCodingAgentCodingToolResultPolicy({ artifactStore: storage.coding }),
		mcpToolResultPolicy: createMcpToolResultPolicy({ artifactStore: storage.mcp }),
		sessionArtifactCleaner: new CompositeNodeSessionArtifactCleaner([
			storage.cleaner,
			createDesktopBackgroundTaskStorage(agentDir),
		]),
	};
}

/** 后台任务的输出与快照，跨 Desktop 重启保留，供模型按原任务 id 继续读取。 */
export function createDesktopBackgroundTaskStorage(agentDir: string): NodeBackgroundTaskStorage {
	return createNodeBackgroundTaskStorage({ root: join(agentDir, BACKGROUND_TASKS_DIRECTORY) });
}

/**
 * 沙箱里只读放行的本会话产物目录：工具的完整结果与后台任务日志。工具结果和任务通知会把这些
 * 路径交给模型，沙箱却整体拒绝 agentDir；只放行当前会话自己的子目录，其它会话的产物仍不可见。
 */
export function resolveDesktopSessionReadOnlyRoots(agentDir: string, sessionId: string): readonly string[] {
	return [
		resolveSessionArtifactDirectory(join(agentDir, TOOL_RESULTS_DIRECTORY), sessionId),
		createDesktopBackgroundTaskStorage(agentDir).sessionDirectory(sessionId),
	];
}
