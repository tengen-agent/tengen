import { access, link, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createLocalFileUrl } from "../../shared/file-protocol.js";
import { handleFileRequest } from "../file-protocol.js";
import {
	cleanupOldImageCaches,
	persistImageCache,
	persistImageFileCache,
	persistPastedText,
} from "../image-cache/image-cache-service.js";
import { createEphemeralMediaUrl, handleMediaRequest } from "../media-protocol.js";
import { getPluginBlobRef, putPluginBlob } from "../plugins/plugin-storage-service.js";
import {
	allowProjectRoot,
	readFilesystemBinaryFile,
	readFilesystemFile,
	writeFilesystemFile,
} from "./filesystem-service.js";

const dirs = await vi.hoisted(async () => {
	const { randomUUID } = await import("node:crypto");
	const { join } = await import("node:path");
	const root = join(process.cwd(), `.preview-${randomUUID()}`);
	return { root, home: join(root, "数据 #1"), user: join(root, "user") };
});
vi.mock("node:os", async (original) => ({ ...(await original<object>()), homedir: () => dirs.user }));
vi.mock("@tengen/action-rpc", async (original) => ({
	...(await original<object>()),
	getTengenHomePath: () => dirs.home,
}));
vi.mock("electron", () => ({ protocol: {}, app: { getPath: () => dirs.user, getAppPath: () => dirs.root } }));
vi.mock("../ssh/ssh-runtime.js", () => ({ getSshConnection: () => undefined }));
afterAll(async () => rm(dirs.root, { recursive: true, force: true }));

const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const png = Buffer.from(data, "base64");
const image = { id: "photo", mimeType: "image/png", data };
const cache = join(dirs.home, "image-cache");
const plugins = join(dirs.home, "plugin-data");

function file(path: string) {
	return handleFileRequest(new Request(createLocalFileUrl(path)));
}
function media(path: string) {
	return handleMediaRequest(new Request(`tengen-media://local/stream?path=${encodeURIComponent(path)}`));
}
async function expectImage(response: Response) {
	expect(response.status).toBe(200);
	expect(response.headers.get("Content-Type")).toBe("image/png");
	expect(response.headers.get("Content-Length")).toBe(String(png.length));
	expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
}

