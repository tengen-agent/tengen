import { existsSync, readFileSync } from "node:fs";
import { migrateLegacyModelTransport } from "@tengen/coding-agent/host-services";
import { atomicWriteJSON } from "@tengen/toolkit/atomic-write";
import lockfile from "proper-lockfile";
import { readAgentSettingsDocument, updateAgentSettingsDocument } from "../agent-settings/settings-document-store.js";
import { getAppLogger } from "../logger.js";
import { getModelsConfigPath } from "./model-settings-service.js";

/** 与 CLI 保持 settings → models 的锁顺序。在原始文档上补字段，不能经由脱敏后的 UI 快照。 */
export function migrateDesktopModelTransport(): void {
	const previous = readAgentSettingsDocument();
	if (!("transport" in previous || "websockets" in previous)) return;
	try {
		updateAgentSettingsDocument((settings) => {
			const legacy =
				settings.transport ??
				(typeof settings.websockets === "boolean" ? (settings.websockets ? "websocket" : "sse") : undefined);
			if (legacy !== "auto" && legacy !== "websocket" && legacy !== "sse") return;
			const path = getModelsConfigPath();
			if (existsSync(path)) {
				const release = lockfile.lockSync(path, { realpath: false });
				try {
					const document: unknown = JSON.parse(readFileSync(path, "utf8"));
					if (!isRecord(document) || !isRecord(document.providers))
						throw new Error("Invalid models configuration");
					if (migrateLegacyModelTransport(document.providers, legacy)) atomicWriteJSON(path, document);
				} finally {
					release();
				}
			}
			delete settings.transport;
			delete settings.websockets;
		});
	} catch (error) {
		// 解析器可能在错误消息中带出含密钥的片段。
		getAppLogger("model-settings").warn(
			"传输偏好迁移失败，保留旧设置供重试",
			error instanceof Error ? error.name : "unknown",
		);
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}
