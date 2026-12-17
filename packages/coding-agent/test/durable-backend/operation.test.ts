import { expect, it } from "vitest";
import { operationFixture as fixture } from "./operation-host.js";

it("Host 已执行而 Worker 强退：新代只查询原收据，显式继续且重开不再执行", async () => {
	const { run, effects, queries, requests } = await fixture();
	const interrupted = await run("receipt");
	expect(interrupted.code, interrupted.stdout).toBe(77);
	expect(effects).toHaveLength(1);
	for (const stage of ["revoked", "changed"]) {
		const blocked = await run(stage, true);
		expect(blocked.stdout).toContain("Unverified Durable operation");
	}
	expect(await requests()).toBe("request\n");
	const upgrade = await run("upgrade", true);
	expect(upgrade.stdout).toContain("Original product binding mismatch");
	const restored = await run("recover", true);
	expect(restored.code, restored.stdout).toBe(0);
	expect(restored.stdout.match(/"role":"toolResult"/g)).toHaveLength(1);
	expect(restored.stdout).toContain("Final answer");
	expect(new Set(queries)).toEqual(new Set(effects));
	const reopened = await run("reopen", true);
	expect(reopened.stdout).toEqual(restored.stdout);
	expect(effects).toHaveLength(1);
	expect(await requests()).toBe("request\nrequest\n");
}, 30000);

it("Worker 在持久等待时退出：重订原操作、唤醒查终态，结果不重复", async () => {
	const { run, effects, requests, queries, approvals } = await fixture();
	const first = await run("parked");
	expect(first.code, first.stdout).toBe(77);
	const again = await run("resume-parked", true);
	expect(again.stdout).toContain("background receipt");
	expect(again.stdout.match(/"role":"toolResult"/g)).toHaveLength(2);
	expect(approvals).toEqual(effects);
	expect(again.stdout).toContain("Final answer");
	expect(queries).toEqual([effects[0], effects[0]]);
	expect(effects).toHaveLength(1);
	expect(await requests()).toBe("request\nrequest\nrequest\n");
}, 20000);

it.each(["missing-post", "replaced-plugin"])(
	"原插件挂起后 %s 在调度前拒绝，原绑定仍可接管",
	async (stage) => {
		const { run, effects, requests } = await fixture();
		expect((await run("parked")).code).toBe(77);
		const denied = await run(stage, true);
		expect(denied.stdout).toContain("Original product binding");
		expect(await requests()).toBe("request\nrequest\n");
		const valid = await run("resume-parked", true);
		expect(valid.stdout).toContain("Final answer");
		expect(effects).toHaveLength(1);
	},
	20000,
);

it("多工具同批强退后逐项核对，未知项阻断，原三项结果按调用顺序交付一次", async () => {
	const { run, effects, requests, queries } = await fixture();
	const first = await run("batch");
	expect(first.code, first.stdout).toBe(77);
	expect(new Set(effects).size).toBe(3);
	const unknown = await run("batch-unknown", true);
	expect(unknown.stdout).toContain("operation_unknown:");
	expect(await requests()).toBe("request\n");
	const final = await run("batch-recover", true);
	expect(final.code, final.stdout).toBe(0);
	expect(final.stdout).toContain("Final answer");
	expect([...final.stdout.matchAll(/"toolCallId":"(\w+)"/g)].map((m) => m[1])).toEqual([
		"denied",
		"saved",
		"issued",
		"waiting",
	]);
	expect(effects).toHaveLength(3);
	expect(new Set(queries)).toEqual(new Set(effects));
	expect(await requests()).toBe("request\nrequest\n");
}, 20000);

it("受管插件同批先拒绝非法输入，后提交多行投影；强退重开不重发", async () => {
	const { run, effects, issued } = await fixture();
	const first = await run("projected");
	expect(first.code, first.stdout.slice(0, 120)).toBe(77);
	expect(issued).toEqual([{ item: "valid" }]);
	const next = await run("projected-recover", true);
	expect(next.code, next.stdout.slice(0, 120)).toBe(0);
	expect(next.stdout).toContain("operation_denied");
	expect(next.stdout).toContain("x\\n".repeat(2100));
	expect(next.stdout).toContain("Final answer");
	expect(effects).toHaveLength(1);
}, 20000);

