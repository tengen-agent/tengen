import { type CSSProperties, type ReactNode, useId, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ChatContentLayoutContext } from "./chat-content-width";
import { useChatContentWidth } from "./useChatContentWidth";

export function ChatContentBand({ children }: { readonly children: ReactNode }) {
	const { t } = useTranslation("chat");
	const { bandRef, handle, min, max, width, resizing } = useChatContentWidth();
	const bandId = useId();
	const measurementWidth = resizing ? null : width;
	const layout = useMemo(() => ({ measurementWidth, resizing }), [measurementWidth, resizing]);
	const style = width === null ? undefined : ({ "--conversation-content-width": `${width}px` } as CSSProperties);

	return (
		<ChatContentLayoutContext.Provider value={layout}>
			<div
				ref={bandRef}
				className="relative flex min-h-0 min-w-0 flex-1 flex-col [--conversation-scrollbar-gutter:stable_both-edges]"
				style={style}
			>
				<div id={bandId} className="flex min-h-0 min-w-0 flex-1 flex-col">
					{children}
				</div>
				{width !== null && (max > min || resizing) ? (
					<div className="pointer-events-none absolute top-1/2 left-1/2 z-20 h-12 w-(--conversation-content-width) -translate-x-1/2 -translate-y-1/2">
						{([-1, 1] as const).map((side) => (
							<div
								key={side}
								role="separator"
								tabIndex={0}
								aria-label={t(side === -1 ? "contentWidth.leftHandle" : "contentWidth.rightHandle")}
								aria-controls={bandId}
								aria-orientation="vertical"
								aria-valuemin={min}
								aria-valuemax={max}
								aria-valuenow={width}
								aria-valuetext={t("contentWidth.value", { width })}
								title={t("contentWidth.hint")}
								data-resizing={resizing || undefined}
								className={`no-drag group pointer-events-auto absolute inset-y-0 flex w-3 cursor-col-resize touch-none select-none items-center justify-center rounded-full outline-none focus-visible:ring-1 focus-visible:ring-ring ${side === -1 ? "left-0" : "right-0"}`}
								{...handle(side)}
							>
								<div aria-hidden className="pointer-events-none h-7 w-px rounded-full bg-muted-foreground/30 transition-[height,background-color] duration-150 group-hover:bg-primary/60 group-focus-visible:bg-primary/60 group-data-[resizing=true]:h-11 group-data-[resizing=true]:bg-primary/60 motion-reduce:transition-none" />
							</div>
						))}
					</div>
				) : null}
			</div>
		</ChatContentLayoutContext.Provider>
	);
}