describe("外置数据目录中的受管理预览", () => {
	it("草稿长文本在图片缓存清理后仍可只读预览，不授予同目录其他文件权限", async () => {
		const paste = await persistPastedText("draft", "pasted-1", "大段日志");
		if (!paste) throw new Error("missing pasted text");
		await cleanupOldImageCaches(Date.now() + 9 * 86400000);
		await expect(readFilesystemFile(paste.path)).resolves.toEqual({ content: "大段日志", encoding: "utf8" });
		await expect(writeFilesystemFile(paste.path, "changed")).rejects.toThrow(/outside/);
		await expect(readFilesystemFile(join(dirs.home, "pasted-text", "draft", "other.txt"))).rejects.toThrow();
	});

	it("粘贴到草稿后可显示缩略图、打开大图，不授予普通读取或项目写入权限", async () => {
		const [draft] = await persistImageFileCache("draft", [
			{ ...image, source: { kind: "bytes", data: Uint8Array.from(png).buffer } },
		]);
		await expectImage(await file(draft.path));
		await expectImage(await media(draft.path));
		await expect(readFilesystemBinaryFile(draft.path)).rejects.toThrow(/outside/);
		await expect(writeFilesystemFile(draft.path, "changed")).rejects.toThrow(/outside/);
		expect(await readFile(draft.path)).toEqual(png);
	});

	it.each(["appshot", "browser-capture", "session-1"])("%s 截图与消息可重复取图，清理后返回 404", async (bucket) => {
		const [capture] = await persistImageCache(bucket, [image]);
		await expectImage(await media(capture.path));
		await expectImage(await file(capture.path));
		await rm(capture.path);
		expect((await file(capture.path)).status).toBe(404);
	});

	it("生图和历史引用以存储记录为准，不接受 URL 伪造 MIME；支持范围请求", async () => {
		const blob = await putPluginBlob("image-gen", { ...image, id: "photo.v1" });
		const url = new URL(blob.url);
		url.searchParams.set("mime", "text/html");
		await expectImage(await handleMediaRequest(new Request(url)));
		const history = await getPluginBlobRef("image-gen", blob.id);
		if (!history) throw new Error("missing history");
		await expectImage(await handleMediaRequest(new Request(history.url)));
		const partial = await handleMediaRequest(new Request(history.url, { headers: { Range: "bytes=2-9" } }));
		expect(partial.status).toBe(206);
		expect(partial.headers.get("Content-Range")).toBe(`bytes 2-9/${png.length}`);
		expect(Buffer.from(await partial.arrayBuffer())).toEqual(png.subarray(2, 10));
		const path = join(plugins, "image-gen", "blobs", "photo.v1.blob");
		expect((await file(path)).status).toBe(403);
		await expect(readFilesystemBinaryFile(path)).rejects.toThrow(/outside/);
	});

	it("可打开旧版扩展名 Blob，拒绝不匹配的记录和非媒体类型", async () => {
		const root = join(plugins, "legacy");
		const path = join(root, "blobs", "asset.png");
		const metadata = join(root, "blob-metadata", "asset.json");
		await mkdir(join(root, "blobs"), { recursive: true });
		await mkdir(join(root, "blob-metadata"));
		await writeFile(path, png);
		await writeFile(metadata, JSON.stringify({ extension: "png", mimeType: "image/png" }));
		await expectImage(await media(path));
		await writeFile(metadata, JSON.stringify({ path: "blobs/other.png", mimeType: "image/png" }));
		expect((await media(path)).status).toBe(403);
		await writeFile(metadata, JSON.stringify({ extension: "png", mimeType: "text/html" }));
		expect((await media(path)).status).toBe(403);
		await writeFile(metadata, "null");
		expect((await media(path)).status).toBe(403);
	});

	it("查询不存在的 Blob 不创建目录或触发旧插件迁移", async () => {
		const path = join(plugins, "absent", "blobs", "item.blob");
		expect((await media(path)).status).toBe(404);
		await expect(access(join(plugins, "absent"))).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("截图文本、脚本、内部存储、相似前缀和外部文件没有新增权限", async () => {
		for (const path of [
			join(cache, "appshot", "shot.md"),
			join(cache, "draft", "script.js"),
			join(cache, "draft", "nested", "a.png"),
			join(`${cache}-other`, "draft", "photo.png"),
			join(plugins, "private", ".storage", "objects", "a.bin"),
			join(plugins, "private", "blob-metadata", "a.json"),
			join(dirs.home, "settings.json"),
			join(dirs.root, "outside.png"),
		]) {
			expect((await file(path)).status).toBe(403);
			expect((await media(path)).status).toBe(403);
		}
	});

	it("拒绝通过符号链接或 Windows 目录联接越出缓存和插件目录", async () => {
		const outside = join(dirs.root, "outside");
		await mkdir(outside, { recursive: true });
		await writeFile(join(outside, "shot.png"), png);
		await mkdir(cache, { recursive: true });
		await symlink(outside, join(cache, "linked"), "junction");
		expect((await file(join(cache, "linked", "shot.png"))).status).toBe(403);
		const plugin = join(plugins, "linked");
		await mkdir(join(plugin, "blobs"), { recursive: true });
		await writeFile(join(plugin, "blobs", "shot.blob"), png);
		await writeFile(join(outside, "shot.json"), JSON.stringify({ mimeType: "image/png" }));
		await symlink(outside, join(plugin, "blob-metadata"), "junction");
		expect((await media(join(plugin, "blobs", "shot.blob"))).status).toBe(403);
	});

	it("SVG 只能以受限响应返回，查询参数不能开启主动内容", async () => {
		const [svg] = await persistImageCache("svg", [
			{ id: "vector", mimeType: "image/svg+xml", data: Buffer.from("<svg/>").toString("base64") },
		]);
		for (const response of [await file(svg.path), await media(svg.path)]) {
			expect(response.headers.get("Content-Type")).toBe("image/svg+xml");
			expect(response.headers.get("Content-Security-Policy")).toContain("sandbox;");
			expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
			expect(await response.text()).toBe("<svg/>");
		}
	});

	it("空媒体的后缀请求不打开无效范围流，令牌不能覆盖记录类型", async () => {
		const blob = await putPluginBlob("video", { id: "empty", data: "", mimeType: "video/mp4" });
		const path = join(plugins, "video", "blobs", `${blob.id}.blob`);
		const token = createEphemeralMediaUrl(path, "text/html");
		const response = await handleMediaRequest(new Request(token, { headers: { Range: "bytes=-1" } }));
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Type")).toBe("video/mp4");
		expect(await response.text()).toBe("");
	});

	it("拒绝带上级目录的请求，不能在受管校验失败后回退到普通授权", async () => {
		const [shot] = await persistImageCache("checked", [image]);
		allowProjectRoot(join(cache, "checked"));
		const path = `${cache}/other/../checked/photo.png`;
		expect((await media(path)).status).toBe(403);
		await expectImage(await media(shot.path));
	});

	it("硬链接不能把其他文件伪装成缓存图片", async () => {
		const original = join(dirs.root, "private.txt");
		const bucket = join(cache, "hardlink");
		await mkdir(bucket, { recursive: true });
		await writeFile(original, "private");
		const target = join(bucket, "photo.png");
		await link(original, target);
		expect((await file(target)).status).toBe(403);
		expect((await media(target)).status).toBe(403);
	});

	it("普通用户目录中的文件仍可预览，过期令牌仍为 410", async () => {
		await mkdir(dirs.user, { recursive: true });
		const path = join(dirs.user, "normal.png");
		await writeFile(path, png);
		await expectImage(await file(path));
		await expectImage(await media(path));
		const expired = createEphemeralMediaUrl(path, "image/png", -1);
		expect((await handleMediaRequest(new Request(expired))).status).toBe(410);
	});
});
