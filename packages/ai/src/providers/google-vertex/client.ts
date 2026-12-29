import { GoogleGenAI } from "@google/genai";
import { AI_ERROR_CODES, AIError } from "../../protocol/index.js";
import type { ModelCallRequest } from "../../runtime/language-model-adapter.js";
import { resolveProviderMaxRetries } from "../retry-policy.js";
import type { GoogleVertexOptions } from "./options.js";

const API_VERSION = "v1";

export function createGoogleVertexClient(request: ModelCallRequest<"google-vertex", GoogleVertexOptions>): GoogleGenAI {
	const { model, options } = request;
	const headers = model.headers || options?.headers ? { ...model.headers, ...options?.headers } : undefined;
	// Retry outside the SDK so its final response parser can preserve error details.
	resolveProviderMaxRetries(options?.maxRetries);
	const project = options?.project || process.env.GOOGLE_CLOUD_PROJECT || process.env.GCLOUD_PROJECT;
	const location = options?.location || process.env.GOOGLE_CLOUD_LOCATION;
	if (!project || !location) {
		const message = !project
			? "Vertex AI requires a project ID. Set GOOGLE_CLOUD_PROJECT/GCLOUD_PROJECT or pass project in options."
			: "Vertex AI requires a location. Set GOOGLE_CLOUD_LOCATION or pass location in options.";
		throw new AIError(AI_ERROR_CODES.INVALID_REQUEST, message, {
			phase: "resolve",
			provider: model.provider,
			modelId: model.id,
		});
	}
	return new GoogleGenAI({
		vertexai: true,
		project,
		location,
		apiVersion: API_VERSION,
		httpOptions: {
			...(options?.fetch ? { fetch: options.fetch } : {}),
			...(headers ? { headers } : {}),
		},
	});
}
