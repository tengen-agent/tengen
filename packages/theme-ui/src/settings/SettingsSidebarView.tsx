import { type JSX, useCallback, useEffect, useRef, useState } from "react";
import { cn } from "@tengen-agent/ui";

export interface SettingsSidebarTabItem {
	readonly beta?: boolean;
	readonly group?: string;
	readonly groupLabel?: string;
	readonly icon: string;
	readonly iconTone?: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
	readonly key: string;
	readonly label: string;
	readonly title?: string;
}

export interface SettingsSidebarViewProps {
	readonly activeTab: string;
	readonly betaBadgeLabel: string;
	readonly narrow: boolean;
	readonly onSelectTab: (tab: string) => void;
	readonly onTabIntent?: (tab: string) => void;
	readonly tabs: readonly SettingsSidebarTabItem[];
	readonly title: string;
}

/** 渐隐高度：够看出「上/下还有内容」，又不吃掉整行。 */
const FADE_SIZE = 24;

type FadeEdges = { top: boolean; bottom: boolean };

/**
 * 隐藏滚动条的纵向滚动容器，用顶部/底部渐隐提示还能往哪边滚。
 * 用 mask 而不是叠色块，换主题后不会露出色差；只在该方向真有内容时才淡出，避免无端吃掉首尾行。
 */
function useFadeEdges(): {
	ref: React.RefObject<HTMLElement | null>;
	sync: () => void;
	maskImage: string | undefined;
} {
	const ref = useRef<HTMLElement | null>(null);
	const [edges, setEdges] = useState<FadeEdges>({ top: false, bottom: false });

	const sync = useCallback(() => {
		const el = ref.current;
		if (!el) return;
		const top = el.scrollTop > 4;
		const bottom = el.scrollHeight - el.scrollTop - el.clientHeight > 4;
		setEdges((prev) => (prev.top === top && prev.bottom === bottom ? prev : { top, bottom }));
	}, []);

	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		sync();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(sync);
		observer.observe(el);
		for (const child of Array.from(el.children)) observer.observe(child);
		return () => observer.disconnect();
	}, [sync]);

	let maskImage: string | undefined;
	if (edges.top || edges.bottom) {
		const start = edges.top ? `transparent, black ${FADE_SIZE}px` : "black, black";
		const end = edges.bottom ? `black calc(100% - ${FADE_SIZE}px), transparent` : "black, black";
		maskImage = `linear-gradient(to bottom, ${start}, ${end})`;
	}
	return { ref, sync, maskImage };
}

export function SettingsSidebarView({
	activeTab,
	betaBadgeLabel,
	narrow,
	onSelectTab,
	onTabIntent,
	tabs,
	title,
}: SettingsSidebarViewProps): JSX.Element {
	const { ref, sync, maskImage } = useFadeEdges();

	return (
		<div className={cn("flex min-h-0 shrink-0 flex-col border-r border-border/50", narrow ? "w-14" : "w-[200px]")}>
			<div className={cn(narrow ? "h-4" : "px-5 pb-2 pt-4")}>
				{!narrow && <h1 className="text-[20px] font-bold text-foreground">{title}</h1>}
			</div>
			<nav
				ref={ref}
				onScroll={sync}
				style={maskImage ? { maskImage, WebkitMaskImage: maskImage } : undefined}
				// no-scrollbar：全局 overlay 滚动条规则无 layer，Tailwind 的 hidden 压不过它。
				className={cn(
					"no-scrollbar flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto pb-3",
					narrow ? "px-2" : "px-2.5",
				)}
			>
				{tabs.map((item, index) => {
					const previousGroup = index > 0 ? tabs[index - 1]?.group : undefined;
					const showGroupHeader = Boolean(item.group && item.group !== previousGroup);
					return (
						<div key={item.key} className="flex flex-col">
							{showGroupHeader ? (
								narrow ? (
									index > 0 ? (
										<div className="mx-1 my-1.5 h-px bg-border/50" aria-hidden="true" />
									) : null
								) : item.groupLabel ? (
									<div
										className={cn(
											"px-2.5 pb-1 text-[11px] font-medium text-muted-foreground/60 select-none",
											index === 0 ? "pt-0.5" : "pt-3",
										)}
									>
										{item.groupLabel}
									</div>
								) : null
							) : null}
							<div
								className={cn(
									"flex items-center rounded-lg text-[13px] font-medium transition-colors",
									activeTab === item.key ? "bg-accent text-foreground" : "text-foreground hover:bg-accent/50",
								)}
							>
								<button
									type="button"
									title={item.title ?? (narrow ? item.label : undefined)}
									aria-label={narrow ? item.label : undefined}
									aria-current={activeTab === item.key ? "page" : undefined}
									onClick={() => onSelectTab(item.key)}
									onFocus={() => onTabIntent?.(item.key)}
									onMouseEnter={() => onTabIntent?.(item.key)}
									className={cn(
										"flex min-w-0 flex-1 items-center rounded-lg outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
										narrow ? "justify-center px-0 py-2" : "gap-2.5 py-[7px] ps-2.5 pe-2.5",
									)}
								>
									{item.iconTone ? (
										<span
											className={cn("flex shrink-0 items-center justify-center rounded-md text-white", narrow ? "size-7" : "size-5")}
											style={{ backgroundColor: `var(--settings-icon-${item.iconTone})` }}
											aria-hidden="true"
										>
											<span className={cn(item.icon, narrow ? "size-5" : "size-3.5")} />
										</span>
									) : (
										<span className={cn(item.icon, "shrink-0", narrow ? "size-5" : "size-4")} />
									)}
									{!narrow && <span className="flex-1 truncate text-left">{item.label}</span>}
									{!narrow && item.beta && (
										<span className="rounded-full border border-primary/40 px-1.5 py-px text-[9px] font-semibold uppercase leading-tight tracking-wide text-primary">
											{betaBadgeLabel}
										</span>
									)}
								</button>
							</div>
						</div>
					);
				})}
			</nav>
		</div>
	);
}
