import { expect, it } from "vitest";
import { imModelProxyEnv } from "./proxy-routing.js";

it("只向 IM 子进程传递应用代理模式和被排除的供应商 ID", () => {
	const providers = { local: { apiKey: "secret", useProxy: false }, remote: { useProxy: true }, other: {} };
	for (const mode of ["proxy", "invalid"] as const) {
		const env = imModelProxyEnv(mode, providers);
		expect(JSON.parse(env.TENGEN_IM_MODEL_PROXY ?? "null")).toEqual({ mode, excluded: ["local"] });
		expect(JSON.stringify(env)).not.toContain("secret");
	}
	expect(imModelProxyEnv("direct", providers)).toEqual({});
});
