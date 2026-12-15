import type { ModelsConfig } from "../models/model-settings-service.js";

/** Windows IM 的 Agent 以纯 Node 启动。代理 URL 已由进程继承，此处只补传排除项和无效状态。 */
export function imModelProxyEnv(
	mode: "direct" | "proxy" | "invalid" | undefined,
	providers: ModelsConfig["providers"],
): Record<string, string> {
	if (mode !== "proxy" && mode !== "invalid") return {};
	const excluded = Object.entries(providers)
		.filter(([, provider]) => provider.useProxy === false)
		.map(([id]) => id);
	return { TENGEN_IM_MODEL_PROXY: JSON.stringify({ mode, excluded }) };
}
