import type { ChromiumHttp3Settings } from "../../shared/chromium-http3.js";
import { chromiumHttp3LaunchState } from "../bootstrap/chromium-http3.js";
import { DESKTOP_CONFIG_SCHEMA_VERSION } from "../config/desktop/migrate-config.js";
import { readDesktopConfig, updateDesktopConfig } from "../config/desktop-config-store.js";

function settings(enabled: boolean): ChromiumHttp3Settings {
	const { enabledAtLaunch, disabledByCommandLine } = chromiumHttp3LaunchState();
	return {
		enabled,
		enabledAtLaunch,
		disabledByCommandLine,
		restartRequired: !disabledByCommandLine && enabled !== enabledAtLaunch,
	};
}

export async function getChromiumHttp3Settings(): Promise<ChromiumHttp3Settings> {
	return settings((await readDesktopConfig()).chromiumHttp3 === true);
}

export async function setChromiumHttp3(value: unknown): Promise<ChromiumHttp3Settings> {
	if (typeof value !== "boolean") throw new Error("Invalid HTTP/3 preference");
	const saved = await updateDesktopConfig((config) => {
		if (config.schemaVersion > DESKTOP_CONFIG_SCHEMA_VERSION) throw new Error("Unsupported desktop config version");
		return config.chromiumHttp3 === value ? config : { ...config, chromiumHttp3: value };
	});
	return settings(saved.chromiumHttp3 === true);
}
