import { join } from "node:path";
import {
	defaultSubagentSettings,
	parseSubagentSettings,
	type SubagentCatalog,
} from "@tengen/coding-agent/session-extensions";
import { nodeSyncTextFileSource } from "@tengen/runtime-node/host";

/** 普通 RPC 只读取宿主目录下的配置；CLI 没有 Desktop 的插件职责目录。 */
export function readCliSubagentCatalog(agentDir: string): SubagentCatalog {
	let text: string;
	try {
		text = nodeSyncTextFileSource.read(join(agentDir, "subagents.json"));
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return { settings: defaultSubagentSettings(), plugins: [] };
		}
		throw new Error("Cannot read subagents.json", { cause: error });
	}
	try {
		return { settings: parseSubagentSettings(JSON.parse(text)), plugins: [] };
	} catch (error) {
		// JSON 解析错误可能包含配置原文，不直接作为模型可见的工具错误。
		throw new Error("Invalid subagents.json: check the format and schema version", { cause: error });
	}
}
