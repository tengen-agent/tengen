import { Slot } from "radix-ui";
import {
	createContext,
	forwardRef,
	type ButtonHTMLAttributes,
	type ComponentPropsWithoutRef,
	type ReactNode,
	useContext,
} from "react";
import { CollapsePanel } from "../shared/CollapsePanel";
import {
	PROCESS_CHEVRON_TONE,
	PROCESS_ICON_TONE,
	PROCESS_TEXT_SIZE,
	PROCESS_TEXT_TONE,
	type ProcessRowSlot,
	processRowSlotClassName,
} from "./process-typography";
import { ToolCallDiffStats } from "./ToolCallDiffStats";

export type { ToolCallDiffStatsProps } from "./ToolCallDiffStats";
export { ToolCallDiffStats };

const ROW_BUTTON =
	"inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1 text-left transition-colors";
const GUTTER = "ml-2 min-w-0 border-l border-border/40 pl-3 pt-1 pb-2";

interface ToolCallContextValue {
	readonly canExpand: boolean;
	readonly expanded: boolean;
	readonly exportMode: boolean;
	readonly panelId?: string;
	readonly onToggle: () => void;
}

const ToolCallContext = createContext<ToolCallContextValue | null>(null);

export interface ToolCallRootProps extends ToolCallContextValue {
	readonly children: ReactNode;
}

export function ToolCallRoot({ children, ...value }: ToolCallRootProps): JSX.Element {
	return <ToolCallContext.Provider value={value}>{children}</ToolCallContext.Provider>;
}

function useToolCallContext(part: string): ToolCallContextValue {
	const context = useContext(ToolCallContext);
	if (!context) throw new Error(`${part} must be used within ToolCall.Root`);
	return context;
}

export interface ToolCallPrimitiveProps extends ComponentPropsWithoutRef<"div"> {
	readonly asChild?: boolean;
}

function createPrimitive(displayName: string, baseClassName: string, fontScope?: "process") {
	const Primitive = forwardRef<HTMLDivElement, ToolCallPrimitiveProps>(function Primitive(
		{ asChild = false, className, ...props },
		forwardedRef,
	) {
		const Comp = asChild ? Slot.Root : "div";
		return (
			<Comp
				ref={forwardedRef}
				data-font-scope={fontScope}
				className={`${baseClassName}${className ? ` ${className}` : ""}`}
				{...props}
			/>
		);
	});
	Primitive.displayName = displayName;
	return Primitive;
}

interface ToolCallTextPrimitiveProps extends ComponentPropsWithoutRef<"span"> {
	readonly asChild?: boolean;
}

