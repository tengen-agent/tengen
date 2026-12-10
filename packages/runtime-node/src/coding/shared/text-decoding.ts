import stripAnsi from "strip-ansi";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateTail } from "./truncation.js";

const ANSI_SGR_RE = /\u001b\[[0-9;:]*m/g;
const TRAILING_INCOMPLETE_ESCAPE_RE = /\u001b(?:\[[0-9:;<=>?]*[\x20-\x2f]*|\][^\u0007\u001b]*(?:\u001b)?)?$/;
const MAX_PENDING_ESCAPE_CHARS = 256;
const DETAILS_BUDGET_RESERVE_BYTES = 1024;
const MIN_ANSI_DETAIL_BUDGET_BYTES = 1024;

export interface TerminalOutputStreamNormalizer {
	push(chunk: string): string;
	flush(): string;
}

export function decodeTextBuffer(buffer: Buffer): string {
	try {
		new TextDecoder("utf-8", { fatal: true }).decode(buffer);
		return buffer.toString("utf-8");
	} catch {
		return new TextDecoder("gb18030").decode(buffer);
	}
}

export function sanitizeBinaryOutput(value: string): string {
	return Array.from(value)
		.filter((character) => {
			const code = character.codePointAt(0);
			if (code === undefined) return false;
			if (code === 0x09 || code === 0x0a || code === 0x0d) return true;
			if (code <= 0x1f) return false;
			return code < 0xfff9 || code > 0xfffb;
		})
		.join("");
}

/** 剥离所有 ANSI 转义与不可打印控制字符并规范换行，生成面向模型与纯文本读者的输出。 */
export function stripTerminalOutput(value: string): string {
	return sanitizeBinaryOutput(stripAnsi(value)).replace(/\r/g, "");
}

/**
 * 保留合法的 ANSI SGR 样式序列（颜色、粗体、背景等），剥离非 SGR 终端控制码（光标移动、清屏、OSC）
 * 与二进制控制字符，供桌面端卡片安全渲染终端高亮。
 */
export function sanitizeTerminalOutput(value: string): string {
	const normalized = value.replace(/\r\n/g, "\n").replace(/\r/g, "");
	if (!normalized.includes("\u001b")) return sanitizeBinaryOutput(normalized);

	let result = "";
	let lastIndex = 0;
	ANSI_SGR_RE.lastIndex = 0;
	for (let match = ANSI_SGR_RE.exec(normalized); match !== null; match = ANSI_SGR_RE.exec(normalized)) {
		if (match.index > lastIndex) {
			result += sanitizeBinaryOutput(stripAnsi(normalized.slice(lastIndex, match.index)));
		}
		result += match[0];
		lastIndex = match.index + match[0].length;
	}
	if (lastIndex < normalized.length) {
		result += sanitizeBinaryOutput(stripAnsi(normalized.slice(lastIndex)));
	}
	return result;
}

/**
 * 流式终端输出归一化器：缓存 chunk 末尾可能被拆断的 ANSI 转义序列，避免跨 chunk 切碎 `\x1b[32m`
 * 导致后续 chunk 头部露出 `[32m` 碎片。
 */
export function createTerminalOutputStreamNormalizer(mode: "ansi" | "plain" = "ansi"): TerminalOutputStreamNormalizer {
	const normalize = mode === "ansi" ? sanitizeTerminalOutput : stripTerminalOutput;
	let pending = "";

	return {
		push(chunk: string): string {
			if (!chunk) return "";
			const combined = pending + chunk;
			pending = "";
			const trailing = findTrailingIncompleteEscape(combined);
			if (trailing.length > 0 && trailing.length <= MAX_PENDING_ESCAPE_CHARS) {
				pending = trailing;
				const ready = combined.slice(0, combined.length - trailing.length);
				return ready ? normalize(ready) : "";
			}
			return normalize(combined);
		},
		flush(): string {
			if (!pending) return "";
			const remaining = pending;
			pending = "";
			return normalize(remaining);
		},
	};
}

/** 按字符数截尾并剔除切点开头可能遗留的半截 SGR 序列（例如 `[46m` 或 `46m`）。 */
export function sliceTerminalOutputTail(value: string, maxChars: number): string {
	if (value.length <= maxChars) return value;
	const cutIndex = value.length - maxChars;
	const tail = value.slice(cutIndex);
	return dropLeadingBrokenSgr(value, cutIndex, tail);
}

/**
 * 在不挤爆 `result-policy` 内联字节预算的前提下，为 `details.ansiOutput` 生成带 SGR 颜色的展示文本。
 * 无颜色输出返回 `undefined`，避免无意义的重复载荷。
 */
export function buildAnsiOutputDetail(
	terminalText: string,
	plainOutputBytes: number,
	maxInlineBudgetBytes: number = DEFAULT_MAX_BYTES,
): string | undefined {
	if (!terminalText.includes("\u001b")) return undefined;
	const remainingBudget = maxInlineBudgetBytes - plainOutputBytes - DETAILS_BUDGET_RESERVE_BYTES;
	if (remainingBudget < MIN_ANSI_DETAIL_BUDGET_BYTES) return undefined;
	if (Buffer.byteLength(terminalText, "utf-8") <= remainingBudget) return terminalText;
	const truncated = truncateTail(terminalText, { maxBytes: remainingBudget, maxLines: DEFAULT_MAX_LINES });
	if (!truncated.content.includes("\u001b")) return undefined;
	const cutIndex = terminalText.length - truncated.content.length;
	return dropLeadingBrokenSgr(terminalText, cutIndex, truncated.content);
}

function findTrailingIncompleteEscape(text: string): string {
	const lastEsc = text.lastIndexOf("\u001b");
	if (lastEsc === -1) return "";
	const tail = text.slice(lastEsc);
	const match = TRAILING_INCOMPLETE_ESCAPE_RE.exec(tail);
	return match ? match[0] : "";
}

function dropLeadingBrokenSgr(fullText: string, cutIndex: number, tail: string): string {
	if (cutIndex <= 0) return tail;
	const lookbehindStart = Math.max(0, cutIndex - 64);
	const prefix = fullText.slice(lookbehindStart, cutIndex);
	const lastEsc = prefix.lastIndexOf("\u001b");
	if (lastEsc === -1) return tail;
	const between = prefix.slice(lastEsc + 1);
	if (between.includes("m")) return tail;
	if (between === "") return tail.replace(/^\[[0-9;:]*m/, "");
	if (/^\[[0-9;:]*$/.test(between)) return tail.replace(/^[0-9;:]*m/, "");
	return tail;
}
