import { Fragment, useMemo } from "react";
import {
	type AnsiSegment,
	ansiStyleToCss,
	hasAnsiEscape,
	parseAnsiSegments,
} from "./ansi-parser";

export interface AnsiTerminalTextProps {
	/** 待渲染文本（可含 ANSI SGR 样式序列）。与 `segments` 二选一。 */
	readonly text?: string;
	/** 已预先解析或切片的 ANSI 片段（供折叠预览等场景避免二次解析）。 */
	readonly segments?: readonly AnsiSegment[];
}

/** 终端输出彩色渲染叶子：无 ANSI 时零开销透传纯文本，含 SGR 时映射至主题 `--term-*` token。 */
export function AnsiTerminalText({ text, segments }: AnsiTerminalTextProps): JSX.Element {
	const resolvedSegments = useMemo(() => {
		if (segments !== undefined) return segments;
		if (!text || !hasAnsiEscape(text)) return null;
		return parseAnsiSegments(text);
	}, [segments, text]);

	if (resolvedSegments === null) {
		return <>{text ?? ""}</>;
	}

	let offset = 0;
	return (
		<>
			{resolvedSegments.map((segment) => {
				const key = offset;
				offset += segment.text.length;
				if (!segment.style) {
					return <Fragment key={key}>{segment.text}</Fragment>;
				}
				return (
					<span key={key} style={ansiStyleToCss(segment.style)}>
						{segment.text}
					</span>
				);
			})}
		</>
	);
}
