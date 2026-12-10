import { join } from "node:path";
import { getAgentDir } from "@tengen/coding-agent/config";
import { createNodeLegacySessionHost } from "@tengen/runtime-node/host";

export function createDesktopHistoricalSessionHost(defaultCwd = process.cwd()) {
	return createNodeLegacySessionHost({
		defaultCwd,
		sessionsDirectory: join(getAgentDir(), "sessions"),
	});
}
