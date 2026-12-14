import type { MediaDimensions, MediaFailure } from "@tengen-agent/capability-sdk";
import type { CustomImageFetch } from "./image-protocol-types.js";

export const DEFAULT_IMAGE_SIZE = "1024x1024";
export const REQUEST_TIMEOUT_MS = 300_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const ERROR_MESSAGE_MAX_LENGTH = 300;

export type ImageAuthHeaderMode = "bearer" | "x-goog-api-key";

const ASPECT_RATIO_SIZES: Readonly<Record<string, string>> = {
	"1:1": "1024x1024",
	"16:9": "1536x1024",
	"3:2": "1536x1024",
	"4:3": "1536x1024",
	"9:16": "1024x1536",
	"2:3": "1024x1536",
	"3:4": "1024x1536",
};

const STANDARD_GEMINI_RATIOS: ReadonlyArray<{ readonly label: string; readonly value: number }> = [
	{ label: "1:1", value: 1 },
	{ label: "16:9", value: 16 / 9 },
	{ label: "9:16", value: 9 / 16 },
	{ label: "4:3", value: 4 / 3 },
	{ label: "3:4", value: 3 / 4 },
	{ label: "3:2", value: 3 / 2 },
	{ label: "2:3", value: 2 / 3 },
	{ label: "21:9", value: 21 / 9 },
];

export function trimBaseUrl(baseUrl: string): string {
	return baseUrl.trim().replace(/\/+$/, "");
}

export function resolveImageSize(dimensions: MediaDimensions | undefined, aspectRatio: string | undefined): string {
	if (dimensions) return `${dimensions.width}x${dimensions.height}`;
	if (aspectRatio) {
		const trimmed = aspectRatio.trim();
		const mapped = ASPECT_RATIO_SIZES[trimmed];
		if (mapped) return mapped;
		const ratioMatch = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(trimmed);
		if (ratioMatch) {
			const w = Number(ratioMatch[1]);
			const h = Number(ratioMatch[2]);
			if (w > 0 && h > 0) {
				if (w > h) return "1536x1024";
				if (h > w) return "1024x1536";
			}
		}
	}
	return DEFAULT_IMAGE_SIZE;
}

export function resolveGeminiAspectRatio(
	aspectRatio: string | undefined,
	dimensions: MediaDimensions | undefined,
): string | undefined {
	if (aspectRatio?.trim()) return aspectRatio.trim();
	if (!dimensions) return undefined;
	const target = dimensions.width / dimensions.height;
	let best = STANDARD_GEMINI_RATIOS[0]!;
	let minDiff = Math.abs(target - best.value);
	for (const candidate of STANDARD_GEMINI_RATIOS.slice(1)) {
		const diff = Math.abs(target - candidate.value);
		if (diff < minDiff) {
			best = candidate;
			minDiff = diff;
		}
	}
	return best.label;
}

export function sniffMime(base64: string): string {
	const prefix = base64.slice(0, 24);
	if (prefix.startsWith("iVBORw0KGgo")) return "image/png";
	if (prefix.startsWith("/9j/")) return "image/jpeg";
	if (prefix.startsWith("UklGR")) return "image/webp";
	if (prefix.startsWith("R0lGOD")) return "image/gif";
	return "image/png";
}

export function extensionForMime(mimeType: string): string {
	if (mimeType === "image/jpeg") return "jpg";
	if (mimeType === "image/webp") return "webp";
	if (mimeType === "image/gif") return "gif";
	return "png";
}

export function mimeForOutputFormat(format: "png" | "webp" | "jpeg" | undefined): string | undefined {
	if (!format) return undefined;
	return `image/${format}`;
}

export function buildRequestHeaders(
	customHeaders: Record<string, string> | undefined,
	apiKey: string | undefined,
	options: { readonly contentType?: string; readonly authMode?: ImageAuthHeaderMode } = {},
): Record<string, string> {
	const authMode = options.authMode ?? "bearer";
	const result: Record<string, string> = {};
	let hasExplicitAuth = false;
	if (customHeaders) {
		for (const [key, value] of Object.entries(customHeaders)) {
			const lower = key.toLowerCase();
			if (lower === "authorization" || lower === "x-goog-api-key" || lower === "x-api-key") {
				hasExplicitAuth = true;
			}
			// multipart FormData 需要由 Fetch 自动带 boundary，不能被静态 Content-Type 覆盖。
			if (!options.contentType && lower === "content-type") continue;
			result[key] = value;
		}
	}
	if (apiKey && !hasExplicitAuth) {
		if (authMode === "x-goog-api-key") {
			result["x-goog-api-key"] = apiKey;
		} else {
			result.Authorization = `Bearer ${apiKey}`;
		}
	}
	if (options.contentType) {
		result["Content-Type"] = options.contentType;
	}
	return result;
}

/** 上游错误文本里若回显了 key 就抹掉，再截断；这段文字会进入工具结果与日志。 */
export function redact(text: string, apiKey: string | undefined): string {
	const cleaned = apiKey ? text.split(apiKey).join("***") : text;
	return cleaned.length > ERROR_MESSAGE_MAX_LENGTH ? `${cleaned.slice(0, ERROR_MESSAGE_MAX_LENGTH)}…` : cleaned;
}

export async function readUpstreamMessage(response: Response, apiKey: string | undefined): Promise<string> {
	const fallback = `HTTP ${response.status}`;
	try {
		const text = await response.text();
		try {
			const parsed = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown };
			const message =
				typeof parsed.error === "string"
					? parsed.error
					: typeof parsed.error?.message === "string"
						? parsed.error.message
						: typeof parsed.message === "string"
							? parsed.message
							: undefined;
			if (message) return redact(`${fallback}: ${message}`, apiKey);
		} catch {
			// 非 JSON 正文（如网关的 HTML 错误页）不回显，避免把整页塞给模型
		}
		return fallback;
	} catch {
		return fallback;
	}
}

export function httpFailure(status: number, message: string): MediaFailure {
	if (status === 401 || status === 403) return { code: "unauthenticated", message, retryable: false };
	if (status === 400 && /content|policy|safety|prohibited/i.test(message)) {
		return { code: "content-rejected", message, retryable: false };
	}
	if (status === 400 || status === 404 || status === 422) {
		return { code: "invalid-request", message, retryable: false };
	}
	return { code: "provider-failed", message, retryable: status === 429 || status >= 500 };
}

export async function downloadImage(
	fetchImpl: CustomImageFetch,
	imageUrl: string,
	baseUrl: string,
	apiKey: string | undefined,
	customHeaders: Record<string, string> | undefined,
	signal: AbortSignal,
	authMode: ImageAuthHeaderMode = "bearer",
): Promise<{ base64: string; mimeType: string }> {
	const target = new URL(imageUrl, `${baseUrl}/`);
	if (target.protocol !== "https:" && target.protocol !== "http:") {
		throw new Error("Image URL must use http or https");
	}
	// 只在同源时带凭据与自定义头，避免把凭据发给图片 CDN 等第三方域名。
	const sameOrigin = target.origin === new URL(baseUrl).origin;
	const response = await fetchImpl(target.toString(), {
		method: "GET",
		headers: sameOrigin ? buildRequestHeaders(customHeaders, apiKey, { authMode }) : {},
		signal: AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]),
	});
	if (!response.ok) throw new Error(`Image download returned HTTP ${response.status}`);
	const bytes = Buffer.from(await response.arrayBuffer());
	const header = response.headers.get("content-type")?.split(";")[0]?.trim();
	const base64 = bytes.toString("base64");
	return { base64, mimeType: header?.startsWith("image/") ? header : sniffMime(base64) };
}
