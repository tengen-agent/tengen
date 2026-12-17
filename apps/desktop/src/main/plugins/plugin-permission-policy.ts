import type { PluginPermission } from "../../preload/api-types/plugins.js";
import type { DesktopPluginAgentHandlerKind } from "./coding-agent-handler-registry.js";

export function unauthorizedAgentHandlers(permissions: readonly PluginPermission[]) {
	const kinds: (DesktopPluginAgentHandlerKind | "hook")[] = [];
	if (!permissions.includes("agent.tools.register") || !permissions.includes("agent.toolHandler.execute"))
		kinds.push("tool");
	if (!permissions.includes("agent.hooks.register") || !permissions.includes("agent.hookHandler.execute"))
		kinds.push("hook");
	if (!permissions.includes("agent.continuation.register")) kinds.push("continuation");
	if (!permissions.includes("agent.systemPrompt.write") && !permissions.includes("agent.systemPrompt.fullControl"))
		kinds.push("system-prompt");
	return kinds;
}

export function effectivePluginPermissions(permissions: readonly PluginPermission[]): PluginPermission[] {
	return [...new Set(permissions)];
}

export function effectivePluginCommands(commands: readonly string[]): string[] {
	return [...new Set(commands)];
}

export function grantDeclaredPluginCommands(
	current: readonly string[],
	requested: readonly string[],
	declared: readonly string[],
): string[] {
	const allowed = new Set(declared);
	return [...new Set([...current, ...requested.filter((name) => allowed.has(name))])];
}
