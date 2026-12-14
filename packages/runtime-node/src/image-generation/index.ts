import type { ImageGenerationProtocol, ImageProtocolAdapter } from "./image-protocol-types.js";
import { googleGeminiProtocolAdapter } from "./protocols/google-gemini-adapter.js";
import { openAiImagesProtocolAdapter } from "./protocols/openai-images-adapter.js";
import { openAiResponsesImageProtocolAdapter } from "./protocols/openai-responses-adapter.js";

export {
	type CustomImageFetch,
	DEFAULT_IMAGE_GENERATION_PROTOCOL,
	IMAGE_GENERATION_PROTOCOLS,
	type ImageGenerationProtocol,
	type ImageProtocolAdapter,
	type ImageProtocolGenerateContext,
	type ImageProtocolGenerateOutcome,
	isImageGenerationProtocol,
	type ResolvedImageAsset,
} from "./image-protocol-types.js";
export { redact as redactImageError } from "./image-provider-http.js";

const adapters: Readonly<Record<ImageGenerationProtocol, ImageProtocolAdapter>> = {
	"openai-images": openAiImagesProtocolAdapter,
	"google-gemini": googleGeminiProtocolAdapter,
	"openai-responses": openAiResponsesImageProtocolAdapter,
};

export function getImageProtocolAdapter(protocol: ImageGenerationProtocol): ImageProtocolAdapter {
	return adapters[protocol];
}
