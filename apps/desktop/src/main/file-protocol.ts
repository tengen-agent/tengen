import { extname } from "node:path";
import { protocol } from "electron";
import { FILE_PROTOCOL_SCHEME } from "../shared/file-protocol.js";

export { FILE_PROTOCOL_PRIVILEGE } from "./bootstrap/privileged-schemes.js";

import {
	MANAGED_PREVIEW_HEADERS,
	openProtocolPreviewSource,
	type ProtocolPreviewSource,
} from "./filesystem/protocol-preview-source.js";

/**
 * 静态文件协议（ADR-0027）：把校验过的本地文件路径映射为可直接作 iframe/img/script
 * src 的 URL。与媒体流协议（tengen-media://，query 参数承载路径）刻意不同：本协议
 * **pathname 直接承载绝对路径**——HTML 内相对引用的 css/js/图片按所在目录天然解析
 * 正确，无需改写 HTML。凡需「整页带资源地预览项目内 HTML」走本协议。
 *
 * URL 形态：tengen-file://local/<绝对路径>
 */

const FILE_MIME: Record<string, string> = {
	html: "text/html; charset=utf-8",
	htm: "text/html; charset=utf-8",
	css: "text/css; charset=utf-8",
	js: "text/javascript; charset=utf-8",
	mjs: "text/javascript; charset=utf-8",
	json: "application/json; charset=utf-8",
	xml: "application/xml; charset=utf-8",
	txt: "text/plain; charset=utf-8",
	md: "text/plain; charset=utf-8",
	svg: "image/svg+xml",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	avif: "image/avif",
	ico: "image/x-icon",
	woff: "font/woff",
	woff2: "font/woff2",
	ttf: "font/ttf",
	otf: "font/otf",
	webmanifest: "application/manifest+json",
	wasm: "application/wasm",
	mp4: "video/mp4",
	webm: "video/webm",
	mp3: "audio/mpeg",
	wav: "audio/wav",
	ogg: "audio/ogg",
};

/** 协议处理的主体，与 Electron 的注册解耦以便测试。 */
export async function handleFileRequest(request: Request): Promise<Response> {
	let source: ProtocolPreviewSource | null;
	try {
		let filePath = decodeURIComponent(new URL(request.url).pathname);
		// URL pathname adds a leading slash to drive-letter paths and SSH URIs.
		if (/^\/[A-Za-z]:\//.test(filePath) || filePath.startsWith("/ssh://")) filePath = filePath.slice(1);
		source = await openProtocolPreviewSource(filePath, "file");
	} catch {
		return new Response("Forbidden", { status: 403 });
	}
	if (!source) return new Response("Not found", { status: 404 });
	const ext = extname(source.path).slice(1).toLowerCase();
	return new Response(source.size === 0 ? null : source.stream(0, source.size - 1), {
		status: 200,
		headers: {
			...(source.managedMimeType ? MANAGED_PREVIEW_HEADERS : {}),
			"Content-Type": source.managedMimeType ?? FILE_MIME[ext] ?? "application/octet-stream",
			"Content-Length": String(source.size),
			"Access-Control-Allow-Origin": "*",
		},
	});
}

export function registerFileProtocolHandler(): void {
	protocol.handle(FILE_PROTOCOL_SCHEME, handleFileRequest);
}
