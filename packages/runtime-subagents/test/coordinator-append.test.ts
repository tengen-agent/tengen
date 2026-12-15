import { describe, expect, it } from "vitest";
import type { SubagentSnapshot } from "../src/index.js";
import { request, snapshot } from "./support/builders.js";
import { createFixture } from "./support/fixture.js";
import { TestChild } from "./support/test-child.js";
import { waitUntil } from "./support/wait.js";

function deferred<T>() {
	let resolve = (_value: T) => {};
	const promise = new Promise<T>((accept) => {
		resolve = accept;
	});
	return { promise, resolve };
}

class InjectingChild extends TestChild {
	readonly received = deferred<string>();
	readonly acknowledgement = deferred<boolean>();
	readonly consumed: string[] = [];

	async tryInject(message: string): Promise<boolean> {
		this.received.resolve(message);
		const accepted = await this.acknowledgement.promise;
		if (accepted) this.consumed.push(message);
		return accepted;
	}
}

function reserved(name: string) {
	return { ...request(name), title: name, reservedId: `id-${name}` };
}

function setup(options: Parameters<typeof createFixture>[0] = {}) {
	const children = new Map<string, TestChild>();
	const { coordinator } = createFixture({
		factory: {
			async create(input) {
				const child = new TestChild(input.reservedId ?? input.taskName);
				children.set(input.taskName, child);
				return child;
			},
		},
		...options,
	});
	return { coordinator, children };
}

