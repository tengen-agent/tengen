import { describe, expect, it, vi } from "vitest";
import { DesktopGoalController } from "./desktop-goal-controller.js";

describe("DesktopGoalController", () => {
	it("先创建目标，再按原消息身份和附件投递一次普通提示词", async () => {
		const runtime = goalRuntime();
		const request = { text: "Ship", messageId: "user-1", attachments: [{ kind: "file" as const, path: "/file" }] };
		const delivered: unknown[] = [];
		const controller = new DesktopGoalController(runtime as never, async (id, input) => {
			expect(await controller.read(id)).toMatchObject({ objective: "Ship", status: "active" });
			delivered.push(input);
			return { status: "completed", turnId: "turn-1" };
		});
		await expect(controller.start("session-1", { ...request, streamingBehavior: "followUp" })).resolves.toEqual({
			status: "completed",
			turnId: "turn-1",
		});
		expect(delivered).toEqual([request]);
	});

	it("普通轮次仍在执行时拒绝创建目标", async () => {
		const runtime = goalRuntime(true);
		const controller = new DesktopGoalController(runtime as never, vi.fn());
		await expect(controller.start("session-1", { text: "Ship" })).rejects.toThrow(/busy/i);
		expect(await controller.read("session-1")).toBeNull();
	});

	it.each(["failed", "cancelled", "handled"] as const)("未接收的 %s 不留活动目标", async (status) => {
		const runtime = goalRuntime();
		const controller = new DesktopGoalController(runtime as never, async () => ({ status }));
		await controller.start("session-1", { text: "Ship" });
		expect(await controller.read("session-1")).toBeNull();
	});

	it("已接收的失败消息保留目标并暂停，允许恢复而非重发", async () => {
		const runtime = goalRuntime();
		const outcome = { status: "failed" as const, turnId: "turn-1" };
		const controller = new DesktopGoalController(runtime as never, async () => outcome);
		await expect(controller.start("session-1", { text: "Ship" })).resolves.toEqual(outcome);
		expect(await controller.read("session-1")).toMatchObject({ goalId: "goal-1", status: "paused" });
	});

	it("投递异常时清除未启动的目标，但不清除用户已暂停的目标", async () => {
		const runtime = goalRuntime();
		let pause = false;
		const controller = new DesktopGoalController(runtime as never, async (id) => {
			if (pause) await controller.pause(id, "goal-1");
			throw new Error("unavailable");
		});
		await expect(controller.start("s", { text: "Ship" })).rejects.toThrow("unavailable");
		expect(await controller.read("s")).toBeNull();
		pause = true;
		await expect(controller.start("s", { text: "Ship" })).rejects.toThrow("unavailable");
		expect(await controller.read("s")).toMatchObject({ status: "paused" });
	});

	it("pauses state before aborting so a racing natural stop cannot enqueue another continuation", async () => {
		const order: string[] = [];
		const runtime = {
			invokeSessionExtension: vi.fn(async () => {
				order.push("pause");
				return goal("paused");
			}),
			continue: vi.fn(async () => undefined),
			getState: () => ({ isStreaming: true }),
			abort: vi.fn(async () => {
				order.push("abort");
			}),
		};
		const controller = new DesktopGoalController(runtime as never, vi.fn());

		await controller.pause("session-1", "goal-1");

		expect(order).toEqual(["pause", "abort"]);
	});

	it("rolls a failed resume back to paused", async () => {
		const statuses: string[] = [];
		const runtime = {
			invokeSessionExtension: vi.fn(async (_sessionId, _token, input: { status?: string }) => {
				if (input.status) statuses.push(input.status);
				return goal(input.status ?? "active");
			}),
			continue: vi.fn(async () => {
				throw new Error("busy");
			}),
			getState: () => ({ isStreaming: false }),
			abort: vi.fn(async () => undefined),
		};
		const controller = new DesktopGoalController(runtime as never, vi.fn());

		await expect(controller.resume("session-1", "goal-1")).rejects.toThrow("busy");
		expect(statuses).toEqual(["active", "paused"]);
	});
});

function goalRuntime(isStreaming = false) {
	let current: ReturnType<typeof goal> | null = null;
	return {
		async invokeSessionExtension(
			_session: string,
			token: { id: string },
			input?: { objective?: string; status?: string },
		) {
			if (token.id === "coding-agent.goal.create")
				current = { ...goal("active"), objective: input?.objective ?? "" };
			if (token.id === "coding-agent.goal.clear") current = null;
			if (token.id === "coding-agent.goal.update") current = goal(input?.status ?? "");
			return current;
		},
		getState: () => ({ isStreaming }),
	};
}

function goal(status: string) {
	return {
		goalId: "goal-1",
		objective: "Ship",
		status,
		tokensUsed: 0,
		timeUsedSeconds: 0,
		continuationCount: 0,
		createdAt: "t",
		updatedAt: "t",
	};
}
