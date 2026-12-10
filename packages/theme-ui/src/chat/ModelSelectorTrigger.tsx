import { SELECT_TRIGGER_CLASS } from "@tengen-agent/ui";
import { cn } from "@tengen-agent/ui/utils";
import type { ComponentPropsWithoutRef } from "react";
import { forwardRef } from "react";
import { ProviderIcon } from "../shared/provider-icon";

/**
 * 触发器的形态。
 * - `inline`：输入栏里的无边框小胶囊，随输入栏容器宽度截断模型名。
 * - `field`：表单里的选择框（设置页、弹窗、插件表单），带边框，推理档位常显。
 */
export type ModelSelectorTriggerVariant = "inline" | "field";

interface ModelSelectorTriggerProps extends Omit<ComponentPropsWithoutRef<"button">, "children"> {
	readonly label: string;
	readonly icon?: string;
	readonly reasoningLabel?: string;
	readonly variant?: ModelSelectorTriggerVariant;
}

const VARIANT_CLASS: Record<ModelSelectorTriggerVariant, string> = {
	// The input bar is a CSS container: truncate the name before wrapping its toolbar.
	inline:
		"h-7 max-w-[6rem] gap-1.5 rounded-full border border-transparent px-2 text-[12px] font-medium text-foreground hover:bg-accent/60 data-[state=open]:bg-accent/60 data-[state=open]:text-foreground @[22rem]:max-w-[9.5rem] @[28rem]:max-w-[14rem]",
	// 表单里的选择框与设置页下拉同源（SELECT_TRIGGER_CLASS）：无边框 + 底色。
	field: `h-8 max-w-full gap-1.5 rounded-lg px-2.5 text-[12px] font-medium text-foreground disabled:cursor-not-allowed disabled:opacity-50 ${SELECT_TRIGGER_CLASS}`,
};

const REASONING_CLASS: Record<ModelSelectorTriggerVariant, string> = {
	inline:
		"hidden h-[18px] shrink-0 items-center justify-center rounded-full border border-border/70 bg-accent/80 px-1.5 text-[11px] font-medium leading-none text-foreground @[28rem]:inline-flex",
	field: "shrink-0 text-muted-foreground",
};

/** 模型选择器的触发按钮；输入栏与表单共用，形态由 `variant` 决定。 */
export const ModelSelectorTrigger = forwardRef<HTMLButtonElement, ModelSelectorTriggerProps>(
	function ModelSelectorTrigger(
		{ label, icon, reasoningLabel, variant = "inline", className, title, ...props },
		ref,
	) {
		const resolvedTitle = title ?? (reasoningLabel ? `${label} · ${reasoningLabel}` : label);
		return (
			<button
				ref={ref}
				type="button"
				title={resolvedTitle}
				className={cn(
					"flex min-w-0 items-center transition-colors focus:outline-none focus-visible:outline-none",
					VARIANT_CLASS[variant],
					className,
				)}
				{...props}
			>
				<ProviderIcon symbol={icon} className="h-3.5 w-3.5 shrink-0" />
				<span className="min-w-0 flex-1 truncate text-left">{label}</span>
				{reasoningLabel ? (
					<span data-slot="model-selector-reasoning-badge" className={REASONING_CLASS[variant]}>
						{reasoningLabel}
					</span>
				) : null}
				<span
					aria-hidden="true"
					className={cn(
						"icon-[solar--alt-arrow-down-linear] h-3 w-3 shrink-0",
						variant === "inline" ? "text-muted-foreground" : undefined,
					)}
				/>
			</button>
		);
	},
);
