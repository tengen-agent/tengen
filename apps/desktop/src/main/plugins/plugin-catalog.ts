import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { getTengenHomePath } from "@tengen/action-rpc";
import {
	parsePluginCommandNames as parseCommands,
	parsePluginManifest as parseManifest,
	validatePluginId,
} from "@tengen-agent/plugin-sdk/manifest";
import { app, webContents } from "electron";
import type {
	InstalledPlugin,
	PluginInstallOptions,
	PluginPermission,
	PluginsChangedEvent,
} from "../../preload/api-types/plugins.js";
import { PLUGIN_CONTRIBUTION_CHANNELS } from "../../shared/plugin-ipc.js";
import { recordAbilityInstall, removeAbilityLedgerEntry } from "../abilities/ability-ledger.js";
import { logAbilityRuntimeLoaded } from "../abilities/ability-lifecycle-log.js";
import { getDesktopCredentialVault } from "../credentials/desktop-credential-vault.js";
import { getAppLogger } from "../logger.js";
import { verifySha256 } from "../utils/integrity.js";
import { DesktopPluginAgentHandlerRegistry } from "./coding-agent-handler-registry.js";
import { desktopPluginHookRegistry } from "./coding-agent-hook-registry.js";
import { PluginAgentContributionService } from "./plugin-agent-contribution-service.js";
import { PLUGIN_API_VERSION } from "./plugin-api-version.js";
import { PluginDevLinkService } from "./plugin-dev-link-service.js";
import { applyFirstInstallGrants, assertPluginInstallIdentity } from "./plugin-install-options.js";
import {
	copyPluginPackage,
	createInstalledPluginFromManifest,
	extractPluginArchive,
	findPluginManifest,
	installedPluginResourceUrl,
	projectPluginVersion,
	readPluginLocales,
	TENGEN_PLUGIN_PACKAGE_EXTENSION,
	validatePluginPackageResources,
} from "./plugin-package.js";
import {
	effectivePluginPermissions,
	grantDeclaredPluginCommands,
	unauthorizedAgentHandlers,
} from "./plugin-permission-policy.js";
import { PluginRegistryStore, SystemPluginPreferenceStore } from "./plugin-registry-store.js";
import { PluginSecretsStore } from "./plugin-secrets-store.js";
import { SystemPluginCatalog } from "./plugin-system-catalog.js";

export { PLUGIN_API_VERSION } from "./plugin-api-version.js";
export const CORE_ACTION_PLUGIN_ID = "tengen-actions";

const REQUIRED_SYSTEM_PLUGIN_IDS = new Set<string>([CORE_ACTION_PLUGIN_ID]);
const pluginsBaseDir = join(getTengenHomePath(), "plugins");
const manifestPath = join(getTengenHomePath(), "plugins-manifest.json");
const tmpBaseDir = join(getTengenHomePath(), "tmp", "plugins");
const MAX_LOCAL_PLUGIN_PACKAGE_BYTES = 512 * 1024 * 1024;
// 系统插件的用户态偏好（目前仅停用开关），与用户插件注册表分离（ADR-0024）。
const systemPrefsPath = join(getTengenHomePath(), "system-plugin-prefs.json");
const pluginLog = getAppLogger("plugin");
const pluginRegistry = new PluginRegistryStore(manifestPath, pluginsBaseDir, pluginLog);
const systemPluginPreferences = new SystemPluginPreferenceStore(systemPrefsPath);

