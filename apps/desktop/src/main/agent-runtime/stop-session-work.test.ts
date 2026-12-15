import { CODING_AGENT_WORK_STOP_ALL } from "@tengen/coding-agent/session-extensions";
import type { RuntimeHost, SessionEvent } from "@tengen/runtime-core";
import { describe, expect, it } from "vitest";
import { SessionStopController } from "./stop-session-work.js";

function fixture() {
	let active = "t1";
	const listeners = new Set<(event: SessionEvent) => void>();
	const request = new AbortController();
	const background = new Set(["command", "subagent"]);
	const invokeSessionExtension: RuntimeHost["invokeSessionExtension"] = async (sessionId, token) => {
		if (sessionId === "s1" && token.id === CODING_AGENT_WORK_STOP_ALL.id) background.clear();
		// 后台命令已终止，扩展端点来不及回执的情况也不应阻塞中断。
		throw new Error("Session extension closed");
	};
	const controller = new SessionStopController({
		getActiveTurnId: () => active,
		requestStopAtCheckpoint: (_sessionId, turnId) => (active === turnId ? "requested" : "stale"),
		abort: async (sessionId) => {
			if (sessionId === "s1") request.abort();
		},
		hasSessionExtension: () => true,
		invokeSessionExtension,
		subscribe: (_sessionId, listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	});
	return {
		controller,
		signal: request.signal,
		background,
		listeners,
		setTurn: (turnId: string) => {
			active = turnId;
		},
		cancelled: (turnId: string) => {
			for (const listener of listeners) {
				listener({
					type: "conversation.turn.cancelled",
					turnId,
					sessionId: "s1",
					schemaVersion: 1,
					source: "runtime-core",
					eventId: `stop-${turnId}`,
					timestamp: 1,
				});
			}
		},
	};
}

describe("SessionStopController", () => {
	it("首次点击只登记意图，目标回合终态才停止后台，随后释放订阅", () => {
		const { controller, signal, background, listeners, cancelled } = fixture();
		expect(controller.requestStopAtCheckpoint("s1", "t1")).toBe("requested");
		cancelled("old");
		expect([...background]).toEqual(["command", "subagent"]);
		expect(signal.aborted).toBe(false);
		cancelled("t1");
		expect(background.size).toBe(0);
		expect(listeners.size).toBe(0);
	});

	it("再次点击立即中止请求与后台工作，迟到的终态不能重复清理", async () => {
		const { controller, signal, background, cancelled } = fixture();
		controller.requestStopAtCheckpoint("s1", "t1");
		await controller.abort("s1", "t1");
		expect(signal.aborted).toBe(true);
		expect(background.size).toBe(0);
		background.add("next-command");
		cancelled("t1");
		expect([...background]).toEqual(["next-command"]);
	});

	it("旧回合的停止和终态事件不能中止接管回合，旧的无条件调用仍可用", async () => {
		const { controller, signal, background, cancelled, setTurn } = fixture();
		controller.requestStopAtCheckpoint("s1", "t1");
		setTurn("t2");
		await controller.abort("s1", "t1");
		cancelled("t1");
		expect(controller.requestStopAtCheckpoint("s1", "t1")).toBe("stale");
		expect([...background]).toEqual(["command", "subagent"]);
		expect(signal.aborted).toBe(false);
		await controller.abort("s1");
		expect(background.size).toBe(0);
		expect(signal.aborted).toBe(true);
	});
});
