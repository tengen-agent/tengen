import type { NativeImage } from "electron";
import { describe, expect, it, vi } from "vitest";
import { type ImageClipboardDependencies, writeClipboardImage } from "./image-clipboard";

vi.mock("electron", () => ({
	clipboard: {},
	nativeImage: {},
	ClipboardItem: class {
		constructor(readonly data: Record<string, Blob>) {}
	},
}));

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
const PNG_URL = `data:image/png;base64,${PNG_BYTES.toString("base64")}`;
const REENCODED = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9]);

function setup(platform: NodeJS.Platform, empty = false) {
	const batches: Electron.ClipboardItem[][] = [];
	const image = { isEmpty: () => empty, toPNG: () => REENCODED } as unknown as NativeImage;
	const dependencies: ImageClipboardDependencies = {
		clipboard: {
			write: async (items) => {
				batches.push(items);
			},
		},
		nativeImage: { createFromDataURL: () => image },
		platform,
	};
	return { batches, dependencies };
}

describe("writeClipboardImage", () => {
	it.each([
		["darwin", PNG_URL, 'electron application/osclipboard;format="public.png"', PNG_BYTES],
		["darwin", "data:image/jpeg;base64,/9j/AAE=", 'electron application/osclipboard;format="public.png"', REENCODED],
		["win32", PNG_URL, "image/png", PNG_BYTES],
		["linux", "data:image/jpeg;base64,/9j/AAE=", "image/png", REENCODED],
	] as const)("writes prepared PNG bytes atomically on %s", async (platform, source, format, expected) => {
		const { batches, dependencies } = setup(platform);
		await writeClipboardImage(source, dependencies);
		expect(batches).toHaveLength(1);
		const [items] = batches;
		expect(items).toHaveLength(1);
		const { data } = items[0] as unknown as { data: Record<string, Blob> };
		expect(Object.keys(data)).toEqual([format]);
		expect(Buffer.from(await data[format].arrayBuffer())).toEqual(expected);
	});

	it("rejects bad input without touching the clipboard", async () => {
		const invalid = setup("darwin");
		await expect(writeClipboardImage("data:text/plain;base64,AA==", invalid.dependencies)).rejects.toThrow(
			"Invalid image data URL",
		);
		const empty = setup("darwin", true);
		await expect(writeClipboardImage(PNG_URL, empty.dependencies)).rejects.toThrow("decoded to an empty image");
		expect(invalid.batches).toEqual([]);
		expect(empty.batches).toEqual([]);
	});
});
