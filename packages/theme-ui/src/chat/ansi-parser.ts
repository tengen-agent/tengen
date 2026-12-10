import type { CSSProperties } from "react";

const ANSI_TOKEN_RE =
	/\u001b(?:\[([0-9:;<=>?]*[\x20-\x2f]*)([\x40-\x7e])|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[\x40-\x5f])/g;

/**
 * 终端 16 色直接消费宿主 `styles.css` 定义的 `--term-*` CSS 变量，保证深浅色主题自适应，
 * 同时为未注入终端变量的独立预览环境提供可读的暗色回退值。
 */
const ANSI_16_VARS: readonly string[] = [
	"var(--term-black, rgb(45, 48, 58))",
	"var(--term-red, rgb(237, 118, 118))",
	"var(--term-green, rgb(129, 199, 132))",
	"var(--term-yellow, rgb(229, 192, 123))",
	"var(--term-blue, rgb(122, 162, 247))",
	"var(--term-magenta, rgb(187, 154, 247))",
	"var(--term-cyan, rgb(125, 207, 255))",
	"var(--term-white, rgb(192, 197, 209))",
	"var(--term-bright-black, rgb(90, 95, 110))",
	"var(--term-bright-red, rgb(247, 145, 145))",
	"var(--term-bright-green, rgb(158, 216, 161))",
	"var(--term-bright-yellow, rgb(239, 210, 150))",
	"var(--term-bright-blue, rgb(151, 184, 255))",
	"var(--term-bright-magenta, rgb(205, 180, 250))",
	"var(--term-bright-cyan, rgb(160, 223, 255))",
	"var(--term-bright-white, rgb(230, 234, 243))",
];

export interface AnsiStyleState {
	readonly fg: string | null;
	readonly bg: string | null;
	readonly bgIndex: number | null;
	readonly bold: boolean;
	readonly dim: boolean;
	readonly italic: boolean;
	readonly underline: boolean;
	readonly strikethrough: boolean;
	readonly inverse: boolean;
}

export interface AnsiSegment {
	readonly text: string;
	readonly style: AnsiStyleState | null;
}

const EMPTY_STYLE: AnsiStyleState = {
	fg: null,
	bg: null,
	bgIndex: null,
	bold: false,
	dim: false,
	italic: false,
	underline: false,
	strikethrough: false,
	inverse: false,
};

export function hasAnsiEscape(text: string): boolean {
	return text.includes("\u001b");
}

/** 剥离所有 ANSI 转义序列，返回适合剪贴板复制、长度计算和纯文本匹配的文本。 */
export function stripAnsiText(text: string): string {
	if (!hasAnsiEscape(text)) return text;
	ANSI_TOKEN_RE.lastIndex = 0;
	return text.replace(ANSI_TOKEN_RE, "");
}

function color256ToCss(index: number): { readonly css: string; readonly paletteIndex: number | null } | null {
	if (!Number.isInteger(index) || index < 0 || index > 255) return null;
	if (index < 16) return { css: ANSI_16_VARS[index]!, paletteIndex: index };
	if (index < 232) {
		const cube = index - 16;
		const r = Math.floor(cube / 36);
		const g = Math.floor((cube % 36) / 6);
		const b = cube % 6;
		const toChannel = (value: number) => (value === 0 ? 0 : 55 + value * 40);
		return { css: `rgb(${toChannel(r)}, ${toChannel(g)}, ${toChannel(b)})`, paletteIndex: null };
	}
	const gray = 8 + (index - 232) * 10;
	return { css: `rgb(${gray}, ${gray}, ${gray})`, paletteIndex: null };
}

function clampByte(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.min(255, Math.round(value)));
}

function isStyleActive(style: AnsiStyleState): boolean {
	return (
		style.fg !== null ||
		style.bg !== null ||
		style.bold ||
		style.dim ||
		style.italic ||
		style.underline ||
		style.strikethrough ||
		style.inverse
	);
}

function parseSgrParams(raw: string): number[] {
	if (!raw) return [0];
	// 兼容 `38:2:R:G:B` / `38:5:N` 冒号分隔与常规 `;` 分隔写法。
	return raw.split(/[;:]/).map((token) => {
		if (!token) return 0;
		const parsed = Number.parseInt(token, 10);
		return Number.isNaN(parsed) ? 0 : parsed;
	});
}

