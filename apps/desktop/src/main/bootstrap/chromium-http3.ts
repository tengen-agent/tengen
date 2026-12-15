import { readFileSync } from "node:fs";
import type { CommandLine } from "electron";
import { chromiumHttp3Enabled, desktopConfigPath } from "../config/desktop/preferences.js";

const DISABLE_QUIC = "disable-quic";
let launch: { enabledAtLaunch: boolean; disabledByCommandLine: boolean } | undefined;

function readPreference(home: string): boolean {
	try {
		return chromiumHttp3Enabled(JSON.parse(readFileSync(desktopConfigPath(home), "utf8")));
	} catch {
		// 首次启动或配置不可读时禁用 QUIC，绝不在 pre-ready 阶段覆盖磁盘内容。
		return false;
	}
}

export function configureChromiumHttp3(
	commandLine: Pick<CommandLine, "appendSwitch" | "hasSwitch">,
	home: string,
	isCliMode: boolean,
): void {
	if (launch) return;
	const disabledByCommandLine = commandLine.hasSwitch(DISABLE_QUIC);
	if (!disabledByCommandLine && (isCliMode || !readPreference(home))) commandLine.appendSwitch(DISABLE_QUIC);
	launch = { enabledAtLaunch: !commandLine.hasSwitch(DISABLE_QUIC), disabledByCommandLine };
}

export function chromiumHttp3LaunchState() {
	if (!launch) throw new Error("Chromium HTTP/3 was not configured before ready");
	return launch;
}
