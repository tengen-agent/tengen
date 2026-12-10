import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { BrowserRect } from "../../shared/builtin-browser.js";

const HOST_PORT_PATTERN = /^(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|(?:[a-zA-Z0-9-]+\.)+[a-zA-Z0-9-]+):\d+(?:[/?#]|$)/i;
const SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const EXTERNAL_URL_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:"]);

export type NavigationTargetResult =
	| { ok: true; url: string; localPath: string | null }
	| { ok: false; error: "INVALID_URL" | "LOCAL_FILE_NOT_ALLOWED" };

/**
 * 将地址栏输入的 HTTP/HTTPS 网址规整为标准 URL。
 * - 支持 `localhost:3000`、`127.0.0.1:8080` 与裸域名自动补协议（本地回环默认 `http://`，其余 `https://`）。
 * - 拒绝 `javascript:`、`data:` 等非 HTTP(S) 协议。
 */
export function normalizeHttpUrl(raw: string): string | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const hasScheme = SCHEME_PATTERN.test(trimmed);
	const isHostPort = HOST_PORT_PATTERN.test(trimmed);
	const isLoopback = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(trimmed);
	const candidate = hasScheme && !isHostPort ? trimmed : `${isLoopback || isHostPort ? "http" : "https"}://${trimmed}`;
	try {
		const parsed = new URL(candidate);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		return parsed.toString();
	} catch {
		return null;
	}
}

export function isAllowedHttpUrl(raw: string): boolean {
	try {
		const parsed = new URL(raw);
		return parsed.protocol === "http:" || parsed.protocol === "https:";
	} catch {
		return false;
	}
}

export function parseAllowedExternalUrl(raw: string): string | null {
	try {
		const parsed = new URL(raw);
		if (!EXTERNAL_URL_PROTOCOLS.has(parsed.protocol)) return null;
		return parsed.toString();
	} catch {
		return null;
	}
}

function rootBoundary(root: string): string {
	return root.endsWith(sep) ? root : `${root}${sep}`;
}

export function isPathWithinRoot(targetPath: string, root: string): boolean {
	try {
		const realRoot = realpathSync(resolve(root));
		const realPath = realpathSync(resolve(targetPath));
		return realPath === realRoot || realPath.startsWith(rootBoundary(realRoot));
	} catch {
		const resolvedRoot = resolve(root);
		const resolvedPath = resolve(targetPath);
		return resolvedPath === resolvedRoot || resolvedPath.startsWith(rootBoundary(resolvedRoot));
	}
}

function resolveExistingRegularFile(candidate: string): string | null {
	try {
		const real = realpathSync(resolve(candidate));
		return statSync(real).isFile() ? real : null;
	} catch {
		return null;
	}
}

export function fileUrlToLocalPath(raw: string): string | null {
	try {
		const parsed = new URL(raw);
		if (parsed.protocol !== "file:") return null;
		if (parsed.hostname && parsed.hostname.toLowerCase() !== "localhost") return null;
		return fileURLToPath(parsed);
	} catch {
		return null;
	}
}

function looksLikeLocalFileInput(trimmed: string): boolean {
	if (/^file:/i.test(trimmed)) return true;
	if (isAbsolute(trimmed)) return true;
	if (/^[a-zA-Z]:[\\/]/.test(trimmed)) return true;
	if (/^\.{1,2}[\\/]/.test(trimmed)) return true;
	return false;
}

/**
 * 解析工作空间边界内的本地文件（用于 Agent 预览工具与相对路径输入）。
 * 通过 realpath 校验防止符号链接逃逸出工作空间根目录。
 */
export function resolveWorkspaceLocalFile(raw: string, workspaceRoot: string | null): string | null {
	const trimmed = raw.trim();
	if (!trimmed || !workspaceRoot || /^ssh:\/\//i.test(workspaceRoot)) return null;
	let candidate: string | null = null;
	if (/^file:/i.test(trimmed)) {
		candidate = fileUrlToLocalPath(trimmed);
	} else if (isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
		candidate = trimmed;
	} else if (/^\.{1,2}[\\/]/.test(trimmed) || /\.(?:html?|xhtml|svg|pdf|txt|md)$/i.test(trimmed)) {
		candidate = resolve(workspaceRoot, trimmed);
	}
	if (!candidate) return null;
	if (!isPathWithinRoot(candidate, workspaceRoot)) return null;
	const real = resolveExistingRegularFile(candidate);
	return real && isPathWithinRoot(real, workspaceRoot) ? real : null;
}

/**
 * 解析用户地址栏请求的本地文件：
 * - 显式 `file://` URL 或绝对路径允许打开本机已存在的普通文件；
 * - 相对路径限制在当前工作空间内。
 */
export function resolveBrowserLocalFile(raw: string, workspaceRoot: string | null): string | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	if (/^file:/i.test(trimmed)) {
		const candidate = fileUrlToLocalPath(trimmed);
		return candidate ? resolveExistingRegularFile(candidate) : null;
	}
	if (isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
		return resolveExistingRegularFile(trimmed);
	}
	return resolveWorkspaceLocalFile(trimmed, workspaceRoot);
}

export function resolveNavigationTarget(
	raw: string,
	workspaceRoot: string | null,
	options: { workspaceOnlyLocalFiles?: boolean } = {},
): NavigationTargetResult {
	const trimmed = raw.trim();
	if (!trimmed) return { ok: false, error: "INVALID_URL" };

	const localPath = options.workspaceOnlyLocalFiles
		? resolveWorkspaceLocalFile(trimmed, workspaceRoot)
		: resolveBrowserLocalFile(trimmed, workspaceRoot);
	if (localPath) {
		return { ok: true, url: pathToFileURL(localPath).toString(), localPath };
	}
	if (looksLikeLocalFileInput(trimmed)) {
		return { ok: false, error: "LOCAL_FILE_NOT_ALLOWED" };
	}
	const httpUrl = normalizeHttpUrl(trimmed);
	if (!httpUrl) return { ok: false, error: "INVALID_URL" };
	return { ok: true, url: httpUrl, localPath: null };
}

/**
 * 将渲染进程 CSS 像素坐标按主窗口 `uiZoomFactor` 换算为窗口 DIP 坐标。
 * 主窗口缩放后渲染进程测得的占位洞 1 CSS px 对应 `scale` 个 DIP。
 */
export function scaleGuestRect(rect: BrowserRect, scale: number): BrowserRect {
	if (!Number.isFinite(scale) || scale <= 0 || scale === 1) return rect;
	return {
		x: rect.x * scale,
		y: rect.y * scale,
		width: rect.width * scale,
		height: rect.height * scale,
	};
}

/**
 * 将目标矩形夹紧在容器范围内并取整，保证原生视图永不溢出覆盖标题栏或对话区。
 */
export function clampGuestBounds(container: BrowserRect, rect: BrowserRect): BrowserRect | null {
	const x = Math.max(container.x, rect.x);
	const y = Math.max(container.y, rect.y);
	const right = Math.min(container.x + container.width, rect.x + rect.width);
	const bottom = Math.min(container.y + container.height, rect.y + rect.height);
	const width = Math.floor(right - x);
	const height = Math.floor(bottom - y);
	if (width < 1 || height < 1) return null;
	return {
		x: Math.floor(x),
		y: Math.floor(y),
		width,
		height,
	};
}

export function extractOrigin(url: string): string | null {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		return parsed.origin;
	} catch {
		return null;
	}
}
