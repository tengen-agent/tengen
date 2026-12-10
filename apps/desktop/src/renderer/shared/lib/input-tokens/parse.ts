import { isAttachmentPath, isImagePath } from "./paths";
import { toTokenPath } from "./serialize";
import type { InputSegment, LegacyPromptRef, ParsedInput } from "./types";

/**
 * 行内 token 扫描：`@skill:名字` / `@mcp:服务名[/工具名]` / `@/abs/path`。
 * 只在词首（行首或空白后）起匹配，`a@b.com`、代码里的 `arr@idx` 不会被误认。
 *
 * 裸写形式排除全角句读——中文里 `@/a/b.ts。还有` 没有空白可依，
 * 只能靠这些字符断开路径（文件名中出现它们的情况可忽略；真有就加引号）。
 */
const BARE = String.raw`[^\s"。，、；：！？（）【】「」『』]+`;
const LEGACY_BARE_PATH_RE = new RegExp(`^${BARE}$`);
const TOKEN_RE = new RegExp(`(?<=^|\\s)@(?:(skill|mcp):(?:"([^"]*)"|(${BARE}))|(?:"([^"]*)"|(${BARE})))`, "g");

/** 裸路径末尾的半角句读；它们属于句子而不属于路径。 */
const TRAILING_PUNCTUATION = /[,;:!?)\]]+$/;

/** 旧格式：行首 `/skill:name`（旧会话里的 `/scene:name` 按 skill 展示），其后紧跟一个换行。 */
const LEGACY_REF_RE = /^\/(skill|scene):([^\r\n]+)\r?\n?([\s\S]*)$/;

/** 旧格式：紧随其后的 `@<绝对路径>` 整行。 */
const LEGACY_FILE_RE = /^@([^\r\n]+)\r?\n([\s\S]*)$/;

export interface ParseInputSegmentsOptions {
	/**
	 * 已知的结构化附件路径（例如持久化的 `message.attachments`）。
	 * 仅用于精准识别旧会话里未加引号的带空格附件前缀行，不对未知文本做整行贪婪匹配。
	 */
	readonly knownAttachmentPaths?: readonly string[];
}

export interface LegacyUserPrefixes {
	readonly legacyRef: LegacyPromptRef | null;
	readonly paths: string[];
	readonly body: string;
}

function pushText(segments: InputSegment[], text: string): void {
	if (text === "") return;
	const last = segments[segments.length - 1];
	if (last?.kind === "text") {
		last.text += text;
		return;
	}
	segments.push({ kind: "text", text });
}

function pushPath(segments: InputSegment[], path: string): void {
	if (isImagePath(path)) {
		segments.push({ kind: "image", path });
		return;
	}
	segments.push({ kind: "file", path });
}

function isLegacyAttachmentLine(path: string, knownPaths: ReadonlySet<string> | null): boolean {
	if (!isAttachmentPath(path)) return false;
	if (knownPaths?.has(toTokenPath(path))) return true;
	// 无已知附件上下文时，只有整行是单个无空白/无引号/无句读的裸路径才按旧格式前缀剥离；
	// 含同行正文（如 `@C:/a.mp4 问题描述`）、多 token 或引号包裹的新格式行一律交回 scanInline 精确切分。
	return LEGACY_BARE_PATH_RE.test(path) && !TRAILING_PUNCTUATION.test(path);
}

/** 剥离旧会话的行首前缀，返回还原出的 token 与剩余正文。 */
export function parseLegacyUserPrefixes(text: string, options?: ParseInputSegmentsOptions): LegacyUserPrefixes {
	let remaining = text;
	let legacyRef: LegacyPromptRef | null = null;
	const paths: string[] = [];
	const knownPaths = options?.knownAttachmentPaths?.length
		? new Set(options.knownAttachmentPaths.map(toTokenPath))
		: null;

	const refMatch = remaining.match(LEGACY_REF_RE);
	if (refMatch) {
		legacyRef = { kind: "skill", name: refMatch[2].trim() };
		remaining = refMatch[3];
	}

	while (true) {
		const fileMatch = remaining.match(LEGACY_FILE_RE);
		if (!fileMatch) break;
		const rawLine = fileMatch[1];
		// 行首 `@` 后紧跟空白不是附件前缀（如 `@ /foo`）。
		if (/^\s/.test(rawLine)) break;
		const path = rawLine.trimEnd();
		// 手敲的多行 `@something` 或新格式「行首文件标签 + 同行正文」不是旧附件前缀行，交给 scanInline 处理。
		if (!isLegacyAttachmentLine(path, knownPaths)) break;
		paths.push(path);
		remaining = fileMatch[2];
	}

	return { legacyRef, paths, body: remaining };
}

/** `服务名/工具名` 按第一个 `/` 切开；没有工具名时引用整个服务。 */
function connectorSegment(body: string): InputSegment {
	const slash = body.indexOf("/");
	if (slash <= 0) return { kind: "connector", name: body };
	const tool = body.slice(slash + 1);
	const name = body.slice(0, slash);
	return tool ? { kind: "connector", name, tool } : { kind: "connector", name };
}

/** 扫描正文中的行内 token；不认识的 `@…` 原样留作文本。 */
function scanInline(body: string, segments: InputSegment[]): void {
	let cursor = 0;
	TOKEN_RE.lastIndex = 0;
	for (let match = TOKEN_RE.exec(body); match !== null; match = TOKEN_RE.exec(body)) {
		const [raw, namespace, quotedName, bareName, quotedPath, barePath] = match;
		const start = match.index;

		if (namespace !== undefined) {
			const name = quotedName ?? bareName ?? "";
			if (name === "") continue;
			pushText(segments, body.slice(cursor, start));
			segments.push(namespace === "mcp" ? connectorSegment(name) : { kind: "skill", name });
			cursor = start + raw.length;
			continue;
		}

		if (quotedPath !== undefined) {
			if (!isAttachmentPath(quotedPath)) continue;
			pushText(segments, body.slice(cursor, start));
			pushPath(segments, quotedPath);
			cursor = start + raw.length;
			continue;
		}

		if (barePath === undefined) continue;
		const trailing = barePath.match(TRAILING_PUNCTUATION)?.[0] ?? "";
		const path = trailing ? barePath.slice(0, barePath.length - trailing.length) : barePath;
		if (!isAttachmentPath(path)) continue;
		pushText(segments, body.slice(cursor, start));
		pushPath(segments, path);
		cursor = start + raw.length - trailing.length;
	}
	pushText(segments, body.slice(cursor));
}

/**
 * 把一段消息文本切成「文本 + 行内 token」。
 * 输入框反序列化、用户气泡渲染、重编辑回填三处共用这一个实现。
 */
export function parseInputSegments(text: string, options?: ParseInputSegmentsOptions): ParsedInput {
	const { legacyRef, paths, body } = parseLegacyUserPrefixes(text, options);
	const segments: InputSegment[] = [];
	for (const path of paths) pushPath(segments, path);
	scanInline(body, segments);
	return { segments, legacyRef };
}