export const pluginAgentContributionService = new PluginAgentContributionService({
	listPlugins,
	isDevLinked: (id) => pluginDevLinkService.has(id),
	resolveFilePath: resolvePluginFilePath,
	logger: pluginLog,
	hooks: desktopPluginHookRegistry,
	handlers: new DesktopPluginAgentHandlerRegistry(),
	onRuntimeLoaded: (plugin, activationId) =>
		logAbilityRuntimeLoaded({
			abilityType: "plugin",
			abilityId: plugin.id,
			version: plugin.activeVersion,
			source: plugin.source,
			activationId,
		}),
});
export const pluginSystemCatalog = new SystemPluginCatalog({
	baseDir: systemPluginsBaseDir,
	preferences: systemPluginPreferences,
	requiredPluginIds: REQUIRED_SYSTEM_PLUGIN_IDS,
	hostApiVersion: PLUGIN_API_VERSION,
	isPackaged: app.isPackaged,
	registerModeGate: (id) => pluginAgentContributionService.registerModeGate(id),
	logger: pluginLog,
});
export const pluginDevLinkService = new PluginDevLinkService({
	getBasePlugin: (id) => pluginSystemCatalog.list().find((plugin) => plugin.id === id) ?? pluginRegistry.read()[id],
	broadcast: broadcastPluginsChanged,
	hostApiVersion: PLUGIN_API_VERSION,
	logger: pluginLog,
});

export type { SetPluginDevLinkOptions } from "./plugin-dev-link-service.js";

/**
 * Tell every renderer to re-list and re-load plugins (MF remotes + activity tabs).
 * Without this, install/enable via Action or CLI leaves the UI on the pre-install set.
 */
/**
 * 主进程内部的插件变更订阅。
 *
 * broadcastPluginsChanged 原本只往渲染进程发 IPC，但主进程自己也有需要跟着重算的东西
 * （如插件贡献的 Agent blueprint）。让它们订阅而不是在这里反向 import，插件目录才不会
 * 被拽着依赖上层业务。
 */
const pluginsChangedListeners = new Set<() => void>();

export function onPluginsChanged(listener: () => void): () => void {
	pluginsChangedListeners.add(listener);
	return () => pluginsChangedListeners.delete(listener);
}

// 仅限在途调用。先收窄再广播，避免订阅者同步重新授权时跳过中间的撤权。
const inFlightEffects = new Set<Pick<InstalledPlugin, "id" | "permissions" | "grantedPermissions">>();

export function capturePluginEffectPermissions(pluginId: string) {
	const plugin = listPlugins().find((candidate) => candidate.id === pluginId);
	if (!plugin) throw new Error(`Plugin not found: ${pluginId}`);
	const captured = {
		id: pluginId,
		permissions: [...plugin.permissions],
		grantedPermissions: plugin.grantedPermissions.filter((p) => plugin.permissions.includes(p)),
	};
	inFlightEffects.add(captured);
	return { plugin: captured, release: () => inFlightEffects.delete(captured) };
}

export function broadcastPluginsChanged(event?: PluginsChangedEvent): void {
	if (inFlightEffects.size) {
		const current = new Map(listPlugins().map((plugin) => [plugin.id, plugin]));
		for (const captured of inFlightEffects) {
			const plugin = current.get(captured.id);
			captured.grantedPermissions = captured.grantedPermissions.filter(
				(p) => plugin?.permissions.includes(p) && plugin.grantedPermissions.includes(p),
			);
		}
	}
	for (const listener of pluginsChangedListeners) {
		try {
			listener();
		} catch {
			// 一个订阅者出错不该拦住其余订阅者和渲染进程的广播。
		}
	}
	for (const contents of webContents.getAllWebContents()) {
		if (contents.isDestroyed()) continue;
		try {
			contents.send(PLUGIN_CONTRIBUTION_CHANNELS.PLUGINS_CHANGED, event);
		} catch {
			// ignore gone frames
		}
	}
}

function broadcastPluginChanged(pluginId: string): void {
	broadcastPluginsChanged({ pluginIds: [pluginId] });
}

// =============================================================================
// 系统插件（ADR-0024）—— 随 App 发布、用户不可删改，源在 packages/plugins/presets
// =============================================================================

/** 系统插件只读根目录：打包后在 Resources，dev 下读取 zip 解压后的 staging。 */
function systemPluginsBaseDir(): string {
	return app.isPackaged
		? join(process.resourcesPath, "system-plugins")
		: join(process.cwd(), ".artifacts", "system-plugins");
}

