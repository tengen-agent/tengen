import { BuiltinBrowserHost, type BuiltinBrowserHostOptions } from "./browser-host.js";
import { BuiltinBrowserPane } from "./browser-pane.js";

let sharedHost: BuiltinBrowserHost | null = null;
let configuredOptions: BuiltinBrowserHostOptions | undefined;

export interface ConfigureBuiltinBrowserHostInput {
	initialTheme?: "light" | "dark";
	getZoomFactor?: () => number;
	openExternal?: (url: string) => Promise<void> | undefined;
}

/**
 * 由 Electron 窗口宿主启动时注入平台依赖（缩放比例、主题、外链打开策略）。
 * 保持模块顶层零 Electron 值导入，以便无头 Node 测试可安全装配 Runtime Composition。
 */
export function configureBuiltinBrowserHost(input: ConfigureBuiltinBrowserHostInput): BuiltinBrowserHost {
	configuredOptions = {
		initialTheme: input.initialTheme,
		getZoomFactor: input.getZoomFactor,
		createPane: ({ backingHost, initialTheme, onState, onOpenNewTab }) =>
			new BuiltinBrowserPane({
				backingHost,
				initialTheme,
				onState,
				onOpenNewTab,
				openExternal: input.openExternal,
			}),
	};
	if (sharedHost) {
		if (input.initialTheme) sharedHost.setTheme(input.initialTheme);
		return sharedHost;
	}
	sharedHost = new BuiltinBrowserHost(configuredOptions);
	return sharedHost;
}

export function getBuiltinBrowserHost(): BuiltinBrowserHost {
	sharedHost ??= new BuiltinBrowserHost(configuredOptions);
	return sharedHost;
}

export function peekBuiltinBrowserHost(): BuiltinBrowserHost | null {
	return sharedHost;
}

export function disposeBuiltinBrowserHost(): void {
	sharedHost?.dispose();
	sharedHost = null;
}

export {
	BUILTIN_BROWSER_TOOL_NAME,
	BuiltinBrowserToolInputSchema,
	createBuiltinBrowserAgentTool,
	createBuiltinBrowserAgentToolSource,
} from "./agent-tool.js";
export { BrowserBackingHost } from "./backing-host.js";
export {
	type BrowserConsoleMessage,
	type BrowserSnapshotResult,
	BUILTIN_BROWSER_CDP_ALLOWLIST,
	BUILTIN_BROWSER_CDP_PROTOCOL,
	BuiltinBrowserCdp,
	flattenAxTree,
	isAllowedCdpMethod,
} from "./browser-cdp.js";
export { BuiltinBrowserHost, type BuiltinBrowserHostOptions } from "./browser-host.js";
export { BUILTIN_BROWSER_PARTITION, BuiltinBrowserPane, type PaneStateSnapshot } from "./browser-pane.js";
export {
	clampGuestBounds,
	extractOrigin,
	isAllowedHttpUrl,
	normalizeHttpUrl,
	parseAllowedExternalUrl,
	resolveBrowserLocalFile,
	resolveNavigationTarget,
	resolveWorkspaceLocalFile,
	scaleGuestRect,
} from "./url-policy.js";
