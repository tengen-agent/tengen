import { getAgentDir } from "@tengen/coding-agent/config";
import { builtinSubagentDefinitions } from "@tengen/coding-agent/session-extensions";
import { isSkillVisibleOnSurface } from "@tengen-agent/capability-sdk";
import type { DesktopSubagentCatalog } from "../../preload/api-types/subagents.js";
import {
	createSessionMcpConfigSource,
	listReferenceableMcpServers,
	loadBuiltinMcpServers,
} from "../mcp/mcp-reference-catalog.js";
import { onPluginsChanged, pluginAgentContributionService } from "../plugins/plugin-catalog.js";
import { getDesktopSkillService } from "../skills/skill-service.js";
import { readSubagentCatalog } from "./catalog.js";
import { readSubagentSettings, saveSubagentSettings } from "./settings-store.js";

export async function readDesktopSubagents(): Promise<DesktopSubagentCatalog> {
	const agentDir = getAgentDir();
	const catalog = readSubagentCatalog(agentDir);
	const builtins = builtinSubagentDefinitions();
	try {
		const listedSkills = await getDesktopSkillService().list();
		const skills = listedSkills
			.filter((skill) => isSkillVisibleOnSurface(skill, "agentConfiguration"))
			.map((skill) => skill.name);
		// 只向编辑器提供服务器标识；不传输 MCP 地址、变量、请求头或凭据。
		const servers = listReferenceableMcpServers({
			source: createSessionMcpConfigSource(agentDir, undefined),
			builtinNames: Object.keys(loadBuiltinMcpServers(agentDir)),
		});
		const pluginServers = pluginAgentContributionService.buildRuntimeConfig()?.mcpServerContributions ?? [];
		const mcp = [
			...servers.filter((server) => !server.disabled).map((server) => server.name),
			...pluginServers.filter((server) => !server.config.disabled).map((server) => server.runtimeName),
		];
		const tools = builtins.flatMap(({ tools }) => (tools.mode === "allow" ? tools.names : []));
		return {
			...catalog,
			builtins,
			tools: [...new Set([...tools, "current_time", "task_output", "task_stop"])],
			skills: [...new Set(skills)].sort(),
			mcp: [...new Set(mcp)].sort(),
		};
	} catch {
		throw new Error("SUBAGENT_CATALOG_UNAVAILABLE");
	}
}

export function saveDesktopSubagents(expectedRevision: number, draft: unknown) {
	return saveSubagentSettings(getAgentDir(), expectedRevision, draft);
}

/** 插件启停不改变个人设置版本，但目录可能已变化，仍通知已打开的编辑器重读。 */
export function onSubagentPluginsChanged(notify: (revision: number) => void): () => void {
	return onPluginsChanged(() => notify(readSubagentSettings(getAgentDir()).revision));
}