function computePluginRootPath(pluginId: string, source: InstalledPlugin["source"], activeVersion: string): string {
	if (source === "system") return pluginSystemCatalog.rootPath(pluginId);
	return join(pluginsBaseDir, pluginId, "versions", activeVersion);
}

/** 扫描系统插件根目录，合成只读记录并缓存 id 集合（供解析器与冲突门控用）。 */
export function discoverSystemPlugins(force = false): InstalledPlugin[] {
	return pluginSystemCatalog.list(force);
}

export function isSystemPluginId(id: string): boolean {
	return pluginSystemCatalog.has(id);
}

export function getPluginsBaseDir(): string {
	return pluginsBaseDir;
}

// =============================================================================
// 插件密钥 —— 只走凭据库，普通配置由插件自己用 ctx.storage 持久化（ADR-0105）。
// =============================================================================

const pluginSecretsStore = new PluginSecretsStore(getDesktopCredentialVault());

export function getPluginSecret(pluginId: string, key: string): string | undefined {
	validatePluginId(pluginId);
	return pluginSecretsStore.get(pluginId, key);
}

export function hasPluginSecret(pluginId: string, key: string): boolean {
	validatePluginId(pluginId);
	return pluginSecretsStore.has(pluginId, key);
}

export function listPluginSecretKeys(pluginId: string): string[] {
	validatePluginId(pluginId);
	return pluginSecretsStore.keys(pluginId);
}

export function setPluginSecret(pluginId: string, key: string, value: string): void {
	validatePluginId(pluginId);
	pluginSecretsStore.set(pluginId, key, value);
}

export function deletePluginSecret(pluginId: string, key: string): void {
	validatePluginId(pluginId);
	pluginSecretsStore.delete(pluginId, key);
}

export function clearPluginSecrets(pluginId: string): void {
	validatePluginId(pluginId);
	pluginSecretsStore.clear(pluginId);
}

export function listPlugins(): InstalledPlugin[] {
	const system = discoverSystemPlugins();
	const reserved = new Set(system.map((plugin) => plugin.id));
	// id 冲突时系统插件遮蔽用户插件（ADR-0024）。
	const registryPlugins = Object.values(pluginRegistry.read());
	const userPlugins = registryPlugins
		.filter((plugin) => !reserved.has(plugin.id))
		.map((plugin) => pluginDevLinkService.apply(plugin));
	const persistedIds = new Set(registryPlugins.map((plugin) => plugin.id));
	const ephemeralPlugins = pluginDevLinkService
		.listEphemeral()
		.filter((plugin) => !reserved.has(plugin.id) && !persistedIds.has(plugin.id))
		.map((plugin) => pluginDevLinkService.apply(plugin));
	return [...system.map((plugin) => pluginDevLinkService.apply(plugin)), ...userPlugins, ...ephemeralPlugins].sort(
		(a, b) => a.name.localeCompare(b.name),
	);
}

function revokeRemovedHandlers(previous: PluginPermission[], plugin: InstalledPlugin): void {
	const denied = unauthorizedAgentHandlers(previous);
	const revoked = unauthorizedAgentHandlers(plugin.grantedPermissions).filter((kind) => !denied.includes(kind));
	if (revoked.length)
		pluginAgentContributionService.hardRevokeHandlers(plugin.id, "Plugin Agent permission was revoked", revoked);
}

// installedAt 在升级时沿用，时间戳也可能相同；同进程的每次安装替换都使用独立代次。
let installationSerial = 0;
const installationGenerations = new Map<string, number>();

/** 此时尚未读取清单，不能相信外部传入的 expectedId。只保留复核所需的原登记事实。 */
export function beginPluginInstall() {
	const serial = installationSerial;
	const baseline = new Map(
		Object.values(pluginRegistry.read()).map(({ id, installedAt, activeVersion, grantedPermissions }) => [
			id,
			{ installedAt, activeVersion, grantedPermissions },
		]),
	);
	return (bytes: ArrayBuffer | Buffer, options?: PluginInstallOptions) =>
		installCapturedArchive(bytes, options, baseline, serial);
}

