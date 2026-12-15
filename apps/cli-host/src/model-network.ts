import type { ProxyConfig } from "@tengen/ai";
import { createModelNetwork, type ModelNetwork } from "@tengen/runtime-node/host";
import { z } from "zod";

const snapshot = z.object({ mode: z.enum(["proxy", "invalid"]), excluded: z.array(z.string()) });

function inheritedApplicationProxy(env: NodeJS.ProcessEnv, valid: boolean): ProxyConfig {
	// 口令只从已有子进程代理环境读取，不再写入 RPC 参数或快照。
	const url = valid ? URL.parse(env.HTTPS_PROXY ?? env.https_proxy ?? "") : null;
	if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
		return { enabled: true, protocol: "http", host: "", port: 0 };
	}
	return {
		enabled: true,
		protocol: url.protocol === "https:" ? "https" : "http",
		host: url.hostname,
		port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
		username: decodeURIComponent(url.username),
		password: decodeURIComponent(url.password),
	};
}

export function createCliNetwork(env: NodeJS.ProcessEnv): ModelNetwork {
	const raw = env.TENGEN_IM_MODEL_PROXY;
	if (raw === undefined) return createModelNetwork({ env });
	try {
		const { mode, excluded } = snapshot.parse(JSON.parse(raw));
		return createModelNetwork({
			env,
			proxy: inheritedApplicationProxy(env, mode === "proxy"),
			useProxy: (provider) => !excluded.includes(provider),
		});
	} catch {
		throw new Error("Invalid IM model proxy snapshot");
	}
}
