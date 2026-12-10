import type { WebContents } from "electron";
import { BUILTIN_BROWSER_CDP_PROTOCOL } from "./browser-cdp.js";
import { getElectronModule } from "./electron-runtime.js";

export interface CapturedWebContentsBitmap {
	base64: string;
	width: number;
	height: number;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readPngDimensions(buffer: Buffer): { width: number; height: number } | null {
	if (buffer.length < 24 || !buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
	const width = buffer.readUInt32BE(16);
	const height = buffer.readUInt32BE(20);
	return width > 0 && height > 0 ? { width, height } : null;
}

function readJpegDimensions(buffer: Buffer): { width: number; height: number } | null {
	if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
	let offset = 2;
	while (offset + 4 <= buffer.length) {
		if (buffer[offset] !== 0xff) {
			offset += 1;
			continue;
		}
		while (offset < buffer.length && buffer[offset] === 0xff) {
			offset += 1;
		}
		if (offset >= buffer.length) break;
		const marker = buffer[offset] ?? 0;
		offset += 1;
		if (marker === 0xd9 || marker === 0xda) break;
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
		if (offset + 2 > buffer.length) break;
		const segmentLength = buffer.readUInt16BE(offset);
		if (segmentLength < 2 || offset + segmentLength > buffer.length) break;
		const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
		if (isSof && offset + 7 <= buffer.length) {
			const height = buffer.readUInt16BE(offset + 3);
			const width = buffer.readUInt16BE(offset + 5);
			return width > 0 && height > 0 ? { width, height } : null;
		}
		offset += segmentLength;
	}
	return null;
}

export function measureImageDimensions(
	buffer: Buffer,
	format: "png" | "jpeg",
): { width: number; height: number } | null {
	const parsed = format === "png" ? readPngDimensions(buffer) : readJpegDimensions(buffer);
	if (parsed) return parsed;
	try {
		const size = getElectronModule().nativeImage.createFromBuffer(buffer).getSize();
		return size.width > 0 && size.height > 0 ? size : null;
	} catch {
		return null;
	}
}

/**
 * 抓取 WebContents 当前视口位图：
 * - 优先走 `wc.capturePage()`（可见态下零调试器开销）；
 * - 当视图停放在离屏不可见 `BrowserBackingHost` 或宿主窗口隐藏导致 `capturePage()` 返回空图时，
 *   自动回退到 CDP `Page.captureScreenshot`，并在原本未附着时及时 `detach()` 保持干净。
 */
export async function captureWebContentsBitmap(
	wc: WebContents,
	format: "png" | "jpeg" = "jpeg",
	options: { quality?: number } = {},
): Promise<CapturedWebContentsBitmap | null> {
	if (wc.isDestroyed()) return null;
	const quality = options.quality ?? 80;

	const image = await wc.capturePage();
	if (wc.isDestroyed()) return null;
	if (!image.isEmpty()) {
		const size = image.getSize();
		if (size.width > 0 && size.height > 0) {
			const base64 = format === "png" ? image.toPNG().toString("base64") : image.toJPEG(quality).toString("base64");
			return { base64, width: size.width, height: size.height };
		}
	}

	const dbg = wc.debugger;
	if (!dbg || wc.isDestroyed()) return null;
	const wasAttached = dbg.isAttached();
	if (!wasAttached) {
		dbg.attach(BUILTIN_BROWSER_CDP_PROTOCOL);
	}
	try {
		const result = (await dbg.sendCommand(
			"Page.captureScreenshot",
			format === "png" ? { format: "png" } : { format: "jpeg", quality },
		)) as { data?: string } | undefined;
		if (wc.isDestroyed() || typeof result?.data !== "string" || result.data.length === 0) {
			return null;
		}
		const size = measureImageDimensions(Buffer.from(result.data, "base64"), format);
		if (!size) return null;
		return { base64: result.data, width: size.width, height: size.height };
	} finally {
		if (!wasAttached && !wc.isDestroyed() && dbg.isAttached()) {
			try {
				dbg.detach();
			} catch {
				// Ignore already-detached debugger
			}
		}
	}
}