export async function installPluginFromArchive(
	archiveBuffer: ArrayBuffer | Buffer,
	options?: PluginInstallOptions,
): Promise<InstalledPlugin> {
	return beginPluginInstall()(archiveBuffer, options);
}

async function installCapturedArchive(
	archiveBuffer: ArrayBuffer | Buffer,
	options: PluginInstallOptions | undefined,
	baseline: ReadonlyMap<string, Pick<InstalledPlugin, "installedAt" | "activeVersion" | "grantedPermissions">>,
	serial: number,
): Promise<InstalledPlugin> {
	const buffer = Buffer.isBuffer(archiveBuffer) ? archiveBuffer : Buffer.from(archiveBuffer);
	verifySha256(buffer, options?.expectedSha256, "插件安装包");
	const work = join(tmpBaseDir, `_install_${randomUUID()}`);
	const extractDir = join(work, "source");
	const staging = join(work, "staging");
	let retainWork = false;
	try {
		await extractPluginArchive(buffer, extractDir);
		const { manifest, sourceDir } = await findPluginManifest(extractDir);
		validatePluginPackageResources(sourceDir, manifest);
		assertPluginInstallIdentity(manifest, options);
		if (isSystemPluginId(manifest.id)) {
			throw new Error(`Cannot install over a system plugin: ${manifest.id}`);
		}
		// 旧安装不能在复核之前覆盖同名同版本的新包文件。复核至发布不再让出事件循环。
		await copyPluginPackage(sourceDir, staging, manifest.id, manifest.version);
		const current = pluginRegistry.read();
		const previous = current[manifest.id];
		const initial = baseline.get(manifest.id);
		if (
			(installationGenerations.get(manifest.id) ?? 0) > serial ||
			initial?.installedAt !== previous?.installedAt ||
			initial?.activeVersion !== previous?.activeVersion ||
			isSystemPluginId(manifest.id)
		) {
			throw new Error(`Plugin installation changed during copy: ${manifest.id}`);
		}
		if (options?.source !== undefined && !["archive", "remote", "npm"].includes(options.source)) {
			throw new Error("Invalid plugin installation source");
		}
		const target = join(pluginsBaseDir, manifest.id, "versions", manifest.version);
		const installed = createInstalledPluginFromManifest({
			manifest,
			options,
			previous,
			locales: readPluginLocales(sourceDir, pluginLog),
			hostApiVersion: PLUGIN_API_VERSION,
			rootPath: target,
			reloadToken: Date.now().toString(),
		});
		if (!previous) applyFirstInstallGrants(installed, options);
		else if (initial && options?.grantedPermissions) {
			installed.grantedPermissions = installed.grantedPermissions.filter(
				(permission) =>
					!initial.grantedPermissions.includes(permission) || previous.grantedPermissions.includes(permission),
			);
		}
		const staged = join(staging, manifest.id, "versions", manifest.version);
		const backup = join(work, "previous");
		mkdirSync(dirname(target), { recursive: true });
		const hadPrevious = existsSync(target);
		if (hadPrevious) renameSync(target, backup);
		let published = false;
		try {
			renameSync(staged, target);
			published = true;
			current[manifest.id] = installed;
			pluginRegistry.write(current);
		} catch (error) {
			try {
				// 未替入成功时目标可能属于其他写者，不得删除或挪走它。
				if (published) renameSync(target, staged);
				if (hadPrevious) renameSync(backup, target);
			} catch (rollback) {
				retainWork = true;
				throw new AggregateError(
					[error, rollback],
					`Plugin publication and rollback failed; retained: ${hadPrevious ? backup : work}`,
				);
			}
			throw error;
		}
		installationGenerations.set(manifest.id, ++installationSerial);
		if (manifest.contributionMode?.hardIsolation) pluginAgentContributionService.registerModeGate(manifest.id);
		if (previous) revokeRemovedHandlers(previous.grantedPermissions, installed);
		// 能力安装台账（ADR-0049）：记生效中的版本；安装即生效，装完就是新版本。
		recordAbilityInstall("plugin", installed.id, installed.activeVersion);
		broadcastPluginChanged(installed.id);
		return installed;
	} finally {
		if (!retainWork)
			await rm(work, { recursive: true, force: true }).catch((error) =>
				pluginLog.warn("Plugin staging cleanup failed", error),
			);
	}
}

