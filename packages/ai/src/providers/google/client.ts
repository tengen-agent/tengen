import { GoogleGenAI, type HttpOptions } from "@google/genai";
import { getEnvApiKey } from "../../env-api-keys.js";
import { requireProviderCredential } from "../../provider-kit/index.js";
import type { ModelCallRequest } from "../../runtime/language-model-adapter.js";
import { resolveProviderMaxRetries } from "../retry-policy.js";
import type { GoogleOptions } from "./options.js";

export function createGoogleClient(request: ModelCallRequest<"google-generative-ai", GoogleOptions>): GoogleGenAI {
	const { model, options } = request;
	const httpOptions: HttpOptions = {};
	if (options?.fetch) httpOptions.fetch = options.fetch;
	// Validate here even though retries run at our adapter boundary. @google/genai's
	// retry wrapper discards the final status and response body before parsing it.
	resolveProviderMaxRetries(options?.maxRetries);
	if (model.baseUrl) {
		httpOptions.baseUrl = model.baseUrl;
		httpOptions.apiVersion = "";
	}
	if (model.headers || options?.headers) httpOptions.headers = { ...model.headers, ...options?.headers };
	return new GoogleGenAI({
		// 显式关闭 Vertex 模式，避免宿主机 GOOGLE_GENAI_USE_VERTEXAI=true 劫持自定义 Gemini 端点。
		vertexai: false,
		apiKey: requireProviderCredential(model, options?.apiKey ?? getEnvApiKey(model.provider)),
		httpOptions,
	});
}
