import { type CustomScheme, protocol } from "electron";
import { APP_ASSET_PROTOCOL_SCHEME } from "../../shared/app-asset-protocol.js";
import { FILE_PROTOCOL_SCHEME } from "../../shared/file-protocol.js";

/**
 * 所有自定义协议的特权声明统一收敛于此（零业务 store 依赖），供 entry.ts 在
 * 首次 await 之前同步调用 `protocol.registerSchemesAsPrivileged`。
 *
 * Electron 强制要求 `registerSchemesAsPrivileged` 必须在 `app` 进入 ready 之前
 * 且整个进程仅调用一次；若放到动态 `await import("./main.js")` 之后，Chromium 可能
 * 已在异步加载期间完成 ready 初始化，导致打包版启动立即抛出致命错误并退出。
 */
export const MEDIA_PROTOCOL_SCHEME = "tengen-media";

export const PLUGIN_PROTOCOL_PRIVILEGES: CustomScheme[] = [
	{
		scheme: "tengen-plugin",
		privileges: {
			standard: true,
			secure: true,
			supportFetchAPI: true,
			corsEnabled: true,
		},
	},
	{
		scheme: "tengen-host",
		privileges: {
			standard: true,
			secure: true,
			supportFetchAPI: true,
			corsEnabled: true,
		},
	},
];

export const THEME_PROTOCOL_PRIVILEGE: CustomScheme = {
	scheme: "tengen-theme",
	privileges: {
		standard: true,
		secure: true,
		supportFetchAPI: true,
		corsEnabled: true,
	},
};

export const MEDIA_PROTOCOL_PRIVILEGE: CustomScheme = {
	scheme: MEDIA_PROTOCOL_SCHEME,
	privileges: {
		standard: true,
		secure: true,
		supportFetchAPI: true,
		stream: true,
		corsEnabled: true,
	},
};

export const FILE_PROTOCOL_PRIVILEGE: CustomScheme = {
	scheme: FILE_PROTOCOL_SCHEME,
	privileges: {
		standard: true,
		secure: true,
		supportFetchAPI: true,
		stream: true,
		corsEnabled: true,
	},
};

export const APP_ASSET_PROTOCOL_PRIVILEGE: CustomScheme = {
	scheme: APP_ASSET_PROTOCOL_SCHEME,
	privileges: {
		standard: true,
		secure: true,
		supportFetchAPI: true,
		corsEnabled: true,
	},
};

export const DESKTOP_PRIVILEGED_SCHEMES: readonly CustomScheme[] = [
	...PLUGIN_PROTOCOL_PRIVILEGES,
	THEME_PROTOCOL_PRIVILEGE,
	MEDIA_PROTOCOL_PRIVILEGE,
	FILE_PROTOCOL_PRIVILEGE,
	APP_ASSET_PROTOCOL_PRIVILEGE,
];

let schemesRegistered = false;

/**
 * 幂等注册桌面端全部自定义特权协议。
 * - 正常打包/开发入口由 `entry.ts` 在首个 `await` 之前同步调用；
 * - 若 `main.ts` 被单独启动（如 `bun run start`），也可安全补调而不重复注册。
 */
export function registerDesktopPrivilegedSchemes(
	targetProtocol: Pick<typeof protocol, "registerSchemesAsPrivileged"> = protocol,
): boolean {
	if (schemesRegistered) return false;
	targetProtocol.registerSchemesAsPrivileged([...DESKTOP_PRIVILEGED_SCHEMES]);
	schemesRegistered = true;
	return true;
}

export function resetPrivilegedSchemesRegistrationForTest(): void {
	schemesRegistered = false;
}