describe("SubagentCoordinator reserved identities and continuations", () => {
	it("enforces a shared queue budget atomically and frees it in FIFO order", async () => {
		const { coordinator, children } = setup();
		coordinator.setMaxConcurrent(3, 2);
		coordinator.spawnMany(["a", "b", "c", "d"].map(reserved));
		expect(coordinator.capacity()).toMatchObject({
			activeCount: 3,
			pendingCount: 3,
			runningCount: 0,
			queuedCount: 1,
			availableSlots: 0,
		});
		await waitUntil(() => coordinator.capacity().runningCount === 3);
		expect(() => coordinator.spawnMany(["e", "f"].map(reserved))).toThrow("QUEUE_FULL");
		expect(coordinator.list()).toHaveLength(4);
		await coordinator.append("a", "more", "queue");
		expect(coordinator.capacity().queuedCount).toBe(2);
		await expect(coordinator.append("a", "overflow", "queue")).rejects.toThrow("QUEUE_FULL");
		coordinator.setMaxConcurrent(2, 0);
		expect(coordinator.capacity()).toMatchObject({ activeCount: 3, availableSlots: 0, queuedCount: 2, maxQueued: 0 });
		children.get("a")!.complete("done");
		await waitUntil(() => coordinator.get("a")?.status === "queued");
		expect(coordinator.capacity().queuedCount).toBe(2);
		coordinator.interrupt("d");
		expect(coordinator.capacity().queuedCount).toBe(1);
		coordinator.setMaxConcurrent(3, 0);
		await waitUntil(() => coordinator.get("a")?.status === "running");
		expect(coordinator.capacity().queuedCount).toBe(0);
		await coordinator.dispose();
	});
	it.each([true, false])(
		"handles immediate consumption=%s without a fallback queue at zero limit",
		async (consumed) => {
			const child = new InjectingChild("id-a");
			const { coordinator } = setup({
				factory: {
					async create() {
						return child;
					},
				},
			});
			coordinator.setMaxConcurrent(1, 0);
			expect(() => coordinator.spawnMany([reserved("a"), reserved("b")])).toThrow("QUEUE_FULL");
			expect(coordinator.list()).toEqual([]);
			await coordinator.spawn(reserved("a"));
			await expect(coordinator.spawn(reserved("b"))).rejects.toThrow("QUEUE_FULL");
			const injected = coordinator.append("a", "more", "immediate");
			await child.received.promise;
			child.acknowledgement.resolve(consumed);
			if (consumed) await injected;
			else await expect(injected).rejects.toThrow("QUEUE_FULL");
			expect(child.consumed).toEqual(consumed ? ["more"] : []);
			expect(coordinator.capacity().queuedCount).toBe(0);
			await coordinator.dispose();
		},
	);
	it("retains stable IDs across FIFO starts, resizes without preemption and keeps earlier results", async () => {
		const { coordinator, children } = setup({ maxConcurrent: 1 });
		const batch = coordinator.spawnMany([reserved("a"), reserved("b")]);
		expect(batch.map(({ id, status }) => [id, status])).toEqual([
			["id-a", "pending"],
			["id-b", "queued"],
		]);
		await expect(coordinator.spawn(reserved("c"))).resolves.toMatchObject({ id: "id-c", status: "queued" });
		expect(() => coordinator.setMaxConcurrent(0)).toThrow("positive integer");
		coordinator.setMaxConcurrent(2);
		await waitUntil(() => coordinator.get("id-b")?.status === "running");
		coordinator.setMaxConcurrent(1);
		children.get("a")?.complete("first");
		await waitUntil(() => coordinator.get("id-a")?.status === "completed");
		expect(coordinator.get("id-b")?.status).toBe("running");
		expect(coordinator.get("id-c")?.status).toBe("queued");
		coordinator.spawnMany([reserved("d")]);
		expect(coordinator.get("id-a")?.finalText).toBe("first");
		children.get("b")?.complete("second");
		await waitUntil(() => coordinator.get("id-c")?.status === "running");
		expect([...children.keys()]).toEqual(["a", "b", "c"]);
		await coordinator.dispose();
	});

	it("rejects conflicting IDs before activating any member; mismatched factories cannot rename a child", async () => {
		const { coordinator, children } = createFixture();
		expect(() => coordinator.spawnMany([reserved("a"), { ...reserved("b"), reservedId: "id-a" }])).toThrow(
			"already registered",
		);
		expect(coordinator.list()).toEqual([]);
		await expect(coordinator.spawn(reserved("a"))).rejects.toThrow("does not match reserved id");
		expect(children[0]?.disposeCalls).toBe(1);
		expect(coordinator.get("id-a")).toMatchObject({ status: "failed", generation: 1 });
		expect(() => coordinator.spawnMany([reserved("c"), { ...reserved("b"), reservedId: "id-a" }])).toThrow(
			"already registered",
		);
		expect(coordinator.get("id-c")).toBeUndefined();
		await coordinator.dispose();
	});

	it("reserves appended work only after completion, updates its own title and clears stale output", async () => {
		const updates: SubagentSnapshot[] = [];
		const { coordinator, children } = setup({
			maxConcurrent: 1,
			onUpdate: (items) => updates.push(...items.filter(({ id }) => id === "id-a")),
		});
		coordinator.spawnMany([reserved("a"), reserved("b"), reserved("c")]);
		await waitUntil(() => coordinator.get("id-a")?.status === "running");
		await expect(coordinator.append("id-a", "a2", "queue", "next title")).resolves.toMatchObject({
			title: "a",
			queuedCount: 1,
		});
		await coordinator.append("id-a", "a3", "queue");
		coordinator.interrupt("id-b");
		await expect(coordinator.append("id-b", "blocked", "queue")).rejects.toThrow("no resumable session");
		children.get("a")?.complete("result-1");
		await waitUntil(() => coordinator.get("id-c")?.status === "running");
		expect(updates).toContainEqual(
			expect.objectContaining({ status: "completed", generation: 1, finalText: "result-1" }),
		);
		expect(coordinator.get("id-a")).toMatchObject({ status: "queued", queuedCount: 2, title: "a" });
		expect(children.has("b")).toBe(false);
		children.get("c")?.complete("result-c");
		await waitUntil(() => children.get("a")?.prompts.length === 2);
		expect(coordinator.get("id-a")).toMatchObject({
			status: "running",
			title: "next title",
			task: "a2",
			queuedCount: 1,
		});
		expect(coordinator.get("id-a")?.finalText).toBeUndefined();
		coordinator.interrupt("id-a");
		expect(coordinator.get("id-a")?.queuedCount ?? 0).toBe(0);
		expect(coordinator.get("id-a")?.finalText).toBeUndefined();
		await coordinator.append("id-a", "retry", "queue");
		await waitUntil(() => children.get("a")?.prompts.length === 3);
		expect(children.get("a")?.prompts.slice(1)).toEqual(["a2", "retry"]);
		await coordinator.dispose();
	});

	it("merges pre-start supplements, defers unconfirmed active messages, and preserves earlier queued tasks", async () => {
		const { coordinator, children } = setup({ maxConcurrent: 1 });
		coordinator.spawnMany([reserved("a"), reserved("b")]);
		await coordinator.append("id-b", "before start", "immediate", "updated");
		await waitUntil(() => coordinator.get("id-a")?.status === "running");
		children.get("a")?.complete("ok");
		await waitUntil(() => coordinator.get("id-b")?.status === "running");
		const b = children.get("b");
		expect(b?.prompts[0]).toContain("work on b\n\nbefore start");
		expect(coordinator.get("id-b")?.title).toBe("updated");
		await coordinator.append("id-b", "next", "queue");
		await expect(coordinator.append("id-b", "no confirmation", "immediate")).resolves.toMatchObject({
			queuedCount: 2,
		});
		b?.complete("one");
		await waitUntil(() => b?.prompts.length === 2);
		b?.complete("two");
		await waitUntil(() => b?.prompts.length === 3);
		expect(b?.prompts.slice(1)).toEqual(["next", "no confirmation"]);
		await coordinator.dispose();
	});

	it.each([true, false])("arbitrates immediate injection vs completion once (consumed: %s)", async (consumed) => {
		const child = new InjectingChild("id-a");
		const gate = child.acknowledgement;
		const { coordinator } = createFixture({ factory: { create: async () => child } });
		await coordinator.spawn(reserved("a"));
		const pending = coordinator.append("id-a", "message", "immediate", "summary");
		await child.received.promise;
		child.complete("done");
		gate.resolve(consumed);
		await pending;
		await waitUntil(() => coordinator.get("id-a")?.generation === 1);
		expect(child.consumed).toEqual(consumed ? ["message"] : []);
		expect(coordinator.get("id-a")).toMatchObject({ status: consumed ? "completed" : "running", title: "summary" });
		expect(child.prompts.slice(1)).toEqual(consumed ? [] : ["message"]);
		await coordinator.dispose();
	});

	it("does not revive a stopped task if an injection acknowledgement arrives late", async () => {
		const child = new InjectingChild("id-a");
		const gate = child.acknowledgement;
		const { coordinator } = createFixture({ factory: { create: async () => child } });
		await coordinator.spawn(reserved("a"));
		const pending = coordinator.append("id-a", "do not resend", "immediate", "late");
		await child.received.promise;
		coordinator.interrupt("id-a");
		gate.resolve(false);
		await pending;
		expect(child.prompts).toHaveLength(1);
		expect(coordinator.get("id-a")).toMatchObject({ status: "interrupted", title: "a" });
		await coordinator.dispose();
	});

	it("does not inject another message after the current execution has reached its end", async () => {
		const child = new InjectingChild("id-a");
		const gate = child.acknowledgement;
		const { coordinator } = createFixture({ factory: { create: async () => child } });
		await coordinator.spawn(reserved("a"));
		const first = coordinator.append("id-a", "first", "immediate");
		const second = coordinator.append("id-a", "second", "immediate");
		await child.received.promise;
		child.complete("done");
		gate.resolve(true);
		await Promise.all([first, second]);
		await waitUntil(() => child.prompts.length === 2);
		expect(child.consumed).toEqual(["first"]);
		expect(child.prompts.slice(1)).toEqual(["second"]);
		await coordinator.dispose();
	});

	it("propagates ambiguous injection errors without replaying a potentially consumed message", async () => {
		const child = Object.assign(new TestChild("id-a"), {
			tryInject: async () => {
				throw new Error("lost acknowledgement");
			},
		});
		const { coordinator } = createFixture({ factory: { create: async () => child } });
		await coordinator.spawn(reserved("a"));
		await expect(coordinator.append("id-a", "maybe consumed", "immediate")).rejects.toThrow("lost acknowledgement");
		child.complete("done");
		await waitUntil(() => coordinator.get("id-a")?.status === "completed");
		expect(child.prompts).toHaveLength(1);
		expect(coordinator.get("id-a")?.queuedCount ?? 0).toBe(0);
		await coordinator.dispose();
	});

	it("does not release a creating child's slot before disposing the late factory result", async () => {
		const gate = deferred<TestChild>();
		const lateChild = new TestChild("id-a");
		const { coordinator } = createFixture({
			maxConcurrent: 1,
			factory: { create: async (input) => (input.reservedId === "id-a" ? gate.promise : new TestChild("id-b")) },
		});
		coordinator.spawnMany([reserved("a"), reserved("b")]);
		await coordinator.append("id-a", "drop on interrupt", "queue");
		coordinator.interrupt("id-a");
		expect(coordinator.get("id-b")?.status).toBe("queued");
		expect(coordinator.capacity()).toMatchObject({
			activeCount: 1,
			pendingCount: 0,
			runningCount: 0,
			availableSlots: 0,
			queuedCount: 1,
		});
		gate.resolve(lateChild);
		await waitUntil(() => coordinator.get("id-b")?.status === "running");
		expect(lateChild.disposeCalls).toBe(1);
		expect(lateChild.prompts).toEqual([]);
		expect(coordinator.get("id-a")?.status).toBe("interrupted");
		await coordinator.dispose();
	});

	it("holds a batch's original terminal snapshots even when a member resumes before the barrier", async () => {
		const notifications: (readonly SubagentSnapshot[])[] = [];
		const { coordinator, children } = setup({
			maxConcurrent: 2,
			notificationDelayMs: 1,
			onNotify: (items) => notifications.push(items),
		});
		coordinator.spawnMany(
			[reserved("a"), reserved("b")].map((item) => ({ ...item, deliveryMode: "batch", batchId: "pair" })),
		);
		await waitUntil(() => coordinator.list().every(({ status }) => status === "running"));
		await coordinator.append("id-a", "a2", "queue");
		children.get("a")?.complete("a1");
		await waitUntil(() => children.get("a")?.prompts.length === 2);
		children.get("b")?.complete("b1");
		children.get("a")?.complete("a2");
		await waitUntil(() => notifications.length === 2);
		expect(notifications.map((group) => group.map(({ finalText }) => finalText))).toEqual([["a1", "b1"], ["a2"]]);
		expect((await coordinator.wait()).agents).toEqual([]);
		await coordinator.dispose();
	});

	it("reopens a recovered child through the shared queue without restarting abandoned follow-ups", async () => {
		const { coordinator, children } = createFixture({ maxConcurrent: 1, reopen: true });
		coordinator.restore({
			agents: [snapshot("archived", "running", { sessionFile: "archived.jsonl", queuedCount: 2 })],
			delivered: [],
		});
		expect(coordinator.get("archived")?.queuedCount).toBe(0);
		await coordinator.spawn(request("busy"));
		await expect(coordinator.append("archived", "resume", "immediate")).resolves.toMatchObject({ status: "queued" });
		children[0]?.complete("done");
		await waitUntil(() => coordinator.get("archived")?.status === "running");
		expect(children[1]?.prompts).toEqual(["resume"]);
		await coordinator.dispose();
	});
});
