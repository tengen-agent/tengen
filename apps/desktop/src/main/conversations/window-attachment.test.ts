import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { Worker } from "node:worker_threads";
import type { HistoryWindowVersion, RuntimeHost, SessionEvent } from "@tengen/runtime-core";
import { describe, expect, it } from "vitest";
import type { HistoryWindowOpen } from "../../shared/history-window.js";
import { SessionHistoryViewer } from "./session-history-viewer.js";
import { attachWindowIfCurrent, sameHistoryVersion } from "./window-attachment.js";

const version: HistoryWindowVersion = {
	sessionId: "stored",
	journalVersion: 50,
	documentRevision: 41,
	activeLeafId: "e40",
};
const runtimeId = "live-session";
const path = "stored.conversation.jsonl";
const handleId = "preview";
const base = { schemaVersion: 1, sessionId: runtimeId, turnId: "t", source: "runtime-core" } as const;
const start: SessionEvent = { ...base, type: "conversation.turn.started", eventId: "start", timestamp: 1 };
const step: SessionEvent = { ...base, type: "model.request.started", modelCallIndex: 0, eventId: "step", timestamp: 2 };
const end: SessionEvent = { ...base, type: "conversation.turn.cancelled", eventId: "end", timestamp: 3 };

type Listener = (event: SessionEvent) => void;

// 线程和 Runtime 是两侧外部事件源；使用真实 Viewer 验证路径绑定与句柄释放。
class PreviewThread extends EventEmitter {
	postMessage({ requestId, kind }: { requestId: number; kind: "open" | "close" }) {
		const window: HistoryWindowOpen = {
			handleId,
			version,
			pages: [
				{ startIndex: 0, bytes: 20, rows: [{ kind: "user", id: "u", entryId: "e40", turnId: "t", height: 84 }] },
			],
			tail: {
				page: 0,
				history: [{ type: "message", entryId: "e40", message: { role: "user", content: "hi", timestamp: 1 } }],
			},
		};
		this.emit("message", { requestId, revision: handleId, window: kind === "open" ? window : undefined });
	}
	unref() {}
	async terminate() {
		return 0;
	}
}

async function openPreview() {
	const thread = new PreviewThread();
	const viewer = new SessionHistoryViewer(
		(error) => {
			throw error;
		},
		() => thread as unknown as Worker,
	);
	const preview = await viewer.openWindow(path, "fixture-cache");
	if (!preview) throw new Error("Missing history preview");
	return viewer;
}

function session(actual: HistoryWindowVersion) {
	const listeners = new Set<Listener>();
	function subscribe(listener: Listener) {
		listeners.add(listener);
		listener(start);
		listener(step);
		return {
			runningTurnId: "t",
			unsubscribe: () => {
				listeners.delete(listener);
			},
		};
	}
	const runtime: Pick<RuntimeHost, "getSessionPath" | "attachHistoryWindow" | "attach"> = {
		getSessionPath: (id) => (id === runtimeId ? path : undefined),
		attachHistoryWindow: (_id, listener) => ({ ...subscribe(listener), version: actual }),
		attach: (_id, listener) => ({ ...subscribe(listener), history: [] }),
	};
	return {
		runtime,
		listeners,
		publish: (event: SessionEvent) => {
			for (const listener of listeners) listener(event);
		},
	};
}

