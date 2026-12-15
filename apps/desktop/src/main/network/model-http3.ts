/**
 * 保留历史 modelHttp3 偏好，控制整个 Chromium 进程的 HTTP/3（QUIC）。
 * 影响内置浏览器和 macOS 局域网兼容请求，不改变 Node 模型传输。
 * Electron 不能按请求或 session 关闭 QUIC，只能在 ready 前追加 disable-quic，
 * 因此修改偏好需要重启。
 */

import type { CommandLine } from "electron";
import type { ModelHttp3Settings } from "../../shared/model-http3.js";
import { readConfigSync, readDesktopConfig, updateDesktopConfig } from "../config/desktop-config-store.js";

export const DISABLE_QUIC_SWITCH = "disable-quic";

/** 本次启动实际生效的状态；未经 {@link configureModelHttp3} 时视为与偏好一致。 */
let enabledAtLaunch: boolean | undefined;

export function normalizeModelHttp3(value: unknown): boolean {
	return value === true;
}

/** 必须在 app ready 之前调用：网络服务启动时才读取这些开关。 */
export function configureModelHttp3(
	commandLine: Pick<CommandLine, "appendSwitch" | "hasSwitch">,
	preference: unknown,
): void {
	if (!normalizeModelHttp3(preference) && !commandLine.hasSwitch(DISABLE_QUIC_SWITCH)) {
		commandLine.appendSwitch(DISABLE_QUIC_SWITCH);
	}
	// 用户自己在命令行带了 --disable-quic 时，开关打开也不会生效，按实际状态记。
	enabledAtLaunch = !commandLine.hasSwitch(DISABLE_QUIC_SWITCH);
}

/** 启动入口：读已保存的偏好并配置 Chromium 开关。 */
export function applyModelHttp3Preference(commandLine: Pick<CommandLine, "appendSwitch" | "hasSwitch">): void {
	configureModelHttp3(commandLine, readConfigSync().modelHttp3);
}

function toSettings(enabled: boolean): ModelHttp3Settings {
	return { enabled, restartRequired: enabledAtLaunch !== undefined && enabledAtLaunch !== enabled };
}

export async function getModelHttp3Settings(): Promise<ModelHttp3Settings> {
	return toSettings(normalizeModelHttp3((await readDesktopConfig()).modelHttp3));
}

export async function setModelHttp3(value: unknown): Promise<ModelHttp3Settings> {
	if (typeof value !== "boolean") throw new Error(`Invalid HTTP/3 preference: ${String(value)}`);
	const saved = await updateDesktopConfig((config) =>
		normalizeModelHttp3(config.modelHttp3) === value ? config : { ...config, modelHttp3: value },
	);
	return toSettings(normalizeModelHttp3(saved.modelHttp3));
}
