import { expect, it } from "vitest";
import { sampleLegacySession } from "./legacy-sample.js";

it("旧后端性能样本完成十轮问答、取消在途请求，重开历史不再次调用模型", async () => {
	const sample = await sampleLegacySession();
	expect(sample.calls).toBe(11);
	expect(sample.growthBytes).toBeGreaterThan(10 * 1024);
	for (const value of Object.values(sample)) {
		expect(Number.isFinite(value)).toBe(true);
		expect(value).toBeGreaterThanOrEqual(0);
	}
}, 15_000);
