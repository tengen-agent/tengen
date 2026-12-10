import { getTengenHomePath } from "@tengen/action-rpc";
import { runFileMigrations } from "@tengen/toolkit/file-migrations";
import { removeRetiredBuiltinMcpServersMigration } from "./001_remove_retired_builtin_servers.js";

const MCP_FILE_MIGRATIONS = [removeRetiredBuiltinMcpServersMigration] as const;

let migrationPromise: Promise<void> | undefined;

export function ensureMcpFileMigrations(): Promise<void> {
	migrationPromise ??= runFileMigrations({
		root: getTengenHomePath(),
		migrations: MCP_FILE_MIGRATIONS,
		statePath: "agent/mcp-migrations.json",
	}).then(() => undefined);
	return migrationPromise;
}
