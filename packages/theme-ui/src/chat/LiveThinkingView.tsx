import type { CSSProperties, JSX, ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { PROCESS_TEXT_SIZE, PROCESS_TEXT_TONE } from "./process-typography";

/** 默认可见行数；对话流里的思考块会传入更大的值。 */
const DEFAULT_VISIBLE_LINES = 3;

/** 卡片内滚动窗口高度，按思考字号动态保持 `lines` 行正文 + 上下内边距。 */
function viewportMaxHeight(lines: number): string {
	return `calc(12px * var(--tengen-font-scale, 1) * 1.6 * ${lines} + 16px)`;
}
/** 上下渐隐高度（px）。 */
const FADE_SIZE = 16;
/** 每帧向目标位置逼近的比例，越小拖尾越长。 */
const SCROLL_EASING = 0.14;
/**
 * 目标距离不超过这么多像素时直接落位，不做缓动。思考文本每 100ms 追加一两行（约 20~40px），
 * 若每次都用 rAF 缓动逼近，一整段思考期间就是连续的 60fps 出帧；毛玻璃窗口每帧都要整窗
 * 重合成。只有切换会话、大段补齐这类大跳才值得缓动。
 */
const SNAP_DISTANCE_PX = 48;
/**
 * 挂载时正文不超过这么多字才播入场过渡。刚开始思考时正文是逐字放出的，挂载时只有寥寥几个字；
 * 切回正在运行的会话、滚回视野时已有大段内容，应当直接在位。
 */
const ENTRY_TRANSITION_MAX_CHARS = 40;

function prefersReducedMotion(): boolean {
	return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * 思考文本追加时缓动追随底部。只在 `text` 变化后跑 rAF，追上目标即停，
 * 不再整段思考期间无限 `requestAnimationFrame`。
 */
function useTrailingScrollToBottom(el: HTMLDivElement | null, text: string): boolean {
	const [overflowing, setOverflowing] = useState(false);
	const settledRef = useRef(false);

	useEffect(() => {
		if (!el) {
			setOverflowing(false);
			return;
		}

		const reduced = prefersReducedMotion();
		let cancelled = false;
		let frame = 0;
		let easing = false;
		const step = (): void => {
			if (cancelled) return;
			const target = el.scrollHeight - el.clientHeight;
			setOverflowing((prev) => {
				const next = target > 1;
				return prev === next ? prev : next;
			});
			const delta = target - el.scrollTop;
			// 只在第一帧决定要不要缓动：短距离直接落位；一旦开始缓动就走完，避免临近终点时突然跳一下。
			// 挂载后第一次定位也直接落到底部：切回正在运行的会话时窗口是重新挂载的，
			// 从顶部缓慢滚下来就是一段重放。
			const snap = reduced || !settledRef.current || (!easing && Math.abs(delta) <= SNAP_DISTANCE_PX);
			if (snap || Math.abs(delta) < 0.5) {
				el.scrollTop = target;
				settledRef.current = true;
				return;
			}
			easing = true;
			el.scrollTop += delta * SCROLL_EASING;
			frame = requestAnimationFrame(step);
		};
		frame = requestAnimationFrame(step);
		return () => {
			cancelled = true;
			cancelAnimationFrame(frame);
		};
	}, [el, text]);

	return overflowing;
}

export interface LiveThinkingViewProps {
	/** 正在追加的思考正文（也作为滚底追随的变更信号）。 */
	readonly text: string;
	/** 可选自定义渲染内容（如 Markdown 视图）；不传时以纯文本展示 `text`。 */
	readonly children?: ReactNode;
	/** 滚动窗口可见的正文行数，默认 3 行。 */
	readonly visibleLines?: number;
}

/**
 * 正在进行中的思考卡片：渲染在该 thinking block 原本所在的位置（可能在某个阶段组内），
 * 正文在卡片内的固定高度窗口里随流式内容缓动上滚、上下边缘渐隐。思考结束后由宿主
 * 换回原位的折叠条。
 *
 * 入场用 CSS `grid-template-rows` 过渡，避免 motion 的 `height: auto` 每帧写内联高度、
 * 再触发消息列表 ResizeObserver。
 */
export function LiveThinkingView({
	text,
	children,
	visibleLines = DEFAULT_VISIBLE_LINES,
}: LiveThinkingViewProps): JSX.Element {
	const [el, setEl] = useState<HTMLDivElement | null>(null);
	const [expanded, setExpanded] = useState(() => text.length > ENTRY_TRANSITION_MAX_CHARS);
	const setRef = useCallback((node: HTMLDivElement | null) => setEl(node), []);
	const overflowing = useTrailingScrollToBottom(el, text);
	const hasCustomContent = children !== undefined;

	useEffect(() => {
		if (expanded) return;
		const frame = requestAnimationFrame(() => setExpanded(true));
		return () => cancelAnimationFrame(frame);
	}, [expanded]);

	const maskImage = overflowing
		? `linear-gradient(to bottom, transparent 0, black ${FADE_SIZE}px, black calc(100% - ${FADE_SIZE}px), transparent 100%)`
		: undefined;
	const viewportStyle: CSSProperties = {
		maxHeight: viewportMaxHeight(visibleLines),
		...(maskImage ? { WebkitMaskImage: maskImage, maskImage } : undefined),
	};

	return (
		<div
			data-font-scope="process"
			className={`grid overflow-hidden pt-1 transition-[grid-template-rows,opacity,transform] duration-300 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none ${
				expanded ? "grid-rows-[1fr] translate-y-0 opacity-100" : "grid-rows-[0fr] translate-y-2 opacity-0"
			}`}
		>
			<div className="min-h-0 overflow-hidden">
				<div
					ref={setRef}
					className="min-w-0 max-w-full overflow-hidden rounded-xl bg-muted/25 px-3 py-2"
					style={viewportStyle}
				>
					<div
						className={`min-w-0 select-text break-words leading-[1.6] ${PROCESS_TEXT_SIZE} ${PROCESS_TEXT_TONE.primary}${
							hasCustomContent ? "" : " whitespace-pre-wrap"
						}`}
					>
						{hasCustomContent ? children : text}
					</div>
				</div>
			</div>
		</div>
	);
}
