import type { WebContents } from "electron";
import { describe, expect, it } from "vitest";
import { captureWebContentsBitmap, measureImageDimensions } from "./capture-bitmap.js";

function buildMinimalPng(width: number, height: number): Buffer {
	const buf = Buffer.alloc(24);
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
	buf.writeUInt32BE(13, 8);
	buf.write("IHDR", 12, "ascii");
	buf.writeUInt32BE(width, 16);
	buf.writeUInt32BE(height, 20);
	return buf;
}

function buildMinimalJpeg(width: number, height: number): Buffer {
	return Buffer.from([
		0xff,
		0xd8, // SOI
		0xff,
		0xc0, // SOF0
		0x00,
		0x0b, // length = 11
		0x08, // precision
		(height >> 8) & 0xff,
		height & 0xff,
		(width >> 8) & 0xff,
		width & 0xff,
		0x01,
		0x01,
		0x11,
		0x00,
		0xff,
		0xd9, // EOI
	]);
}

function createFakeWebContents(options: {
	destroyed?: boolean;
	capturePageEmpty?: boolean;
	initiallyAttached?: boolean;
	cdpPayload?: { data?: string };
}) {
	let attached = options.initiallyAttached ?? false;
	const attachHistory: string[] = [];
	const commands: Array<{ method: string; params: unknown }> = [];
	const pngBytes = buildMinimalPng(640, 480);
	const jpegBytes = buildMinimalJpeg(320, 240);

	const wc = {
		isDestroyed: () => options.destroyed ?? false,
		capturePage: async () => ({
			isEmpty: () => options.capturePageEmpty ?? false,
			getSize: () => (options.capturePageEmpty ? { width: 0, height: 0 } : { width: 640, height: 480 }),
			toPNG: () => pngBytes,
			toJPEG: () => jpegBytes,
		}),
		debugger: {
			isAttached: () => attached,
			attach: (version: string) => {
				attached = true;
				attachHistory.push(`attach:${version}`);
			},
			detach: () => {
				attached = false;
				attachHistory.push("detach");
			},
			sendCommand: async (method: string, params?: unknown) => {
				commands.push({ method, params });
				return options.cdpPayload;
			},
		},
	} as unknown as WebContents;

	return {
		wc,
		isAttached: () => attached,
		attachHistory,
		commands,
		pngBase64: pngBytes.toString("base64"),
		jpegBase64: jpegBytes.toString("base64"),
	};
}

describe("captureWebContentsBitmap", () => {
	it("parses PNG and JPEG dimensions from binary headers", () => {
		expect(measureImageDimensions(buildMinimalPng(1280, 720), "png")).toEqual({ width: 1280, height: 720 });
		expect(measureImageDimensions(buildMinimalJpeg(800, 600), "jpeg")).toEqual({ width: 800, height: 600 });
	});

	it("uses capturePage fast path without attaching debugger when image is non-empty", async () => {
		const fake = createFakeWebContents({ capturePageEmpty: false });
		const result = await captureWebContentsBitmap(fake.wc, "png");
		expect(result).toEqual({ base64: fake.pngBase64, width: 640, height: 480 });
		expect(fake.attachHistory).toEqual([]);
		expect(fake.commands).toEqual([]);
	});

	it("falls back to CDP Page.captureScreenshot and detaches cleanly when capturePage returns empty", async () => {
		const cdpJpeg = buildMinimalJpeg(500, 350).toString("base64");
		const fake = createFakeWebContents({
			capturePageEmpty: true,
			initiallyAttached: false,
			cdpPayload: { data: cdpJpeg },
		});
		const result = await captureWebContentsBitmap(fake.wc, "jpeg", { quality: 80 });
		expect(result).toEqual({ base64: cdpJpeg, width: 500, height: 350 });
		expect(fake.attachHistory).toEqual(["attach:1.3", "detach"]);
		expect(fake.isAttached()).toBe(false);
		expect(fake.commands).toEqual([{ method: "Page.captureScreenshot", params: { format: "jpeg", quality: 80 } }]);
	});

	it("preserves an already-attached debugger session during CDP fallback", async () => {
		const cdpPng = buildMinimalPng(1024, 768).toString("base64");
		const fake = createFakeWebContents({
			capturePageEmpty: true,
			initiallyAttached: true,
			cdpPayload: { data: cdpPng },
		});
		const result = await captureWebContentsBitmap(fake.wc, "png");
		expect(result).toEqual({ base64: cdpPng, width: 1024, height: 768 });
		expect(fake.attachHistory).toEqual([]);
		expect(fake.isAttached()).toBe(true);
	});

	it("returns null safely when WebContents is destroyed", async () => {
		const fake = createFakeWebContents({ destroyed: true });
		expect(await captureWebContentsBitmap(fake.wc, "jpeg")).toBeNull();
	});
});
