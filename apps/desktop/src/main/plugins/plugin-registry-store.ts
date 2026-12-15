import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parsePluginSubagents, validatePluginId } from "@tengen-agent/plugin-sdk/manifest";
import type { InstalledPlugin } from "../../preload/api-types/plugins.js";
import { effectivePluginCommands, effectivePluginPermissions } from "./plugin-permission-policy.js";

export type PluginRegistry = Record<string, InstalledPlugin>;
export type SystemPluginPreferences = Record<string, { enabled: boolean; disabledCommands?: string[] }>;

export class PluginRegistryStore {
	constructor(
		private readonly path: string,
		private readonly pluginsBaseDir: string,
		private readonly logger?: { warn(message: string, details: unknown): void },
	) {}

	read(): PluginRegistry {
		if (!existsSync(this.path)) return {};
		try {
			const registry = JSON.parse(readFileSync(this.path, "utf-8")) as PluginRegistry;
			for (const plugin of Object.values(registry)) {
				if (plugin.agent?.subagents !== undefined) {
					try {
						validatePluginId(plugin.id);
						plugin.agent.subagents = parsePluginSubagents(plugin.agent.subagents);
					} catch (error) {
						// 只撤掉无效职责，不能让一条坏声明使其他已安装插件从目录消失。
						delete plugin.agent.subagents;
						this.logger?.warn("Invalid persisted plugin subagents", {
							pluginId: plugin.id,
							error: error instanceof Error ? error.message : String(error),
						});
					}
				}
				plugin.cliProviders ??= [];
				plugin.serviceProviders ??= [];
				plugin.allowedNetworkHosts ??= [];
				plugin.allowedBrowserHosts ??= [];
				plugin.styleUrls ??= [];
				plugin.activeVersion ??= plugin.version;
				plugin.defaultLocale ??= "zh";
				plugin.locales ??= {};
				plugin.source ??= "archive";
				plugin.required = false;
				// The user-editable registry is not a trust root.
				plugin.trustLevel = plugin.source === "remote" || plugin.source === "npm" ? "community" : "local";
				if (plugin.source !== "npm") plugin.distribution = undefined;
				plugin.permissions = effectivePluginPermissions(plugin.permissions ?? []);
				plugin.grantedPermissions = effectivePluginPermissions(plugin.grantedPermissions ?? []);
				plugin.declaredCommands = effectivePluginCommands(plugin.declaredCommands ?? []);
				plugin.grantedCommandNames = effectivePluginCommands(plugin.grantedCommandNames ?? []);
				plugin.rootPath = join(this.pluginsBaseDir, plugin.id, "versions", plugin.activeVersion);
			}
			return registry;
		} catch {
			return {};
		}
	}

	write(registry: PluginRegistry): void {
		mkdirSync(dirname(this.path), { recursive: true });
		// rootPath 每次 read() 均由 pluginsBaseDir 实时派生，落盘时移除以避免残留旧绝对路径。
		const sanitized: Record<string, Omit<InstalledPlugin, "rootPath">> = {};
		for (const [id, plugin] of Object.entries(registry)) {
			const { rootPath: _ignored, ...rest } = plugin;
			sanitized[id] = rest;
		}
		writeFileSync(this.path, JSON.stringify(sanitized, null, 2), "utf-8");
	}
}

export class SystemPluginPreferenceStore {
	constructor(private readonly path: string) {}

	read(): SystemPluginPreferences {
		if (!existsSync(this.path)) return {};
		try {
			return JSON.parse(readFileSync(this.path, "utf-8")) as SystemPluginPreferences;
		} catch {
			return {};
		}
	}

	write(preferences: SystemPluginPreferences): void {
		mkdirSync(dirname(this.path), { recursive: true });
		writeFileSync(this.path, JSON.stringify(preferences, null, 2), "utf-8");
	}
}