function applySgr(params: readonly number[], current: AnsiStyleState): AnsiStyleState {
	let fg = current.fg;
	let bg = current.bg;
	let bgIndex = current.bgIndex;
	let bold = current.bold;
	let dim = current.dim;
	let italic = current.italic;
	let underline = current.underline;
	let strikethrough = current.strikethrough;
	let inverse = current.inverse;

	for (let i = 0; i < params.length; i += 1) {
		const code = params[i]!;
		if (code === 0) {
			fg = null;
			bg = null;
			bgIndex = null;
			bold = false;
			dim = false;
			italic = false;
			underline = false;
			strikethrough = false;
			inverse = false;
		} else if (code === 1) {
			bold = true;
		} else if (code === 2) {
			dim = true;
		} else if (code === 3) {
			italic = true;
		} else if (code === 4) {
			underline = true;
		} else if (code === 7) {
			inverse = true;
		} else if (code === 9) {
			strikethrough = true;
		} else if (code === 22) {
			bold = false;
			dim = false;
		} else if (code === 23) {
			italic = false;
		} else if (code === 24) {
			underline = false;
		} else if (code === 27) {
			inverse = false;
		} else if (code === 29) {
			strikethrough = false;
		} else if (code >= 30 && code <= 37) {
			fg = ANSI_16_VARS[code - 30]!;
		} else if (code === 38) {
			const mode = params[i + 1];
			if (mode === 5 && i + 2 < params.length) {
				const resolved = color256ToCss(params[i + 2]!);
				if (resolved) fg = resolved.css;
				i += 2;
			} else if (mode === 2 && i + 4 < params.length) {
				fg = `rgb(${clampByte(params[i + 2]!)}, ${clampByte(params[i + 3]!)}, ${clampByte(params[i + 4]!)})`;
				i += 4;
			}
		} else if (code === 39) {
			fg = null;
		} else if (code >= 40 && code <= 47) {
			bgIndex = code - 40;
			bg = ANSI_16_VARS[bgIndex]!;
		} else if (code === 48) {
			const mode = params[i + 1];
			if (mode === 5 && i + 2 < params.length) {
				const resolved = color256ToCss(params[i + 2]!);
				if (resolved) {
					bg = resolved.css;
					bgIndex = resolved.paletteIndex;
				}
				i += 2;
			} else if (mode === 2 && i + 4 < params.length) {
				bg = `rgb(${clampByte(params[i + 2]!)}, ${clampByte(params[i + 3]!)}, ${clampByte(params[i + 4]!)})`;
				bgIndex = null;
				i += 4;
			}
		} else if (code === 49) {
			bg = null;
			bgIndex = null;
		} else if (code >= 90 && code <= 97) {
			fg = ANSI_16_VARS[code - 90 + 8]!;
		} else if (code >= 100 && code <= 107) {
			bgIndex = code - 100 + 8;
			bg = ANSI_16_VARS[bgIndex]!;
		}
	}

	return { fg, bg, bgIndex, bold, dim, italic, underline, strikethrough, inverse };
}

/** 将带 ANSI 转义序列的文本解析为样式片段列表；非 SGR 控制序列会被安全吞掉。 */
export function parseAnsiSegments(text: string): readonly AnsiSegment[] {
	if (!text) return [];
	if (!hasAnsiEscape(text)) return [{ text, style: null }];

	const segments: AnsiSegment[] = [];
	let state: AnsiStyleState = EMPTY_STYLE;
	let lastIndex = 0;

	ANSI_TOKEN_RE.lastIndex = 0;
	for (let match = ANSI_TOKEN_RE.exec(text); match !== null; match = ANSI_TOKEN_RE.exec(text)) {
		if (match.index > lastIndex) {
			segments.push({
				text: text.slice(lastIndex, match.index),
				style: isStyleActive(state) ? state : null,
			});
		}
		const csiParams = match[1];
		const csiFinal = match[2];
		if (csiFinal === "m" && csiParams !== undefined) {
			state = applySgr(parseSgrParams(csiParams), state);
		}
		lastIndex = match.index + match[0].length;
	}

	if (lastIndex < text.length) {
		segments.push({
			text: text.slice(lastIndex),
			style: isStyleActive(state) ? state : null,
		});
	}

	return segments;
}

/** 将 ANSI 片段按换行切分为逐行片段数组，保留跨行延续的终端样式状态。 */
export function splitAnsiSegmentsByLine(segments: readonly AnsiSegment[]): readonly (readonly AnsiSegment[])[] {
	const lines: AnsiSegment[][] = [[]];
	for (const segment of segments) {
		const parts = segment.text.replace(/\r\n/g, "\n").split("\n");
		for (let i = 0; i < parts.length; i += 1) {
			if (i > 0) lines.push([]);
			const part = parts[i]!;
			if (part.length > 0) {
				lines[lines.length - 1]!.push({ text: part, style: segment.style });
			}
		}
	}
	return lines;
}

/** 按可见字符上限截取前 N 个可见字符，不会从 ANSI 转义序列中间截断。 */
export function sliceAnsiSegmentsByChars(segments: readonly AnsiSegment[], maxChars: number): readonly AnsiSegment[] {
	if (maxChars <= 0) return [];
	const result: AnsiSegment[] = [];
	let remaining = maxChars;
	for (const segment of segments) {
		if (remaining <= 0) break;
		if (segment.text.length <= remaining) {
			result.push(segment);
			remaining -= segment.text.length;
		} else {
			result.push({ text: segment.text.slice(0, remaining), style: segment.style });
			remaining = 0;
		}
	}
	return result;
}

/** 将若干行 ANSI 片段重新拼回连续片段（插入 `\n`）。 */
export function joinAnsiSegmentLines(lines: readonly (readonly AnsiSegment[])[]): readonly AnsiSegment[] {
	const result: AnsiSegment[] = [];
	for (let i = 0; i < lines.length; i += 1) {
		if (i > 0) result.push({ text: "\n", style: null });
		result.push(...lines[i]!);
	}
	return result;
}

export function ansiStyleToCss(style: AnsiStyleState): CSSProperties {
	const css: CSSProperties = {};
	if (style.inverse) {
		css.color = style.bg ?? "var(--background)";
		css.backgroundColor = style.fg ?? "var(--foreground)";
		css.borderRadius = "2px";
	} else {
		if (style.fg) {
			css.color = style.fg;
		} else if (style.bg) {
			// Vitest `RUN` 等仅设背景色未设前景色的徽章：深色背景配亮字，其余终端背景配宿主底色以保对比度。
			css.color = style.bgIndex === 0 ? ANSI_16_VARS[15] : "var(--background)";
		}
		if (style.bg) {
			css.backgroundColor = style.bg;
			css.borderRadius = "2px";
		}
	}
	if (style.bold) css.fontWeight = 600;
	if (style.dim) css.opacity = 0.6;
	if (style.italic) css.fontStyle = "italic";
	if (style.underline && style.strikethrough) css.textDecoration = "underline line-through";
	else if (style.underline) css.textDecoration = "underline";
	else if (style.strikethrough) css.textDecoration = "line-through";
	return css;
}
