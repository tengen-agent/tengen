import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { isSshProjectUri } from "@tengen/ssh-transport";
import { assertPathReadableForPreview } from "./filesystem-service.js";
import { openManagedResourcePreview, type PreviewTransport } from "./managed-resource-preview.js";
import { openRemoteMediaSource } from "./remote-filesystem.js";

export interface ProtocolPreviewSource {
	readonly path: string;
	readonly size: number;
	readonly managedMimeType?: string;
	stream(start: number, end: number): ReadableStream;
}

/** Managed responses can contain SVG. Never let a navigation turn preview bytes into active content. */
export const MANAGED_PREVIEW_HEADERS = {
	"Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
	"X-Content-Type-Options": "nosniff",
};

/** Missing sources return null; authorization errors propagate to the protocol's 403 response. */
export async function openProtocolPreviewSource(
	rawPath: string,
	transport: PreviewTransport,
): Promise<ProtocolPreviewSource | null> {
	if (isSshProjectUri(rawPath)) {
		if (transport === "media") return openRemoteMediaSource(rawPath);
		assertPathReadableForPreview(rawPath);
		return openRemoteMediaSource(rawPath).catch(() => null);
	}
	const path = resolve(rawPath);
	const managed = await openManagedResourcePreview(rawPath, transport).catch((error: unknown) => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	});
	if (managed === null) return null;
	if (managed) {
		const { handle, size, mimeType } = managed;
		// Both protocols return an empty body without starting a stream for zero bytes.
		if (size === 0) await handle.close();
		return {
			path,
			size,
			managedMimeType: mimeType,
			stream: (start, end) => Readable.toWeb(handle.createReadStream({ start, end })) as ReadableStream,
		};
	}
	assertPathReadableForPreview(path);
	const stats = await stat(path).catch(() => null);
	if (!stats?.isFile()) return null;
	return {
		path,
		size: stats.size,
		stream: (start, end) => Readable.toWeb(createReadStream(path, { start, end })) as ReadableStream,
	};
}