export async function installPluginFromUrl(url: string, options?: PluginInstallOptions): Promise<InstalledPlugin> {
	const parsed = new URL(url);
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
		throw new Error("Plugin URL must use http or https");
	}
	const install = beginPluginInstall();
	const response = await fetch(parsed);
	if (!response.ok) {
		throw new Error(`Failed to download plugin: ${response.status}`);
	}
	const buffer = Buffer.from(await response.arrayBuffer());
	return install(buffer, { ...options, source: "remote" });
}

/** Install from a local Tengen package path; legacy .zip remains importable. */
export async function installPluginFromPath(
	filePath: string,
	options?: PluginInstallOptions,
): Promise<InstalledPlugin> {
	const install = beginPluginInstall();
	const buffer = await readPluginPackageFromPath(filePath);
	return install(buffer, { ...options, source: options?.source ?? "archive" });
}

export async function readPluginPackageFromPath(filePath: string): Promise<Buffer> {
	if (typeof filePath !== "string" || filePath.trim().length === 0) {
		throw new Error("Plugin path is required");
	}
	const resolved = isAbsolute(filePath) ? filePath : resolve(filePath);
	if (!existsSync(resolved)) {
		throw new Error(`Plugin archive not found: ${resolved}`);
	}
	const lowerPath = resolved.toLowerCase();
	if (!lowerPath.endsWith(TENGEN_PLUGIN_PACKAGE_EXTENSION) && !lowerPath.endsWith(".zip")) {
		throw new Error(`Plugin path must be a ${TENGEN_PLUGIN_PACKAGE_EXTENSION} package or legacy .zip archive`);
	}
	const info = await stat(resolved);
	if (!info.isFile() || info.size > MAX_LOCAL_PLUGIN_PACKAGE_BYTES) {
		throw new Error("Plugin package is not a regular file or exceeds the 512 MB limit");
	}
	return readFile(resolved);
}

export function uninstallPlugin(id: string): void {
	validatePluginId(id);
	if (isSystemPluginId(id)) throw new Error(`Cannot uninstall a system plugin: ${id}`);
	// 卸载即断开 dev 链接（watcher/子进程由 ipc 层的 dev-watch 管理器同步停掉）。
	pluginDevLinkService.clear(id, false);
	const registry = pluginRegistry.read();
	const wasInstalled = Object.hasOwn(registry, id);
	delete registry[id];
	pluginRegistry.write(registry);
	if (wasInstalled) installationGenerations.set(id, ++installationSerial);
	removeAbilityLedgerEntry("plugin", id);
	rmSync(join(pluginsBaseDir, id), { recursive: true, force: true });
	broadcastPluginChanged(id);
}

export function setPluginEnabled(id: string, enabled: boolean): InstalledPlugin {
	validatePluginId(id);
	// 系统插件可停用但不可删改：偏好写进独立的 prefs 文件，本体不入注册表（ADR-0024）。
	if (isSystemPluginId(id)) {
		const refreshed = pluginSystemCatalog.setEnabled(id, enabled);
		broadcastPluginChanged(id);
		return refreshed;
	}
	const registry = pluginRegistry.read();
	const plugin = registry[id];
	if (!plugin) throw new Error(`Plugin not found: ${id}`);
	plugin.enabled = enabled;
	plugin.updatedAt = new Date().toISOString();
	pluginRegistry.write(registry);
	broadcastPluginChanged(id);
	return plugin;
}

