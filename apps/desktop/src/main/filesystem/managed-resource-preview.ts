import { isAbsolute, relative, sep } from "node:path";
import { getTengenHomePath } from "@tengen/action-rpc";
import { cachedImagePreviewMime } from "../image-cache/image-cache-service.js";
import { pluginBlobPreviewMime } from "../plugins/plugin-storage-service.js";
import { openManagedPreviewFile } from "./managed-preview-file.js";

export type PreviewTransport = "file" | "media";

const BLOB_MEDIA_TYPE =
	/^(?:image\/(?:png|jpeg|gif|webp|avif|bmp|x-icon|svg\+xml)|audio\/(?:mpeg|wav|ogg|flac|mp4|aac|webm|opus)|video\/(?:mp4|webm|quicktime|ogg))$/;

function directoryMatches(actual: string | undefined, expected: string): boolean {
	return (process.platform === "win32" ? actual?.toLowerCase() : actual) === expected;
}

/** Only unrecognized resources can fall back to the ordinary project/home preview policy. */
export async function openManagedResourcePreview(path: string, transport: PreviewTransport) {
	const rel = relative(getTengenHomePath(), path);
	if (isAbsolute(rel) || rel.startsWith(`..${sep}`)) return undefined;
	const parts = rel.split(sep);
	const [root, owner, name, blob] = parts;
	const cache = directoryMatches(root, "image-cache");
	const pluginBlob = directoryMatches(root, "plugin-data") && directoryMatches(name, "blobs");
	if (!cache && !pluginBlob) return undefined;
	if (
		!isAbsolute(path) ||
		path.split(/[\\/]/).includes("..") ||
		(process.platform === "win32" && !/^[a-z]:[\\/]/i.test(path))
	) {
		throw new Error("Invalid managed path");
	}
	let mimeType: string | undefined;
	if (cache && parts.length === 3) {
		mimeType = cachedImagePreviewMime(owner, name);
	} else if (pluginBlob && transport === "media" && parts.length === 4) {
		mimeType = await pluginBlobPreviewMime(owner, blob);
		if (!BLOB_MEDIA_TYPE.test(mimeType)) throw new Error("Unsupported blob media type");
	}
	if (!mimeType) throw new Error("Not a previewable resource");
	return { ...(await openManagedPreviewFile(parts)), mimeType };
}
