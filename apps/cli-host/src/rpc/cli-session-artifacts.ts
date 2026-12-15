import { join } from "node:path";
import { createNodeBackgroundTaskStorage, type NodeBackgroundTaskStorage } from "@tengen/runtime-node/coding";
import {
	CompositeNodeSessionArtifactCleaner,
	createNodeResultArtifactStorage,
	type NodeResultArtifactStorage,
	type NodeSessionArtifactStore,
	resolveSessionArtifactDirectory,
} from "@tengen/runtime-node/host";

/** agentDir 下按会话分目录的产物根目录；删除会话时这些目录里属于它的子目录一并删除。 */
const TOOL_RESULTS_DIRECTORY = "tool-results";
const MCP_RESULTS_DIRECTORY = "mcp-results";
const BACKGROUND_TASKS_DIRECTORY = "background-tasks";

export function createCliResultArtifactStorage(agentDir: string): NodeResultArtifactStorage {
	return createNodeResultArtifactStorage({
		codingRoot: join(agentDir, TOOL_RESULTS_DIRECTORY),
		mcpRoot: join(agentDir, MCP_RESULTS_DIRECTORY),
	});
}

/** 后台任务的输出与快照，跨 CLI 进程保留，恢复会话后模型仍能按原任务 id 读取。 */
export function createCliBackgroundTaskStorage(agentDir: string): NodeBackgroundTaskStorage {
	return createNodeBackgroundTaskStorage({ root: join(agentDir, BACKGROUND_TASKS_DIRECTORY) });
}

export function createCliSessionArtifactCleaner(agentDir: string): NodeSessionArtifactStore {
	return new CompositeNodeSessionArtifactCleaner([
		createCliResultArtifactStorage(agentDir).cleaner,
		createCliBackgroundTaskStorage(agentDir),
	]);
}

/** 沙箱里只读放行的本会话产物目录：工具的完整结果与后台任务日志。 */
export function resolveCliSessionReadOnlyRoots(agentDir: string, sessionId: string): readonly string[] {
	return [
		resolveSessionArtifactDirectory(join(agentDir, TOOL_RESULTS_DIRECTORY), sessionId),
		createCliBackgroundTaskStorage(agentDir).sessionDirectory(sessionId),
	];
}