export function grantPluginPermissions(id: string, permissions: PluginPermission[]): InstalledPlugin {
	validatePluginId(id);
	if (isSystemPluginId(id)) throw new Error(`System plugin permissions are managed automatically: ${id}`);
	const registry = pluginRegistry.read();
	const plugin = registry[id];
	if (!plugin) throw new Error(`Plugin not found: ${id}`);
	const allowed = new Set(effectivePluginPermissions(plugin.permissions));
	plugin.grantedPermissions = Array.from(
		new Set([...plugin.grantedPermissions, ...permissions.filter((p) => allowed.has(p))]),
	);
	plugin.updatedAt = new Date().toISOString();
	pluginRegistry.write(registry);
	broadcastPluginChanged(id);
	return plugin;
}

export function revokePluginPermissions(id: string, permissions: PluginPermission[]): InstalledPlugin {
	validatePluginId(id);
	if (isSystemPluginId(id)) throw new Error(`System plugin permissions are managed automatically: ${id}`);
	const registry = pluginRegistry.read();
	const plugin = registry[id];
	if (!plugin) throw new Error(`Plugin not found: ${id}`);
	const revoked = new Set(permissions);
	plugin.grantedPermissions = plugin.grantedPermissions.filter((permission) => !revoked.has(permission));
	plugin.updatedAt = new Date().toISOString();
	pluginRegistry.write(registry);
	broadcastPluginChanged(id);
	return plugin;
}

/**
 * Enable declared command names. User plugins update the registry's
 * grantedCommandNames; system plugins clear those names from the prefs'
 * disabledCommands list (declared commands are auto-granted).
 */
export function grantPluginCommands(id: string, names: string[]): InstalledPlugin {
	validatePluginId(id);
	if (isSystemPluginId(id)) {
		const plugin = pluginSystemCatalog.grantCommands(id, names);
		broadcastPluginChanged(id);
		return plugin;
	}
	const requested = parseCommands(names);
	const registry = pluginRegistry.read();
	const plugin = registry[id];
	if (!plugin) throw new Error(`Plugin not found: ${id}`);
	plugin.grantedCommandNames = grantDeclaredPluginCommands(
		plugin.grantedCommandNames,
		requested,
		plugin.declaredCommands,
	);
	plugin.updatedAt = new Date().toISOString();
	pluginRegistry.write(registry);
	broadcastPluginChanged(id);
	return plugin;
}

/** Disable declared command names. Inverse of {@link grantPluginCommands}. */
export function revokePluginCommands(id: string, names: string[]): InstalledPlugin {
	validatePluginId(id);
	const requested = parseCommands(names);
	if (isSystemPluginId(id)) {
		const plugin = pluginSystemCatalog.revokeCommands(id, names);
		broadcastPluginChanged(id);
		return plugin;
	}
	const registry = pluginRegistry.read();
	const plugin = registry[id];
	if (!plugin) throw new Error(`Plugin not found: ${id}`);
	const revoked = new Set(requested);
	plugin.grantedCommandNames = plugin.grantedCommandNames.filter((name) => !revoked.has(name));
	plugin.updatedAt = new Date().toISOString();
	pluginRegistry.write(registry);
	broadcastPluginChanged(id);
	return plugin;
}

/** 一次写入首装配置，避免权限/命令/启用各自产生重载与变更广播。 */
export function applyPluginSetup(
	id: string,
	input: { enabled: boolean; grantedPermissions: PluginPermission[]; grantedCommands: string[] },
): InstalledPlugin {
	validatePluginId(id);
	if (isSystemPluginId(id)) throw new Error(`System plugin setup is managed automatically: ${id}`);
	const registry = pluginRegistry.read();
	const plugin = registry[id];
	if (!plugin) throw new Error(`Plugin not found: ${id}`);
	const allowedPermissions = new Set(effectivePluginPermissions(plugin.permissions));
	plugin.grantedPermissions = Array.from(
		new Set(input.grantedPermissions.filter((permission) => allowedPermissions.has(permission))),
	);
	plugin.grantedCommandNames = grantDeclaredPluginCommands(
		[],
		parseCommands(input.grantedCommands),
		plugin.declaredCommands,
	);
	plugin.enabled = input.enabled;
	plugin.updatedAt = new Date().toISOString();
	pluginRegistry.write(registry);
	broadcastPluginChanged(id);
	return plugin;
}

