import { type Clipboard, ClipboardItem, clipboard, type NativeImage, nativeImage } from "electron";

export interface ImageClipboardDependencies {
	clipboard: Pick<Clipboard, "write">;
	nativeImage: { createFromDataURL(dataUrl: string): NativeImage };
	platform: NodeJS.Platform;
}

const DEFAULT_DEPENDENCIES: ImageClipboardDependencies = { clipboard, nativeImage, platform: process.platform };

/** 在更改系统剪贴板前准备好 PNG，避免 macOS 剪贴板历史工具读到空内容。 */
export async function writeClipboardImage(
	dataUrl: string,
	dependencies: ImageClipboardDependencies = DEFAULT_DEPENDENCIES,
): Promise<void> {
	const header = /^data:(image\/[a-z0-9.+-]+);base64,/i.exec(dataUrl);
	if (!header) throw new Error("Invalid image data URL");
	const image = dependencies.nativeImage.createFromDataURL(dataUrl);
	if (image.isEmpty()) throw new Error("Image data URL decoded to an empty image");
	const png =
		header[1].toLowerCase() === "image/png" ? Buffer.from(dataUrl.slice(header[0].length), "base64") : image.toPNG();
	const format =
		dependencies.platform === "darwin" ? 'electron application/osclipboard;format="public.png"' : "image/png";
	await dependencies.clipboard.write([
		new ClipboardItem({ [format]: new Blob([new Uint8Array(png)], { type: "image/png" }) }),
	]);
}
