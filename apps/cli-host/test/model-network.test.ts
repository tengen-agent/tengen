import { expect, it } from "vitest";
import { createCliNetwork } from "../src/model-network.js";

it("Windows IM 缺失代理凭据来源或配置无效时拒绝公网出站", async () => {
	for (const mode of ["proxy", "invalid"]) {
		const network = createCliNetwork({ TENGEN_IM_MODEL_PROXY: JSON.stringify({ mode, excluded: [] }) });
		try {
			await expect(network.fetchFor("model")("https://provider.invalid")).rejects.toThrow(/invalid/i);
		} finally {
			await network.dispose();
		}
	}
});

it("拒绝畸形的 IM 代理快照，错误不回显内容", () => {
	expect(() => createCliNetwork({ TENGEN_IM_MODEL_PROXY: "secret" })).toThrow(/^Invalid IM model proxy snapshot$/);
});