it("合法多行短文本在工具提交后退出，原正文不会因默认行数裁剪导致误拒", async () => {
	const { run, effects } = await fixture();
	const first = await run("multiline");
	expect(first.code, first.stdout).toBe(77);
	const restored = await run("recover", true);
	expect(restored.code, restored.stdout.slice(0, 160)).toBe(0);
	expect(restored.stdout).toContain("Final answer");
	expect(effects).toHaveLength(1);
}, 20000);

it("普通插件提交后立即退出，重开恢复原开关而不重复调用 handler", async () => {
	const { run, requests, handlers } = await fixture();
	const initial = await run("effects");
	expect(initial.code, initial.stdout).toBe(77);
	const next = await run("effects-recover", true);
	expect(next.code, next.stdout).toBe(0);
	expect(next.stdout).toContain("Final answer");
	expect(next.stdout.match(/"role":"toolResult"/g)).toHaveLength(1);
	expect(await handlers()).toBe("render\n");
	expect(await requests()).toBe("request\nrequest\n");
}, 20000);

it("产品门拒绝已激活操作，不能调用宿主", async () => {
	const { run, effects } = await fixture();
	const result = await run("denied");
	expect(result.stdout).toContain("operation_denied");
	expect(effects).toEqual([]);
}, 15000);

it("显式继续后发出受管操作，强退只能认领该次原任务", async () => {
	const { run, effects, requests } = await fixture();
	const first = await run("continue");
	expect(first.code, first.stdout).toBe(77);
	const restored = await run("recover", true);
	expect(restored.stdout).toContain("Final answer");
	expect(effects).toHaveLength(1);
	expect(await requests()).toBe("request\nrequest\nrequest\n");
}, 20000);

it("工具 Entry 已提交、Generation 尚未结算时强退，重开只认原 Entry", async () => {
	const { run, effects, requests, issued } = await fixture();
	const first = await run("tool-committed");
	expect(issued).toEqual([{ item: "sample", quantity: 2 }]);
	for (const stage of ["revoked", "mismatch"]) {
		const denied = await run(stage, true);
		expect(denied.code).toBe(2);
		expect(denied.stdout).toContain(`operation_unknown:${effects[0]}`);
		expect(denied.stdout).not.toContain("unrelated result");
	}
	expect(await requests()).toBe("request\n");
	expect(first.code, first.stdout).toBe(77);
	const again = await run("recover", true);
	expect(again.stdout).toContain("Final answer");
	expect(again.stdout.match(/"role":"toolResult"/g)).toHaveLength(1);
	expect(effects).toHaveLength(1);
	expect(await requests()).toBe("request\nrequest\n");
}, 20000);

it.each(["lost", "committed"])(
	"%s 回执或通知丢失，重提不重复消费",
	async (stage) => {
		const { run, effects, requests } = await fixture();
		const first = await run(stage);
		expect(first.code, first.stdout).toBe(stage === "lost" ? 0 : 77);
		const again = await run("reopen", true);
		expect(again.stdout).toContain("Final answer");
		expect(again.stdout.match(/"role":"toolResult"/g)).toHaveLength(1);
		expect(effects).toHaveLength(1);
		expect(await requests()).toBe("request\nrequest\n");
	},
	20000,
);

it.each(["before", "unknown"])(
	"%s 未核实的效果不自动启动、补发或推进模型",
	async (stage) => {
		const { run, effects, requests } = await fixture();
		const first = await run(stage);
		expect(first.code, first.stdout).toBe(stage === "before" ? 77 : 2);
		if (stage === "unknown") expect(first.stdout).toContain(`operation_unknown:${effects[0]}`);
		const again = await run("reopen", true);
		expect(again.stdout).toContain("Unverified Durable operation");
		if (stage === "unknown") expect(again.stdout).toContain(`operation_unknown:${effects[0]}`);
		expect(effects).toHaveLength(stage === "before" ? 0 : 1);
		expect(await requests()).toBe("request\n");
	},
	20000,
);