function createTextPrimitive(displayName: string, baseClassName: string) {
	const Primitive = forwardRef<HTMLSpanElement, ToolCallTextPrimitiveProps>(function Primitive(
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

export const ToolCallFrame = createPrimitive("ToolCall.Frame", "min-w-0 w-full", "process");
export const ToolCallEmbedded = createPrimitive("ToolCall.Embedded", "min-w-0 w-full py-0.5", "process");

export interface ToolCallTriggerProps extends ButtonHTMLAttributes<HTMLButtonElement> {
	readonly asChild?: boolean;
}

export const ToolCallTrigger = forwardRef<HTMLButtonElement, ToolCallTriggerProps>(
	function ToolCallTrigger({ asChild = false, className, onClick, type, ...props }, forwardedRef) {
		const { canExpand, expanded, onToggle, panelId } = useToolCallContext("ToolCall.Trigger");
		const Comp = asChild ? Slot.Root : "button";
		return (
			<Comp
				ref={forwardedRef}
				type={asChild ? undefined : (type ?? "button")}
				onClick={(event) => {
					onClick?.(event);
					if (!event.defaultPrevented && canExpand) onToggle();
				}}
				data-export-toggle={canExpand ? panelId : undefined}
				aria-expanded={expanded}
				className={`${ROW_BUTTON} ${
					canExpand ? "cursor-pointer hover:bg-muted/60" : "cursor-default"
				}${className ? ` ${className}` : ""}`}
				{...props}
			/>
		);
	},
);

export function ToolCallStatusIcon({
	icon,
	iconColorClass,
	pending,
}: {
	readonly icon: string;
	readonly iconColorClass: string;
	readonly pending: boolean;
}): JSX.Element {
	return pending ? (
		<span className={`icon-[solar--refresh-linear] h-3.5 w-3.5 shrink-0 animate-spin ${PROCESS_ICON_TONE}`} />
	) : (
		<span className={`${icon} h-3.5 w-3.5 shrink-0 ${iconColorClass}`} />
	);
}

export const ToolCallServer = createTextPrimitive(
	"ToolCall.Server",
	"conversation-detail-badge rounded-full border border-border/60 bg-muted/70 text-foreground/80",
);
export const ToolCallSkillBadge = createTextPrimitive(
	"ToolCall.SkillBadge",
	"conversation-detail-badge rounded-full border border-primary/25 bg-primary/10 text-primary",
);
interface ToolCallSlotProps extends ToolCallTextPrimitiveProps {
	/** 命令、匹配模式这类内容用等宽字体。 */
	readonly code?: boolean;
}

/** 行内三个位置的文字部件，样式与分组里的工具行共用 process-typography。 */
function createSlotPrimitive(displayName: string, slot: ProcessRowSlot) {
	const Primitive = forwardRef<HTMLSpanElement, ToolCallSlotProps>(function Primitive(
		{ asChild = false, code = false, className, ...props },
		forwardedRef,
	) {
		const Comp = asChild ? Slot.Root : "span";
		return (
			<Comp
				ref={forwardedRef}
				data-process-slot={slot}
				className={processRowSlotClassName(slot, code, className)}
				{...props}
			/>
		);
	});
	Primitive.displayName = displayName;
	return Primitive;
}

/** 位置一：工具名称。 */
export const ToolCallName = createSlotPrimitive("ToolCall.Name", "title");
/** 位置二：调用描述；没有描述时是文件名、命令等主参数。 */
export const ToolCallDetail = createSlotPrimitive("ToolCall.Detail", "detail");
/** 位置三：有描述时退到这里的主参数，窄窗口时隐藏。 */
export const ToolCallSecondary = createSlotPrimitive("ToolCall.Secondary", "secondary");
export const ToolCallPhase = createTextPrimitive(
	"ToolCall.Phase",
	`tool-call-shimmer-text min-w-0 truncate ${PROCESS_TEXT_SIZE} ${PROCESS_TEXT_TONE.secondary}`,
);
export const ToolCallBadge = createTextPrimitive(
	"ToolCall.Badge",
	`ml-auto shrink-0 tabular-nums ${PROCESS_TEXT_SIZE} ${PROCESS_TEXT_TONE.secondary}`,
);

export function ToolCallChevron(): JSX.Element | null {
	const { canExpand, expanded } = useToolCallContext("ToolCall.Chevron");
	if (!canExpand) return null;
	return (
		<span
			className={`icon-[solar--alt-arrow-right-linear] ml-auto h-3.5 w-3.5 shrink-0 ${PROCESS_CHEVRON_TONE} transition-transform duration-200 ${expanded ? "rotate-90" : ""}`}
		/>
	);
}

export function ToolCallContent({ children }: { readonly children: ReactNode }): JSX.Element {
	const { canExpand, expanded, exportMode, panelId } = useToolCallContext("ToolCall.Content");
	return (
		<CollapsePanel
			open={(expanded || exportMode) && canExpand}
			id={panelId}
			exportPanel={exportMode}
			hidden={exportMode && !expanded}
		>
			<div className={GUTTER}>{children}</div>
		</CollapsePanel>
	);
}

export const ToolCall = {
	Root: ToolCallRoot,
	Frame: ToolCallFrame,
	Embedded: ToolCallEmbedded,
	Trigger: ToolCallTrigger,
	StatusIcon: ToolCallStatusIcon,
	Server: ToolCallServer,
	SkillBadge: ToolCallSkillBadge,
	Name: ToolCallName,
	Detail: ToolCallDetail,
	Secondary: ToolCallSecondary,
	Phase: ToolCallPhase,
	Badge: ToolCallBadge,
	DiffStats: ToolCallDiffStats,
	Chevron: ToolCallChevron,
	Content: ToolCallContent,
} as const;
