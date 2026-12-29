import { describe, expect, it } from "vitest";
import type { SubagentChildEvent, SubagentPromptOutcome } from "../src/index.js";
import { request, snapshot } from "./support/builders.js";
import { createFixture } from "./support/fixture.js";
import { TestChild } from "./support/test-child.js";
import { waitUntil } from "./support/wait.js";

class InterruptedStream extends TestChild {
	private notify?: (event: SubagentChildEvent) => void;
	failRequest!: () => void;
	private readonly result = new Promise<void>((resolve) => {
		this.failRequest = resolve;
	});
	override subscribe(listener: (event: SubagentChildEvent) => void) {
		this.notify = listener;
		return super.subscribe(listener);
	}
	override async prompt(text: string) {
		this.prompts.push(text);
		this.notify?.({ type: "retry.start", attempt: 1 });
		await this.result;
		throw new Error("WebSocket closed 1006");
	}
}

const failure = snapshot("child", "failed", { generation: 1, sessionFile: ".subagents/child.conversation.jsonl" });

describe("子代理失败恢复", () => {
	it("自动退避不交付失败，最终失败后通过原会话重试，不再发送提示词", async () => {
		const original = new InterruptedStream("child");
		const reopened = new TestChild("child");
		const delivery: string[] = [];
		const { coordinator } = createFixture({
			maxConcurrent: 1,
			onDeliveryClaimed: ({ id, generation }) => delivery.push(`${id}:${generation}`),
			factory: {
				create: async () => original,
				reopen: async () =>
					Object.assign(reopened, {
						retry: async (): Promise<SubagentPromptOutcome> => {
							reopened.complete("finished");
							return { status: "completed" };
						},
					}),
			},
		});
		try {
			await coordinator.spawn(request("inspect"));
			expect(coordinator.get("child")).toMatchObject({ status: "running", generation: 0, retryAttempt: 1 });
			expect(coordinator.capacity().availableSlots).toBe(0);
			expect(delivery).toEqual([]);
			original.failRequest();
			const {
				agents: [failed],
			} = await coordinator.wait({ targets: ["child"] });
			expect(failed).toMatchObject({ status: "failed", generation: 1 });
			expect(failed?.retryAttempt).toBeUndefined();
			expect(() => coordinator.retryFailed("inspect", 1)).toThrow();
			expect(() => coordinator.retryFailed("child", 0)).toThrow();
			coordinator.retryFailed("child", 1);
			expect(() => coordinator.retryFailed("child", 1)).toThrow();
			await waitUntil(() => coordinator.get("child")?.generation === 2);
			const {
				agents: [done],
			} = await coordinator.wait({ targets: ["child"] });
			expect(done).toMatchObject({
				id: "child",
				generation: 2,
				status: "completed",
				task: "work on inspect",
				finalText: "finished",
			});
			expect(original.prompts).toHaveLength(1);
			expect(reopened.prompts).toEqual([]);
			expect(delivery).toEqual(["child:1", "child:2"]);
			expect(() => coordinator.retryFailed("child", 2)).toThrow();
		} finally {
			original.failRequest();
			await coordinator.dispose();
		}
	});

	it("复用 FIFO 限额，排队恢复可以停止且不会在释放槽位时复活", async () => {
		const { coordinator, children } = createFixture({ maxConcurrent: 1, reopen: true });
		coordinator.restore({ agents: [failure], delivered: [] });
		await coordinator.spawn(request("other"));
		coordinator.setMaxConcurrent(1, 0);
		expect(() => coordinator.retryFailed("child", 1)).toThrow("QUEUE_FULL");
		coordinator.setMaxConcurrent(1, 1);
		coordinator.retryFailed("child", 1);
		expect(coordinator.get("child")?.status).toBe("queued");
		expect(coordinator.capacity().availableQueueSlots).toBe(0);
		coordinator.interrupt("child");
		children[0]!.complete("done");
		await waitUntil(() => coordinator.capacity().activeCount === 0);
		expect(children).toHaveLength(1);
		expect(coordinator.get("child")?.status).toBe("interrupted");
		expect(coordinator.capacity().queuedCount).toBe(0);
		await coordinator.dispose();
	});

	it("没有记录时拒绝，恢复后仍然失败不能当作成功", async () => {
		const { coordinator } = createFixture({
			factory: {
				create: async () => {
					throw new Error("unexpected spawn");
				},
				reopen: async () =>
					Object.assign(new TestChild("child"), {
						retry: async (): Promise<SubagentPromptOutcome> => ({
							status: "failed",
							error: { code: "AI_BILLING_REQUIRED", message: "余额不足" },
						}),
					}),
			},
		});
		coordinator.restore({ agents: [failure, snapshot("missing", "failed", { generation: 1 })], delivered: [] });
		expect(() => coordinator.retryFailed("missing", 1)).toThrow("NOT_RESUMABLE");
		coordinator.retryFailed("child", 1);
		await waitUntil(() => coordinator.get("child")?.generation === 2);
		expect(coordinator.get("child")).toMatchObject({ status: "failed", errorCode: "AI_BILLING_REQUIRED" });
		await coordinator.dispose();
	});
});
