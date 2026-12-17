import { expect, it } from "vitest";
import { sampleDurableSession } from "./durable-sample.js";

it("Durable 性能样本完成十轮问答并取消在途请求，离线和重开历史一致且不重放", async () => {
	const sample = await sampleDurableSession();
	expect(sample.calls).toBe(11);
	expect(sample.growthBytes).toBeGreaterThan(10 * 1024);
	for (const value of Object.values(sample)) {
		expect(Number.isFinite(value)).toBe(true);
		expect(value).toBeGreaterThanOrEqual(0);
	}
}, 15_000);
