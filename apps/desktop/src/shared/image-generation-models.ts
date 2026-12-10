import type { ImageGenerationProtocol } from "../preload/api-types/models.js";

/**
 * 仅用于图片生成的专用端点 API 类型。
 *
 * 与对话 API（openai-completions / openai-responses / google-generative-ai 等）区分：
 * - 这些端点/模型只注册到媒体生成服务，不进入对话模型选择器与 coding-agent 对话 ModelRegistry；
 * - 新增模型时自动默认勾选「支持文生图」，并在模型编辑表单中隐藏仅对对话模型有意义的字段。
 */
export const IMAGE_ONLY_MODEL_APIS = ["openai-images", "google-gemini-images"] as const;

export type ImageOnlyModelApi = (typeof IMAGE_ONLY_MODEL_APIS)[number];

const IMAGE_ONLY_MODEL_API_SET = new Set<string>(IMAGE_ONLY_MODEL_APIS);

export function isImageOnlyModelApi(api: string | undefined): api is ImageOnlyModelApi {
	return typeof api === "string" && IMAGE_ONLY_MODEL_API_SET.has(api.trim().toLowerCase());
}

export const IMAGE_GENERATION_PROTOCOL_OPTIONS: readonly {
	readonly value: ImageGenerationProtocol;
	readonly label: string;
}[] = [
	{ value: "openai-images", label: "OpenAI Images (/images/generations)" },
	{ value: "google-gemini", label: "Google Gemini (:generateContent)" },
	{ value: "openai-responses", label: "OpenAI Responses (/responses)" },
];