export function reloadPlugin(id: string): InstalledPlugin {
	validatePluginId(id);
	// 系统插件版本随 App，无 pending 更新流（ADR-0024）。
	if (isSystemPluginId(id)) {
		const refreshed = discoverSystemPlugins(true).find((plugin) => plugin.id === id);
		if (!refreshed) throw new Error(`Plugin not found: ${id}`);
		if (pluginDevLinkService.has(id)) return pluginDevLinkService.refresh(id);
		broadcastPluginChanged(id);
		return refreshed;
	}
	const registry = pluginRegistry.read();
	const plugin = registry[id];
	if (!plugin) throw new Error(`Plugin not found: ${id}`);
	// pendingVersion 是旧版本宿主留下的「装了但没生效」状态；安装已经不再产生它，这里顺手收敛。
	plugin.activeVersion = plugin.pendingVersion ?? plugin.version;
	plugin.pendingVersion = undefined;
	plugin.availableVersion = undefined;
	const versionDir = join(pluginsBaseDir, plugin.id, "versions", plugin.activeVersion);
	const manifestFile = join(versionDir, "plugin.json");
	const manifest = parseManifest(JSON.parse(readFileSync(manifestFile, "utf-8")));
	const reloadToken = Date.now().toString();
	Object.assign(
		plugin,
		projectPluginVersion({
			manifest,
			locales: readPluginLocales(versionDir, pluginLog),
			toResourceUrl: (path) => installedPluginResourceUrl(plugin.id, plugin.activeVersion, path, reloadToken),
		}),
	);
	// 授权集合裁剪到新声明内（避免授权指向已移除的命令、或新增命令因 declaredCommands 陈旧而永远无法授权）。
	const previousPermissions = plugin.grantedPermissions;
	plugin.grantedPermissions = effectivePluginPermissions(plugin.grantedPermissions).filter((permission) =>
		plugin.permissions.includes(permission),
	);
	plugin.grantedCommandNames = (plugin.grantedCommandNames ?? []).filter((name) =>
		plugin.declaredCommands.includes(name),
	);
	plugin.rootPath = computePluginRootPath(plugin.id, plugin.source, plugin.activeVersion);
	plugin.updatedAt = new Date().toISOString();
	pluginRegistry.write(registry);
	revokeRemovedHandlers(previousPermissions, plugin);
	// 台账（ADR-0049）跟着改写为实际生效的版本。
	recordAbilityInstall("plugin", plugin.id, plugin.activeVersion);
	// dev 链接期间：注册表照常收敛到实际版本（否则「应用到 Tengen」的新版本会被吞掉，
	// 关热更新后回落旧版本），但返回值与广播叠加 dev 快照（资源仍从工程加载）。
	if (pluginDevLinkService.has(id)) {
		return pluginDevLinkService.refresh(id);
	}
	broadcastPluginChanged(id);
	return plugin;
}

export function resolvePluginFilePath(pluginId: string, relativePath: string): string {
	validatePluginId(pluginId);
	// dev 链接优先：协议请求直接映射到开发工程目录（越界检查同样生效）。
	const devProjectDir = pluginDevLinkService.getProjectDir(pluginId);
	const stableRoot = isSystemPluginId(pluginId)
		? pluginSystemCatalog.rootPath(pluginId)
		: resolve(pluginsBaseDir, pluginId);
	const root = devProjectDir ?? stableRoot;
	const target = resolve(root, relativePath);
	if (target !== root && !target.startsWith(`${root}\\`) && !target.startsWith(`${root}/`)) {
		throw new Error("Plugin file path escapes plugin directory");
	}
	return target;
}
