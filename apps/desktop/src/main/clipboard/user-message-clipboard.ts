import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { type Clipboard, ClipboardItem, clipboard, type NativeImage, nativeImage } from "electron";
import {
	extractTengenUserMessageClipboardImages,
	isTengenUserMessageClipboardHtml,
	USER_MESSAGE_CLIPBOARD_ATTRIBUTE,
	USER_MESSAGE_CLIPBOARD_IMAGE_ATTRIBUTE,
	USER_MESSAGE_CLIPBOARD_VERSION,
	type UserMessageClipboardImageSource,
	type UserMessageClipboardPasteResult,
	type UserMessageClipboardReadResult,
	type UserMessageClipboardWriteRequest,
} from "../../shared/clipboard.js";
import { assertPathReadableForPreview } from "../filesystem/filesystem-service.js";
import { persistImageCache } from "../image-cache/image-cache-service.js";

interface NativeImageFactory {
	createFromDataURL(dataUrl: string): NativeImage;
}

export interface UserMessageClipboardDependencies {
	clipboard: Pick<Clipboard, "write">;
	nativeImage: NativeImageFactory;
	readFile(path: string): Promise<Buffer>;
	assertPathReadable(path: string): void;
}

const DEFAULT_DEPENDENCIES: UserMessageClipboardDependencies = {
	clipboard,
	nativeImage,
	readFile,
	assertPathReadable: assertPathReadableForPreview,
};

const MIME_TYPE_BY_EXTENSION: Readonly<Record<string, string>> = {
	".bmp": "image/bmp",
	".gif": "image/gif",
	".ico": "image/x-icon",
	".jpeg": "image/jpeg",
	".jpg": "image/jpeg",
	".png": "image/png",
	".svg": "image/svg+xml",
	".webp": "image/webp",
};

const SAFE_RASTER_MIME_TYPES = new Set([
	"image/bmp",
	"image/gif",
	"image/jpeg",
	"image/png",
	"image/webp",
	"image/x-icon",
]);

function escapeHtml(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

export function createUserMessageClipboardHtml(text: string, imageDataUrls: readonly string[]): string {
	const images = imageDataUrls
		.map((dataUrl) => `<img ${USER_MESSAGE_CLIPBOARD_IMAGE_ATTRIBUTE}="" src="${escapeHtml(dataUrl)}" alt="">`)
		.join("");
	return `<div ${USER_MESSAGE_CLIPBOARD_ATTRIBUTE}="${USER_MESSAGE_CLIPBOARD_VERSION}"><pre>${escapeHtml(text)}</pre>${images}</div>`;
}

function decodeImageDataUrl(
	dataUrl: string,
	dependencies: UserMessageClipboardDependencies,
): { dataUrl: string; image: NativeImage } {
	const match = /^data:(image\/[a-z0-9.+-]+);base64,[a-z0-9+/=\r\n]+$/i.exec(dataUrl);
	if (!match) throw new Error("Invalid image data URL");
	const image = dependencies.nativeImage.createFromDataURL(dataUrl);
	if (image.isEmpty()) throw new Error("Image data URL decoded to an empty image");
	return {
		// Raster data is already safe inside an escaped src attribute. SVG and unknown
		// image formats still normalize through NativeImage so markup cannot cross IPC.
		dataUrl: SAFE_RASTER_MIME_TYPES.has(match[1].toLowerCase()) ? dataUrl : image.toDataURL(),
		image,
	};
}

async function resolveImageSource(
	source: UserMessageClipboardImageSource,
	dependencies: UserMessageClipboardDependencies,
): Promise<{ dataUrl: string; image: NativeImage }> {
	if (source.kind === "data-url") return decodeImageDataUrl(source.dataUrl, dependencies);
	dependencies.assertPathReadable(source.path);
	const mimeType = MIME_TYPE_BY_EXTENSION[extname(source.path).toLowerCase()];
	if (!mimeType) throw new Error("Unsupported clipboard image path");
	const bytes = await dependencies.readFile(source.path);
	return decodeImageDataUrl(`data:${mimeType};base64,${bytes.toString("base64")}`, dependencies);
}

/** Write one atomic multi-format clipboard entry for Tengen and external rich-text editors. */
export async function writeUserMessageClipboard(
	request: UserMessageClipboardWriteRequest,
	dependencies: UserMessageClipboardDependencies = DEFAULT_DEPENDENCIES,
): Promise<void> {
	const decodedImages = await Promise.all(request.images.map((source) => resolveImageSource(source, dependencies)));
	const item = new ClipboardItem({
		"text/plain": request.text,
		"text/html": createUserMessageClipboardHtml(
			request.text,
			decodedImages.map(({ dataUrl }) => dataUrl),
		),
		...(decodedImages[0]
			? { "image/png": new Blob([new Uint8Array(decodedImages[0].image.toPNG())], { type: "image/png" }) }
			: {}),
	});
	await dependencies.clipboard.write([item]);
}

/** 从同一项读取文本与标记，外部 HTML 不传给渲染进程。 */
export async function readUserMessageClipboard(
	dependencies: Pick<Clipboard, "read"> = clipboard,
): Promise<UserMessageClipboardReadResult | null> {
	const item = (await dependencies.read()).find((entry) => entry.types.includes("text/html"));
	if (!item) return null;
	const html = await (await item.getType("text/html")).text();
	if (!isTengenUserMessageClipboardHtml(html)) return null;
	const text = item.types.includes("text/plain") ? await (await item.getType("text/plain")).text() : "";
	return { text, html };
}

export interface UserMessageClipboardPasteDependencies {
	clipboard: Pick<Clipboard, "read">;
	persistImages: typeof persistImageCache;
	createId(): string;
}

const DEFAULT_PASTE_DEPENDENCIES: UserMessageClipboardPasteDependencies = {
	clipboard,
	persistImages: persistImageCache,
	createId: randomUUID,
};

export async function pasteUserMessageClipboard(
	sessionId: string,
	dependencies: UserMessageClipboardPasteDependencies = DEFAULT_PASTE_DEPENDENCIES,
): Promise<UserMessageClipboardPasteResult | null> {
	const richMessage = await readUserMessageClipboard(dependencies.clipboard);
	if (!richMessage) return null;
	const encodedImages = extractTengenUserMessageClipboardImages(richMessage.html);
	if (encodedImages.length === 0) return null;
	const images = await dependencies.persistImages(
		sessionId,
		encodedImages.map((image) => ({ id: dependencies.createId(), data: image.data, mimeType: image.mimeType })),
	);
	return images.length > 0 ? { text: richMessage.text, images } : null;
}