// 完整 registerSessionIpc 会初始化运行中的桌面宿主。这里仅核对 IPC 权限接线；
// 下方独立运行实际 Viewer 与确认逻辑，验证跨路径、跨宿主、过期句柄和回放行为。
it("历史 IPC 在访问宿主或发起订阅前校验发送窗口", () => {
	const source = readFileSync(new URL("../ipc/session.ts", import.meta.url), "utf8");
	const handlers = source.split(/ipcMain\.handle\(CHANNELS\./);
	for (const channel of ["HISTORY_OPEN", "HISTORY_PAGE", "HISTORY_DETAIL", "HISTORY_CLOSE", "ATTACH"]) {
		const handler = handlers.find((chunk) => chunk.startsWith(`${channel},`));
		if (!handler) throw new Error(`Missing IPC handler: ${channel}`);
		const beforeAccess = handler.split(/\b(?:viewer\.|runtime\.|attachWindowIfCurrent\()/, 1)[0];
		expect(beforeAccess, channel).toMatch(/if\s*\(event\.sender\s*!==\s*webContents[^)]*\)\s*throw\b/);
	}
});

describe("历史窗口确认与订阅交接", () => {
	it("只确认同一版本，回放过程中到达的事件按顺序转发，解绑后不再转发", async () => {
		const viewer = await openPreview();
		const { runtime, listeners, publish } = session({ ...version });
		const received: SessionEvent[] = [];
		try {
			const attachment = attachWindowIfCurrent(runtime, viewer, runtimeId, handleId, (event) => {
				received.push(event);
				if (event === start) publish(end);
			});
			expect(attachment).toMatchObject({ confirmedWindow: handleId, version, runningTurnId: "t" });
			expect(attachment).not.toHaveProperty("history");
			expect(received).toEqual([start, step, end]);
			const next = { ...start, turnId: "t2", eventId: "start2" };
			publish(next);
			attachment?.unsubscribe();
			publish(end);
			expect(received).toEqual([start, step, end, next]);
			expect(listeners.size).toBe(0);
		} finally {
			viewer.reset();
		}
	});

	it.each([{ journalVersion: 51 }, { documentRevision: 42 }, { activeLeafId: null }, { sessionId: "other" }])(
		"任一版本字段失配时不向完整订阅泄露试探回放：%j",
		async (difference) => {
			const viewer = await openPreview();
			const { runtime, listeners, publish } = session({ ...version, ...difference });
			const received: SessionEvent[] = [];
			const listener = (event: SessionEvent) => received.push(event);
			try {
				const window = attachWindowIfCurrent(runtime, viewer, runtimeId, handleId, listener);
				expect(window).toBeUndefined();
				expect(listeners.size).toBe(0);
				expect(received).toEqual([]);
				const attachment = window ?? runtime.attach(runtimeId, listener);
				publish(end);
				expect(received).toEqual([start, step, end]);
				attachment.unsubscribe();
				expect(listeners.size).toBe(0);
			} finally {
				viewer.reset();
			}
		},
	);

	it("会话无路径、句柄不归属当前文件或已关闭时不发起轻量订阅", async () => {
		const viewer = await openPreview();
		const { runtime, listeners } = session({ ...version });
		const received: SessionEvent[] = [];
		const listener = (event: SessionEvent) => received.push(event);
		try {
			expect(sameHistoryVersion(version, undefined)).toBe(false);
			for (const id of [null, 0, {}, "foreign"])
				expect(attachWindowIfCurrent(runtime, viewer, runtimeId, id, listener)).toBeUndefined();
			expect(attachWindowIfCurrent(runtime, viewer, "missing", handleId, listener)).toBeUndefined();
			expect(
				attachWindowIfCurrent({ ...runtime, getSessionPath: () => "other" }, viewer, runtimeId, handleId, listener),
			).toBeUndefined();
			expect(
				attachWindowIfCurrent(
					{ ...runtime, attachHistoryWindow: () => undefined },
					viewer,
					runtimeId,
					handleId,
					listener,
				),
			).toBeUndefined();
			viewer.closeWindow(handleId);
			expect(attachWindowIfCurrent(runtime, viewer, runtimeId, handleId, listener)).toBeUndefined();
			expect(listeners.size).toBe(0);
			expect(received).toEqual([]);
		} finally {
			viewer.reset();
		}
	});

	it("确认后回放监听器抛错时撤回运行时订阅，保留原错误", async () => {
		const viewer = await openPreview();
		const { runtime, listeners } = session({ ...version });
		try {
			expect(() =>
				attachWindowIfCurrent(runtime, viewer, runtimeId, handleId, () => {
					throw new Error("disconnected");
				}),
			).toThrow("disconnected");
			expect(listeners.size).toBe(0);
		} finally {
			viewer.reset();
		}
	});
});
