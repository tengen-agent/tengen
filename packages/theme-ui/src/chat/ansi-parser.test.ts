import { describe, expect, it } from "vitest";
import {
	ansiStyleToCss,
	joinAnsiSegmentLines,
	parseAnsiSegments,
	sliceAnsiSegmentsByChars,
	splitAnsiSegmentsByLine,
	stripAnsiText,
} from "./ansi-parser";

describe("ansi-parser", () => {
	it("parses Vitest SGR badges and foreground colors using theme terminal tokens", () => {
		const raw = "\u001b[1m\u001b[46m RUN \u001b[49m\u001b[22m \u001b[36mv3.2.6 \u001b[39m\u001b[90mD:/repo\u001b[39m";
		const segments = parseAnsiSegments(raw);

		expect(segments.map((item) => item.text)).toEqual([" RUN ", " ", "v3.2.6 ", "D:/repo"]);
		expect(ansiStyleToCss(segments[0]!.style!)).toMatchObject({
			backgroundColor: "var(--term-cyan, rgb(125, 207, 255))",
			color: "var(--background)",
			fontWeight: 600,
		});
		expect(segments[1]!.style).toBeNull();
		expect(ansiStyleToCss(segments[2]!.style!)).toMatchObject({
			color: "var(--term-cyan, rgb(125, 207, 255))",
		});
		expect(ansiStyleToCss(segments[3]!.style!)).toMatchObject({
			color: "var(--term-bright-black, rgb(90, 95, 110))",
		});
		expect(stripAnsiText(raw)).toBe(" RUN  v3.2.6 D:/repo");
	});

	it("supports 256-color, RGB truecolor, text decorations, inverse and partial resets", () => {
		const raw = "\u001b[38;5;196;3;4;9mhot\u001b[23;29m\u001b[38;2;12;34;56mrgb\u001b[7minv\u001b[0mplain";
		const segments = parseAnsiSegments(raw);

		expect(segments.map((item) => item.text)).toEqual(["hot", "rgb", "inv", "plain"]);
		expect(ansiStyleToCss(segments[0]!.style!)).toMatchObject({
			color: "rgb(255, 0, 0)",
			fontStyle: "italic",
			textDecoration: "underline line-through",
		});
		expect(ansiStyleToCss(segments[1]!.style!)).toMatchObject({
			color: "rgb(12, 34, 56)",
			textDecoration: "underline",
		});
		expect(ansiStyleToCss(segments[1]!.style!).fontStyle).toBeUndefined();
		expect(ansiStyleToCss(segments[2]!.style!)).toMatchObject({
			color: "var(--background)",
			backgroundColor: "rgb(12, 34, 56)",
		});
		expect(segments[3]!.style).toBeNull();
	});

	it("swallows non-SGR CSI and OSC sequences without leaking escape text", () => {
		const raw = "\u001b[2J\u001b]0;Window Title\u0007\u001b[32mok\u001b[39m\u001b[1A";
		const segments = parseAnsiSegments(raw);

		expect(segments).toHaveLength(1);
		expect(segments[0]!.text).toBe("ok");
		expect(ansiStyleToCss(segments[0]!.style!).color).toBe("var(--term-green, rgb(129, 199, 132))");
		expect(stripAnsiText(raw)).toBe("ok");
	});

	it("preserves cross-line styles when slicing tail lines and truncates by visible chars", () => {
		const multiline = "\u001b[31mline-1\nline-2\nline-3\u001b[39m";
		const lines = splitAnsiSegmentsByLine(parseAnsiSegments(multiline));
		const tail = joinAnsiSegmentLines(lines.slice(-2));

		expect(tail.map((item) => item.text).join("")).toBe("line-2\nline-3");
		expect(ansiStyleToCss(tail[0]!.style!).color).toBe("var(--term-red, rgb(237, 118, 118))");
		expect(ansiStyleToCss(tail[2]!.style!).color).toBe("var(--term-red, rgb(237, 118, 118))");

		const sliced = sliceAnsiSegmentsByChars(parseAnsiSegments("\u001b[32mabcdef\u001b[39m"), 4);
		expect(sliced).toHaveLength(1);
		expect(sliced[0]!.text).toBe("abcd");
		expect(ansiStyleToCss(sliced[0]!.style!).color).toBe("var(--term-green, rgb(129, 199, 132))");
	});
});
