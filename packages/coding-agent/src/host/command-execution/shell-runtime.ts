import {
	createNodeShellEnvironment,
	isWindowsPowerShellShell,
	prependCommandPrefixes,
	resolveNodeShell,
	resolveNodeShellCommandPrefix,
	WINDOWS_POWERSHELL_UTF8_COMMAND_PREFIX,
} from "@tengen/runtime-node/coding";
import { getBinDir, getSettingsPath } from "../node-config.js";
import { createCodingAgentNodeSettingsRuntime } from "../node-state-services.js";

export interface ShellCommand {
	readonly shell: string;
	readonly args: string[];
}

export { isWindowsPowerShellShell, prependCommandPrefixes, WINDOWS_POWERSHELL_UTF8_COMMAND_PREFIX };

/** Read both values from the same settings snapshot; the SDK/RPC Bash entry adds its own user prefix. */
export function resolveHostCommandShell(sandbox = false) {
	const settings = createCodingAgentNodeSettingsRuntime();
	// Only user settings may add command text or select an executable inside the sandbox.
	const global = settings.getGlobalSettings();
	const shell = resolveNodeShell({
		sandbox,
		customShellPath: sandbox ? global.shellPath : settings.getShellPath(),
		settingsPath: getSettingsPath(),
	});
	return {
		...shell,
		commandPrefix: resolveNodeShellCommandPrefix(shell.executable, global.shellCommandPrefix),
	};
}

export function getShellConfig(): ShellCommand {
	const resolved = resolveHostCommandShell();
	return { shell: resolved.executable, args: [...resolved.args] };
}

export function getShellEnv(): NodeJS.ProcessEnv {
	return createNodeShellEnvironment(getBinDir());
}
