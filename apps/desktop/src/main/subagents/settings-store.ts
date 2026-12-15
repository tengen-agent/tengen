import { join } from "node:path";
import { getAgentDir } from "@tengen/coding-agent/config";
import {
	defaultSubagentSettings,
	parseSubagentSettings,
	type SubagentSettings,
} from "@tengen/coding-agent/session-extensions";
import { atomicWriteJSONAsync } from "@tengen/toolkit/atomic-write";
import { createVersionedJsonConfigStore } from "@tengen/toolkit/config-store";

const writes = new Map<string, Promise<void>>();

function createStore(path: string) {
	return createVersionedJsonConfigStore({
		path,
		name: "subagents",
		readErrorPolicy: "throw",
		normalize: (value) => (value === undefined ? defaultSubagentSettings() : parseSubagentSettings(value)),
		writeJson: atomicWriteJSONAsync,
	});
}

function settingsPath(agentDir: string): string {
	return join(agentDir || getAgentDir(), "subagents.json");
}

// 原始 JSON 和校验异常可能含有私有指令，不能透过 IPC 或模型工具错误返回。
export function readSubagentSettings(agentDir: string): SubagentSettings {
	try {
		return createStore(settingsPath(agentDir)).readSync();
	} catch {
		throw new Error("SUBAGENT_CONFIG_UNREADABLE");
	}
}

export async function saveSubagentSettings(
	agentDir: string,
	expectedRevision: number,
	draft: unknown,
): Promise<SubagentSettings> {
	if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error("SUBAGENT_CONFIG_INVALID");
	let parsed: SubagentSettings;
	try {
		parsed = parseSubagentSettings(draft);
	} catch {
		throw new Error("SUBAGENT_CONFIG_INVALID");
	}
	if (parsed.revision !== expectedRevision) throw new Error("SUBAGENT_CONFIG_CONFLICT");
	const path = settingsPath(agentDir);
	const store = createStore(path);
	// 校验、比较和原子替换在同一目录的写队列内，前次失败不阻止用户修正后重试。
	const pending = (writes.get(path) ?? Promise.resolve()).then(async () => {
		const current = await store.read().catch(() => {
			throw new Error("SUBAGENT_CONFIG_UNREADABLE");
		});
		if (current.revision !== expectedRevision) throw new Error("SUBAGENT_CONFIG_CONFLICT");
		const next = { ...parsed, revision: current.revision + 1 };
		try {
			await store.write(next);
		} catch {
			throw new Error("SUBAGENT_CONFIG_WRITE_FAILED");
		}
		return next;
	});
	const settled = pending.then(
		() => undefined,
		() => undefined,
	);
	writes.set(path, settled);
	try {
		return await pending;
	} finally {
		if (writes.get(path) === settled) writes.delete(path);
	}
}
