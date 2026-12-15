import { BedrockRuntimeClient, type BedrockRuntimeClientConfig } from "@aws-sdk/client-bedrock-runtime";
import { isSdkRouteBound, resolveSdkRoute } from "../../provider-fetch.js";
import { resolveProviderMaxAttempts } from "../retry-policy.js";
import type { BedrockOptions } from "./options.js";

export async function createBedrockClient(options: BedrockOptions): Promise<BedrockRuntimeClient> {
	const config: BedrockRuntimeClientConfig = {
		region: options.region,
		profile: options.profile,
		maxAttempts: resolveProviderMaxAttempts(options.maxRetries),
	};
	const fetch = options.fetch;
	const managed = isSdkRouteBound(fetch);
	if (typeof process !== "undefined" && (process.versions?.node || process.versions?.bun)) {
		config.region = config.region || process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION;
		if (process.env.AWS_BEDROCK_SKIP_AUTH === "1") {
			config.credentials = { accessKeyId: "dummy-access-key", secretAccessKey: "dummy-secret-key" };
		}
		if (managed || hasProxyEnvironment()) {
			const nodeHttpHandler = await import("@smithy/node-http-handler");
			const { ProxyAgent } = await import("proxy-agent");
			// AWS 会根据 region 或端点覆盖配置重新选址；只有 SDK 构造出请求后才知道真实目标。
			const agent = new ProxyAgent(managed ? { getProxyForUrl: (url) => bedrockProxy(fetch, url) } : undefined);
			config.requestHandler = new nodeHttpHandler.NodeHttpHandler({ httpAgent: agent, httpsAgent: agent });
		} else if (process.env.AWS_BEDROCK_FORCE_HTTP1 === "1") {
			const nodeHttpHandler = await import("@smithy/node-http-handler");
			config.requestHandler = new nodeHttpHandler.NodeHttpHandler();
		}
	} else if (managed) {
		throw new Error("Managed Bedrock transport requires Node.js");
	}
	return new BedrockRuntimeClient(config);
}

function bedrockProxy(fetch: BedrockOptions["fetch"], url: string): string {
	const route = resolveSdkRoute(fetch, url);
	if (!route) throw new Error("Missing Bedrock proxy route");
	if (route.proxyUrl === undefined) return "";
	if (!["http:", "https:"].includes(URL.parse(route.proxyUrl)?.protocol ?? "")) {
		throw new Error("Invalid Bedrock proxy configuration");
	}
	return route.proxyUrl;
}

function hasProxyEnvironment(): boolean {
	return Boolean(
		process.env.HTTP_PROXY ||
			process.env.HTTPS_PROXY ||
			process.env.NO_PROXY ||
			process.env.http_proxy ||
			process.env.https_proxy ||
			process.env.no_proxy,
	);
}
