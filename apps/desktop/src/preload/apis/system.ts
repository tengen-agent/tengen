import type { IpcRenderer, IpcRendererEvent, WebUtils } from "electron";
import { PERSIST_IMAGE_FILES_CHANNEL, PERSIST_PASTED_TEXT_CHANNEL } from "../../shared/image-cache.js";
import { PROJECTS_CHANNELS } from "../../shared/projects-ipc.js";
import type { DesktopApi } from "../api.js";
import type { DesktopThemeChangeRequest } from "../api-types/theme.js";
import { FS_READ_TEXT_PREVIEW_CHANNEL } from "../fs-types.js";
import { onIpcEvent, onIpcVoidEvent } from "./helper.js";

export function createSystemApi(
	ipc: IpcRenderer,
	webUtils: WebUtils,
): Pick<
	DesktopApi,
	| "dialog"
	| "theme"
	| "fs"
	| "skills"
	| "config"
	| "knowledge"
	| "models"
	| "mcp"
	| "media"
	| "runtimes"
	| "settings"
	| "shell"
	| "clipboard"
	| "window"
	| "updater"
	| "tray"
	| "debug"
	| "diagnostics"
	| "permissions"
> {
	return {
		dialog: {
			selectFolder: () => ipc.invoke("tengen:dialog:select-folder"),
			selectFolders: () => ipc.invoke("tengen:dialog:select-folders"),
			selectImages: () => ipc.invoke("tengen:dialog:select-images"),
			selectFiles: (defaultPath) => ipc.invoke("tengen:dialog:select-files", defaultPath),
			openFileContents: (options) => ipc.invoke("tengen:dialog:open-file-contents", options),
			saveHtml: (defaultFileName, content) => ipc.invoke("tengen:dialog:save-html", defaultFileName, content),
			saveData: (defaultFileName, content, encoding, options) =>
				ipc.invoke("tengen:dialog:save-data", defaultFileName, content, encoding, options),
			saveCopy: (sourcePath, options) => ipc.invoke("tengen:dialog:save-copy", sourcePath, options),
			persistImages: (sessionId, images) => ipc.invoke("tengen:dialog:persist-images", sessionId, images),
			persistImageFiles: async (sessionId, files) => {
				const images = await Promise.all(
					files.map(async (file) => {
						const path = webUtils.getPathForFile(file);
						return {
							id: crypto.randomUUID(),
							mimeType: file.type || "image/png",
							source: path
								? ({ kind: "file-path", path } as const)
								: ({ kind: "bytes", data: await file.arrayBuffer() } as const),
						};
					}),
				);
				return ipc.invoke(PERSIST_IMAGE_FILES_CHANNEL, sessionId, images);
			},
			persistPastedText: (sessionId, id, text) => ipc.invoke(PERSIST_PASTED_TEXT_CHANNEL, sessionId, id, text),
		},
		theme: {
			set: (mode) => ipc.invoke("tengen:theme:set", mode),
			getNative: () => ipc.invoke("tengen:theme:get-native"),
			onNativeChanged: (handler) => onIpcEvent(ipc, "tengen:theme:native-changed", handler),
			onModeRequested: (handler) => onIpcEvent(ipc, "tengen:theme:mode-requested", handler),
			onChangeRequested: (handler) => {
				const listener = (_event: IpcRendererEvent, data: unknown) => {
					const request = data as {
						requestId?: unknown;
						mode?: unknown;
						themeId?: unknown;
					};
					if (typeof request.requestId !== "string") return;
					const changeRequest: DesktopThemeChangeRequest = {};
					if (request.mode === "light" || request.mode === "dark" || request.mode === "auto") {
						changeRequest.mode = request.mode;
					}
					if (typeof request.themeId === "string") {
						changeRequest.themeId = request.themeId;
					}
					void Promise.resolve(handler(changeRequest)).then(
						(state) => ipc.send("tengen:theme:change-response", { requestId: request.requestId, state }),
						(error: unknown) =>
							ipc.send("tengen:theme:change-response", {
								requestId: request.requestId,
								error: error instanceof Error ? error.message : String(error),
							}),
					);
				};
				ipc.on("tengen:theme:change-requested", listener);
				return () => ipc.removeListener("tengen:theme:change-requested", listener);
			},
			onStateRequested: (handler) => {
				const listener = (_event: IpcRendererEvent, data: unknown) => {
					const request = data as { requestId?: unknown };
					if (typeof request.requestId !== "string") return;
					void Promise.resolve(handler()).then(
						(state) => ipc.send("tengen:theme:state-response", { requestId: request.requestId, state }),
						(error: unknown) =>
							ipc.send("tengen:theme:state-response", {
								requestId: request.requestId,
								error: error instanceof Error ? error.message : String(error),
							}),
					);
				};
				ipc.on("tengen:theme:state-requested", listener);
				return () => ipc.removeListener("tengen:theme:state-requested", listener);
			},
			onHelpRequested: (handler) => {
				const listener = (_event: IpcRendererEvent, data: unknown) => {
					const request = data as { requestId?: unknown };
					if (typeof request.requestId !== "string") return;
					void Promise.resolve(handler()).then(
						(help) => ipc.send("tengen:theme:help-response", { requestId: request.requestId, help }),
						(error: unknown) =>
							ipc.send("tengen:theme:help-response", {
								requestId: request.requestId,
								error: error instanceof Error ? error.message : String(error),
							}),
					);
				};
				ipc.on("tengen:theme:help-requested", listener);
				return () => ipc.removeListener("tengen:theme:help-requested", listener);
			},
		},
		fs: {
			readDir: (dirPath) => ipc.invoke("tengen:fs:read-dir", dirPath),
			readFile: (filePath) => ipc.invoke("tengen:fs:read-file", filePath),
			readTextPreviewFile: (filePath) => ipc.invoke(FS_READ_TEXT_PREVIEW_CHANNEL, filePath),
			readEditableTextFile: (filePath) => ipc.invoke("tengen:fs:read-editable-text", filePath),
			saveEditableTextFile: (filePath, content, options) =>
				ipc.invoke("tengen:fs:save-editable-text", filePath, content, options),
			writeFile: (filePath, content, encoding) =>
				ipc.invoke("tengen:fs:write-file", filePath, content, encoding ?? "utf8"),
			stat: (filePath) => ipc.invoke("tengen:fs:stat", filePath),
			rename: (oldPath, newPath) => ipc.invoke("tengen:fs:rename", oldPath, newPath),
			delete: (targetPath) => ipc.invoke("tengen:fs:delete", targetPath),
			move: (sourcePath, destDir) => ipc.invoke("tengen:fs:move", sourcePath, destDir),
			prepareDrop: (files, destinationDirectory) => {
				const sourcePaths = files.map((file) => webUtils.getPathForFile(file)).filter(Boolean);
				return ipc.invoke("tengen:file-transfer:prepare-drop", sourcePaths, destinationDirectory);
			},
			prepareTransfer: (sourcePaths, destinationDirectory) =>
				ipc.invoke("tengen:file-transfer:prepare-drop", [...sourcePaths], destinationDirectory),
			commitDrop: (planId, action, conflictPolicy) =>
				ipc.invoke("tengen:file-transfer:commit-drop", planId, action, conflictPolicy),
			cancelDrop: (planId) => ipc.invoke("tengen:file-transfer:cancel-drop", planId),
			startDrag: (paths) => ipc.send("tengen:file-transfer:start-drag", [...paths]),
			cacheDragIcon: (path, pngDataUrl) => ipc.send("tengen:file-transfer:cache-drag-icon", path, pngDataUrl),
			createEntry: (parentDirectory, name, kind) =>
				ipc.invoke("tengen:fs:create-entry", parentDirectory, name, kind),
			createDirectory: (dirPath) => ipc.invoke("tengen:fs:create-directory", dirPath),
			listSubDirs: (dirPath) => ipc.invoke("tengen:fs:list-sub-dirs", dirPath),
			listFilesRecursive: (rootPath, options) =>
				ipc.invoke(
					"tengen:fs:list-files-recursive",
					rootPath,
					options?.includeDirectories ? { includeDirectories: true } : undefined,
				),
			watchDir: (dirPath) => ipc.invoke("tengen:fs:watch-dir", dirPath),
			unwatchDir: (dirPath) => ipc.invoke("tengen:fs:unwatch-dir", dirPath),
			onDirChanged: (handler) => onIpcEvent(ipc, "tengen:fs:dir-changed", handler),
			pathForFile: (file) => webUtils.getPathForFile(file),
		},
		skills: {
			list: (cwd) => ipc.invoke("tengen:skills:list", cwd),
			listManageable: (cwd) => ipc.invoke("tengen:skills:list-manageable", cwd),
			setGlobalEnabled: (skillKey, enabled) => ipc.invoke("tengen:skills:set-global-enabled", skillKey, enabled),
			setProjectOverride: (cwd, skillKey, enabled) =>
				ipc.invoke("tengen:skills:set-project-override", cwd, skillKey, enabled),
			clearProjectOverride: (cwd, skillKey) => ipc.invoke("tengen:skills:clear-project-override", cwd, skillKey),
			installFromMarketSlug: (type, slug) => ipc.invoke("tengen:skills:install-from-market-slug", type, slug),
			importCustom: (archiveBuffer) => ipc.invoke("tengen:skills:import-custom", archiveBuffer),
			uninstall: (name, type) => ipc.invoke("tengen:skills:uninstall", name, type),
			toggle: (name) => ipc.invoke("tengen:skills:toggle", name),
			getMarketManifest: () => ipc.invoke("tengen:skills:get-market-manifest"),
			getSkillMdPath: (name, type, cwd) => ipc.invoke("tengen:skills:get-skill-md-path", name, type, cwd),
		},
		config: {
			get: () => ipc.invoke("tengen:config:get"),
			set: (config) => ipc.invoke("tengen:config:set", config),
			onShortcutsChanged: (handler) => onIpcEvent(ipc, "tengen:shortcuts:changed", handler),
			onProjectsChanged: (handler) => onIpcVoidEvent(ipc, PROJECTS_CHANNELS.CHANGED, handler),
		},
		knowledge: {
			scanNow: () => ipc.invoke("tengen:kb:scan-now"),
			retryFailed: () => ipc.invoke("tengen:kb:retry-failed"),
			reload: () => ipc.invoke("tengen:kb:reload"),
			list: () => ipc.invoke("tengen:kb:list"),
			listDir: (kbId, relPath) => ipc.invoke("tengen:kb:list-dir", kbId, relPath),
			fileStatuses: () => ipc.invoke("tengen:kb:statuses"),
			addFiles: (kbId, sourcePaths, move) => ipc.invoke("tengen:kb:add-files", kbId, sourcePaths, move),
			deleteEntry: (kbId, relPath) => ipc.invoke("tengen:kb:delete-entry", kbId, relPath),
			renameEntry: (kbId, relPath, newName) => ipc.invoke("tengen:kb:rename-entry", kbId, relPath, newName),
			create: (name) => ipc.invoke("tengen:kb:create", name),
			delete: (name) => ipc.invoke("tengen:kb:delete", name),
			rename: (oldName, newName) => ipc.invoke("tengen:kb:rename", oldName, newName),
			clearWiki: () => ipc.invoke("tengen:kb:clear-wiki"),
			clearRecords: () => ipc.invoke("tengen:kb:clear-records"),
			deleteWiki: (kbId, relPaths) => ipc.invoke("tengen:kb:delete-wiki", kbId, relPaths),
			isProcessing: () => ipc.invoke("tengen:kb:is-processing"),
			onProcessingChanged: (handler) => onIpcEvent(ipc, "tengen:kb:processing-changed", handler),
			onStatusesChanged: (handler) => onIpcEvent(ipc, "tengen:kb:statuses-changed", handler),
		},
		models: {
			get: () => ipc.invoke("tengen:models:get"),
			set: (config) => ipc.invoke("tengen:models:set", config),
			getDiagnostics: () => ipc.invoke("tengen:models:get-diagnostics"),
			copyApiKey: (providerId) => ipc.invoke("tengen:models:copy-api-key", providerId),
			listPresets: () => ipc.invoke("tengen:models:list-presets"),
			takeMagpieHandoverNotice: () => ipc.invoke("tengen:models:take-magpie-handover-notice"),
			refreshPresetModels: (providerId, apiKey, baseUrl) =>
				ipc.invoke("tengen:models:refresh-preset-models", providerId, apiKey, baseUrl),
			refreshPresetCatalog: () => ipc.invoke("tengen:models:refresh-preset-catalog"),
			onPresetsUpdated: (handler) => onIpcVoidEvent(ipc, "tengen:models:presets-updated", handler),
			probe: (ref) => ipc.invoke("tengen:models:probe", ref),
			fetchProviderModels: (providerName) => ipc.invoke("tengen:models:fetch-provider-models", providerName),
			lookupModelMetadata: (modelId) => ipc.invoke("tengen:models:lookup-model-metadata", modelId),
			onChanged: (handler) => onIpcEvent(ipc, "tengen:models:changed", handler),
		},
		mcp: {
			listTools: (serverName, cwd) => ipc.invoke("tengen:mcp:list-tools", serverName, cwd),
			listReferenceable: (cwd) => ipc.invoke("tengen:mcp:list-referenceable", cwd),
			get: () => ipc.invoke("tengen:mcp:get"),
			set: (config) => ipc.invoke("tengen:mcp:set", config),
			getProject: (cwd) => ipc.invoke("tengen:mcp:get-project", cwd),
			setProject: (cwd, config) => ipc.invoke("tengen:mcp:set-project", cwd, config),
			login: (serverName, options) => ipc.invoke("tengen:mcp:login", serverName, options),
			logout: (serverName) => ipc.invoke("tengen:mcp:logout", serverName),
			hasAuth: (serverName) => ipc.invoke("tengen:mcp:has-auth", serverName),
			authStatus: (serverNames) => ipc.invoke("tengen:mcp:auth-status", serverNames),
			getSetupLoginStatus: (serverName) => ipc.invoke("tengen:mcp:get-setup-login-status", serverName),
			startSetupLogin: (serverName, requestId) => ipc.invoke("tengen:mcp:start-setup-login", serverName, requestId),
			cancelSetupLogin: (requestId) => ipc.invoke("tengen:mcp:cancel-setup-login", requestId),
			clearSetupLogin: (serverName) => ipc.invoke("tengen:mcp:clear-setup-login", serverName),
		},
		media: {
			listProviders: () => ipc.invoke("tengen:media:list-providers"),
			getAudioMetadata: (filePath) => ipc.invoke("tengen:media:audio-metadata", filePath),
		},
		runtimes: {
			getStatus: () => ipc.invoke("tengen:runtimes:get-status"),
			reinstall: (type) => ipc.invoke("tengen:runtimes:reinstall", type),
			uninstall: (type) => ipc.invoke("tengen:runtimes:uninstall", type),
			cancelInstall: (type) => ipc.invoke("tengen:runtimes:cancel-install", type),
			redetect: () => ipc.invoke("tengen:runtimes:redetect"),
			installGit: () => ipc.invoke("tengen:runtimes:install-git"),
			listShellCandidates: () => ipc.invoke("tengen:runtimes:list-shell-candidates"),
			getShellPath: () => ipc.invoke("tengen:runtimes:get-shell-path"),
			setShellPath: (path) => ipc.invoke("tengen:runtimes:set-shell-path", path),
		},
		settings: {
			getModelTransport: () => ipc.invoke("tengen:settings:get-model-transport"),
			setModelTransport: (transport) => ipc.invoke("tengen:settings:set-model-transport", transport),
			getModelHttp3: () => ipc.invoke("tengen:settings:get-model-http3"),
			setModelHttp3: (enabled) => ipc.invoke("tengen:settings:set-model-http3", enabled),
		},
		shell: {
			showInFolder: (fullPath) => ipc.invoke("tengen:shell:show-in-folder", fullPath),
			showItemInFolder: (fullPath) => ipc.invoke("tengen:shell:show-item-in-folder", fullPath),
			openExternal: (url) => ipc.invoke("tengen:shell:open-external", url),
		},
		clipboard: {
			writeImage: (dataUrl) => ipc.invoke("tengen:clipboard:write-image", dataUrl),
			writeUserMessage: (request) => ipc.invoke("tengen:clipboard:write-user-message", request),
			pasteUserMessage: (sessionId) => ipc.invoke("tengen:clipboard:paste-user-message", sessionId),
		},
		window: {
			minimize: () => ipc.invoke("tengen:window:minimize"),
			maximize: () => ipc.invoke("tengen:window:maximize"),
			close: () => ipc.invoke("tengen:window:close"),
			isMaximized: () => ipc.invoke("tengen:window:is-maximized"),
			onMaximizedChanged: (handler) => onIpcEvent(ipc, "tengen:window:maximized-changed", handler),
			toggleAlwaysOnTop: () => ipc.invoke("tengen:window:toggle-always-on-top"),
			isAlwaysOnTop: () => ipc.invoke("tengen:window:is-always-on-top"),
			captureRegion: (rect, defaultFileName) => ipc.invoke("tengen:window:capture-region", rect, defaultFileName),
		},
		updater: {
			check: () => ipc.invoke("tengen:updater:check"),
			sync: () => ipc.invoke("tengen:updater:sync"),
			getState: () => ipc.invoke("tengen:updater:get-state"),
			getCurrentVersion: () => ipc.invoke("tengen:updater:get-current-version"),
			getCurrentReleaseNote: () => ipc.invoke("tengen:updater:get-current-release-note"),
			download: () => ipc.invoke("tengen:updater:download"),
			install: () => ipc.invoke("tengen:updater:install"),
			dismiss: () => ipc.invoke("tengen:updater:dismiss"),
			cancel: () => ipc.invoke("tengen:updater:cancel"),
			onStateChanged: (handler) => onIpcEvent(ipc, "tengen:updater:state", handler),
		},
		tray: {
			setQuitBehavior: (hideToTray) => ipc.invoke("tengen:tray:set-quit-behavior", hideToTray),
			getQuitBehavior: () => ipc.invoke("tengen:tray:get-quit-behavior"),
			setTooltip: (text) => ipc.invoke("tengen:tray:set-tooltip", text),
		},
		debug: {
			parseToolCalls: (sessionPath) => ipc.invoke("tengen:debug:parse-tool-calls", sessionPath),
			listRequestFiles: (projectName, sessionId) =>
				ipc.invoke("tengen:debug:list-request-files", projectName, sessionId),
			clearDebugDir: () => ipc.invoke("tengen:debug:clear-debug-dir"),
		},
		diagnostics: {
			exportDiagnosticsPackage: (options) => ipc.invoke("tengen:diagnostics:export", options),
			getLogDir: () => ipc.invoke("tengen:diagnostics:get-log-dir"),
		},
		permissions: {
			checkAll: () => ipc.invoke("tengen:permissions:check-all"),
			openPane: (kind) => ipc.invoke("tengen:permissions:open-pane", kind),
		},
	};
}
