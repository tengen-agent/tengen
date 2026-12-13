import { Slot } from "radix-ui";
import {
	createContext,
	forwardRef,
	type ButtonHTMLAttributes,
	type ComponentPropsWithoutRef,
	type ReactNode,
	useContext,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { CollapsePanel } from "../shared/CollapsePanel";
import { LiveThinkingView } from "./LiveThinkingView";
import {
	PROCESS_CHEVRON_TONE,
	PROCESS_ICON_TONE,
	PROCESS_TEXT_SIZE,
	PROCESS_TEXT_TONE,
	processRowSlotClassName,
} from "./process-typography";
import {
	advanceThinkingExcerpt,
	thinkingExcerpt,
	THINKING_EXCERPT_MERGE_MS,
} from "./thinking-excerpt";

interface ThinkingBlockContextValue {
	readonly expanded: boolean;
	readonly exportMode: boolean;
	readonly panelId?: string;
	readonly toggle: () => void;
}

const ThinkingBlockContext = createContext<ThinkingBlockContextValue | null>(null);

export interface ThinkingBlockRootProps {
	readonly children: ReactNode;
	readonly defaultExpanded?: boolean;
	readonly exportMode?: boolean;
	readonly expanded?: boolean;
	readonly onExpandedChange?: (expanded: boolean) => void;
}

export function ThinkingBlockRoot({
	children,
	defaultExpanded = false,
	exportMode = false,
	expanded: controlledExpanded,
	onExpandedChange,
}: ThinkingBlockRootProps): JSX.Element {
	const [uncontrolledExpanded, setUncontrolledExpanded] = useState(defaultExpanded);
	useEffect(() => {
		setUncontrolledExpanded(defaultExpanded);
	}, [defaultExpanded]);
	const expanded = controlledExpanded ?? uncontrolledExpanded;
	const generatedId = useId();
	const panelId = exportMode ? `export-thinking-${generatedId}` : undefined;
	const value = useMemo(
		() => ({
			expanded,
			exportMode,
			panelId,
			toggle: () => {
				const nextExpanded = !expanded;
				if (controlledExpanded === undefined) setUncontrolledExpanded(nextExpanded);
				onExpandedChange?.(nextExpanded);
			},
		}),
		[controlledExpanded, expanded, exportMode, onExpandedChange, panelId],
	);
	return <ThinkingBlockContext.Provider value={value}>{children}</ThinkingBlockContext.Provider>;
}

function useThinkingBlockContext(part: string): ThinkingBlockContextValue {
	const context = useContext(ThinkingBlockContext);
	if (!context) throw new Error(`${part} must be used within ThinkingBlock.Root`);
	return context;
}

export interface ThinkingBlockPrimitiveProps extends ComponentPropsWithoutRef<"div"> {
	readonly asChild?: boolean;
}

interface ThinkingBlockTextPrimitiveProps extends ComponentPropsWithoutRef<"span"> {
	readonly asChild?: boolean;
}

function createTextPrimitive(displayName: string, baseClassName: string) {
	const Primitive = forwardRef<HTMLSpanElement, ThinkingBlockTextPrimitiveProps>(function Primitive(
		{ asChild = false, className, ...props },
		forwardedRef,
	) {
		const Comp = asChild ? Slot.Root : "span";
		return (
			<Comp
				ref={forwardedRef}
				className={`${baseClassName}${className ? ` ${className}` : ""}`}
				{...props}
			/>
		);
	});
	Primitive.displayName = displayName;
	return Primitive;
}

export const ThinkingBlockFrame = forwardRef<HTMLDivElement, ThinkingBlockPrimitiveProps>(
	function ThinkingBlockFrame({ asChild = false, className, ...props }, forwardedRef) {
		const Comp = asChild ? Slot.Root : "div";
		return (
			<Comp
				ref={forwardedRef}
				data-font-scope="process"
				className={`min-w-0 w-full${className ? ` ${className}` : ""}`}
				{...props}
			/>
		);
	},
);
ThinkingBlockFrame.displayName = "ThinkingBlock.Frame";

export interface ThinkingBlockTriggerProps extends ButtonHTMLAttributes<HTMLButtonElement> {
	readonly asChild?: boolean;
}

export const ThinkingBlockTrigger = forwardRef<HTMLButtonElement, ThinkingBlockTriggerProps>(
	function ThinkingBlockTrigger({ asChild = false, className, onClick, type, ...props }, forwardedRef) {
		const { expanded, panelId, toggle } = useThinkingBlockContext("ThinkingBlock.Trigger");
		const Comp = asChild ? Slot.Root : "button";
		return (
			<Comp
				ref={forwardedRef}
				type={asChild ? undefined : (type ?? "button")}
				onClick={(event) => {
					onClick?.(event);
					if (!event.defaultPrevented) toggle();
				}}
				data-export-toggle={panelId}
				aria-expanded={expanded}
				className={`flex w-full min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1 text-left transition-colors hover:bg-muted/40${className ? ` ${className}` : ""}`}
				{...props}
			/>
		);
	},
);

/** 宿主按这个类名挂「进行中」呼吸动画；CSS 只写静止态。 */
export const THINKING_ICON_LIVE_CLASS = "thinking-icon-breathe";

export interface ThinkingBlockIconProps {
	/** 思考仍在进行：图标轻微呼吸。 */
	readonly active?: boolean;
}

export function ThinkingBlockIcon({ active = false }: ThinkingBlockIconProps): JSX.Element {
	return (
		<span
			aria-hidden="true"
			className={`icon-[solar--lightbulb-bolt-linear] h-3.5 w-3.5 shrink-0 ${PROCESS_ICON_TONE}${
				active ? ` ${THINKING_ICON_LIVE_CLASS}` : ""
			}`}
		/>
	);
}

/** 行内位置一：与工具行的「读取」「搜索」同一样式。 */
export const ThinkingBlockTitle = forwardRef<HTMLSpanElement, ThinkingBlockTextPrimitiveProps>(
	function ThinkingBlockTitle({ asChild = false, className, ...props }, forwardedRef) {
		const Comp = asChild ? Slot.Root : "span";
		return (
			<Comp
				ref={forwardedRef}
				data-process-slot="title"
				className={processRowSlotClassName("title", false, className)}
				{...props}
			/>
		);
	},
);
ThinkingBlockTitle.displayName = "ThinkingBlock.Title";
export const ThinkingBlockLineCount = createTextPrimitive(
	"ThinkingBlock.LineCount",
	`shrink-0 ${PROCESS_TEXT_SIZE} ${PROCESS_TEXT_TONE.secondary}`,
);

function prefersReducedMotion(): boolean {
	return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
}

interface ExcerptCommit {
	readonly text: string;
}

/**
 * 进行中的思考摘要按增量批次更新，但每次展示的是已放出正文的可读尾部。
 * 中途收起且已有一批内容时立即显示当前摘要；后续更新沿用原来的合并窗口。
 */
function useLiveThinkingExcerpt(text: string, live: boolean): ExcerptCommit | null {
	const streamRef = useRef<{ text: string; end: number; timer: number | undefined } | null>(null);
	const [commit, setCommit] = useState<ExcerptCommit | null>(null);

	useLayoutEffect(() => {
		if (!live) {
			streamRef.current = null;
			setCommit(null);
			return;
		}
		const stream = { text: "", end: 0, timer: undefined as number | undefined };
		streamRef.current = stream;
		return () => {
			window.clearTimeout(stream.timer);
			streamRef.current = null;
		};
	}, [live]);

	useLayoutEffect(() => {
		const stream = streamRef.current;
		if (!stream) return;
		const first = stream.text === "";
		if (!text.startsWith(stream.text)) {
			window.clearTimeout(stream.timer);
			stream.timer = undefined;
			stream.end = 0;
			setCommit(null);
		}
		stream.text = text;
		const end = advanceThinkingExcerpt(text, stream.end);
		if (end === stream.end) return;
		stream.end = end;
		const publish = () => {
			const excerpt = thinkingExcerpt(stream.text, true);
			setCommit((current) => (current?.text === excerpt ? current : { text: excerpt }));
		};
		if (first) {
			publish();
			return;
		}
		// 保留首批的截止时间，提交时读取合并窗口内的最新快照。
		if (stream.timer !== undefined) return;
		stream.timer = window.setTimeout(() => {
			stream.timer = undefined;
			publish();
		}, THINKING_EXCERPT_MERGE_MS);
	}, [text, live]);

	return commit;
}

export interface ThinkingBlockExcerptProps extends Omit<ComponentPropsWithoutRef<"bdi">, "children"> {
	/** 思考正文（进行中为已显示的部分）。 */
	readonly text: string;
	/** 思考仍在进行：摘要按整块推进并在每次推进时轻微上浮；结束后静止显示末尾。 */
	readonly live?: boolean;
}

/**
 * 标题栏里的单行思考摘要。思考没有调用描述，摘要就在行内位置二，用位置二的样式。
 * 摘要是正文的重复，默认对辅助技术隐藏；宿主可以用 `id` 配合
 * Trigger 的 `aria-describedby` 把它作为描述。没有可显示的内容时不渲染。
 */
export function ThinkingBlockExcerpt({ text, live = false, className, ...props }: ThinkingBlockExcerptProps) {
	const commit = useLiveThinkingExcerpt(text, live);
	const excerpt = live ? (commit?.text ?? "") : thinkingExcerpt(text, false);
	const ref = useRef<HTMLElement>(null);

	// 每次提交只上浮一次；两次提交之间保持静止，结束时取消正在播的动画。
	useLayoutEffect(() => {
		const element = ref.current;
		if (!live || !commit || !element || typeof element.animate !== "function" || prefersReducedMotion()) return;
		const animation = element.animate(
			[
				{ opacity: 0.6, transform: "translateY(3px)" },
				{ opacity: 1, transform: "translateY(0)" },
			],
			{ duration: 300, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
		);
		return () => animation.cancel();
	}, [live, commit]);

	if (!excerpt) return null;
	return (
		<bdi
			ref={ref}
			aria-hidden="true"
			data-process-slot="detail"
			className={processRowSlotClassName("detail", false, `flex-1 basis-0${className ? ` ${className}` : ""}`)}
			{...props}
		>
			{excerpt}
		</bdi>
	);
}

export function ThinkingBlockChevron(): JSX.Element {
	const { expanded } = useThinkingBlockContext("ThinkingBlock.Chevron");
	return (
		<span
			className={`icon-[solar--alt-arrow-right-linear] ml-auto h-3.5 w-3.5 shrink-0 ${PROCESS_CHEVRON_TONE} transition-transform duration-200 ${expanded ? "rotate-90" : ""}`}
		/>
	);
}

export function ThinkingBlockContent({ children }: { readonly children: ReactNode }): JSX.Element {
	const { expanded, exportMode, panelId } = useThinkingBlockContext("ThinkingBlock.Content");
	const plainText = typeof children === "string";
	return (
		<CollapsePanel
			open={expanded || exportMode}
			id={panelId}
			exportPanel={exportMode}
			hidden={exportMode && !expanded}
		>
			<div className="ml-2 border-l border-border/40 pl-3 pt-1 pb-2">
				<div
					className={`min-w-0 select-text break-words leading-[1.6] ${PROCESS_TEXT_SIZE} ${PROCESS_TEXT_TONE.primary}${
						plainText ? " whitespace-pre-wrap" : ""
					}`}
				>
					{children}
				</div>
			</div>
		</CollapsePanel>
	);
}

export interface ThinkingBlockLiveContentProps {
	/** 正在追加的思考正文（滚底追随的变更信号）。 */
	readonly text: string;
	/** 滚动窗口可见的正文行数。 */
	readonly visibleLines?: number;
	readonly children?: ReactNode;
}

/**
 * 思考进行中的正文：挂在标题栏下、与 `Content` 同一缩进位置，受 Root 的展开态控制；
 * 展开时是随流式内容滚底的固定高度窗口，而不是完整正文。
 */
export function ThinkingBlockLiveContent({ text, visibleLines, children }: ThinkingBlockLiveContentProps): JSX.Element {
	const { expanded } = useThinkingBlockContext("ThinkingBlock.LiveContent");
	return (
		<CollapsePanel open={expanded}>
			<div className="ml-2 border-l border-border/40 pl-3 pb-2">
				<LiveThinkingView text={text} visibleLines={visibleLines}>
					{children}
				</LiveThinkingView>
			</div>
		</CollapsePanel>
	);
}

export const ThinkingBlock = {
	Root: ThinkingBlockRoot,
	Frame: ThinkingBlockFrame,
	Trigger: ThinkingBlockTrigger,
	Icon: ThinkingBlockIcon,
	Title: ThinkingBlockTitle,
	Excerpt: ThinkingBlockExcerpt,
	LineCount: ThinkingBlockLineCount,
	Chevron: ThinkingBlockChevron,
	Content: ThinkingBlockContent,
	LiveContent: ThinkingBlockLiveContent,
} as const;
