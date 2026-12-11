import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { toPortableTengenPath } from "@tengen/action-rpc";
import { getAgentDir } from "./node-config.js";

function encodeShardKey(value: string): string {
	return `--${value.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/** 按原始 cwd 绝对路径编码的旧分片目录（用于兼容存量会话与迁移期重命名）。 */
export function legacyCodingAgentSessionShardPath(cwd: string, agentDir: string = getAgentDir()): string {
	return join(agentDir, "sessions", encodeShardKey(cwd));
}

/** 按便携路径（TENGEN_HOME 内部路径归一化为 `$TENGEN_HOME/...`）编码的分片目录。 */
export function portableCodingAgentSessionShardPath(cwd: string, agentDir: string = getAgentDir()): string {
	const tengenHome = dirname(agentDir);
	const portableCwd = toPortableTengenPath(cwd, tengenHome);
	return join(agentDir, "sessions", encodeShardKey(portableCwd));
}

/**
 * 某个工作目录对应的会话分片目录（`<agentDir>/sessions/--<编码后的 cwd>--`）。
 *
 * 位于 TENGEN_HOME 内部的 cwd 优先使用便携分片名，保证目录迁移后无需重新定位；
 * 若尚未迁移且旧绝对路径分片已存在于磁盘，继续返回旧分片以保持向后兼容。
 *
 * 纯路径计算，**不建目录**——供只需要知道落点的调用方（会话目录发现、清理、诊断）
 * 使用，避免枚举全部项目时顺手在磁盘上撒一堆空目录。未传 `agentDir` 时使用全局目录。
 */
export function codingAgentSessionShardPath(cwd: string, agentDir: string = getAgentDir()): string {
	const portablePath = portableCodingAgentSessionShardPath(cwd, agentDir);
	const legacyPath = legacyCodingAgentSessionShardPath(cwd, agentDir);
	if (portablePath !== legacyPath && !existsSync(portablePath) && existsSync(legacyPath)) {
		return legacyPath;
	}
	return portablePath;
}

/** Resolve the host-owned conversation directory shared by historical and native sessions. */
export function resolveCodingAgentSessionDir(cwd: string, sessionDir?: string, agentDir?: string): string {
	if (sessionDir) return sessionDir;
	const resolved = codingAgentSessionShardPath(cwd, agentDir);
	if (!existsSync(resolved)) mkdirSync(resolved, { recursive: true });
	return resolved;
}
