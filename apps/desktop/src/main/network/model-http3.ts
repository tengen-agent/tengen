/**
 * 模型请求是否允许走 HTTP/3（QUIC）。
 *
 * 主进程与 agent-rpc 子进程都把 `globalThis.fetch` 换成了 `electron.net.fetch`
 * （见 diagnostics.ts），模型请求因此走 Chromium 网络栈；服务端一旦通告
 * `Alt-Svc: h3`，后续请求就会升级到 QUIC。UDP 不稳的网络或 VPN 下，流式回复会在
 * 中途以 `net::ERR_QUIC_PROTOCOL_ERROR` 断掉，而且已经开始的流无法回退到 TCP。
 *
 * Electron 没有按请求或按 session 关闭 QUIC 的接口，唯一可靠的杠杆是 ready 之前
 * 追加的 Chromium 开关 `disable-quic`。它作用于整个进程的网络服务，所以改了偏好
 * 要重启才生效，应用内其他网络请求也会一起回到 HTTP/2。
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
