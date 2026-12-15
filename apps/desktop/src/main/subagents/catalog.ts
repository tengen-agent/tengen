import { pluginSubagentDefinition, type SubagentCatalog } from "@tengen/coding-agent/session-extensions";
import { listPlugins } from "../plugins/plugin-catalog.js";
import { readSubagentSettings } from "./settings-store.js";

/** 只投影定义；用户启停和能力交集由各父会话在准入时统一计算。 */
export function readSubagentCatalog(agentDir: string): SubagentCatalog {
	const settings = readSubagentSettings(agentDir);
	try {
		const plugins = listPlugins()
			.filter((plugin) => plugin.enabled)
			.flatMap((plugin) => (plugin.agent?.subagents ?? []).map((raw) => pluginSubagentDefinition(plugin.id, raw)));
		return { settings, plugins };
	} catch {
		throw new Error("SUBAGENT_CATALOG_UNAVAILABLE");
	}
}
