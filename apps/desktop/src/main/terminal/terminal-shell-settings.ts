import { isAbsolute } from "node:path";
import { resolveNodeShell } from "@tengen/runtime-node/coding";
import { readAgentSettingsDocument, updateAgentSettingsDocument } from "../agent-settings/settings-document-store.js";

/** Only global command settings belong here; terminalShell is an independent desktop preference. */
export function readCommandShellPath(): string | null {
	const path = readAgentSettingsDocument().shellPath;
	return typeof path === "string" ? path.trim() || null : null;
}

export function writeCommandShellPath(value: string | null): void {
	const path = value?.trim();
	if (path) {
		if (!isAbsolute(path) || path.includes("\0")) throw new Error("Expected an absolute shell path");
		resolveNodeShell({ customShellPath: path });
	}
	updateAgentSettingsDocument((settings) => {
		if (path) settings.shellPath = path;
		else delete settings.shellPath;
	});
}
