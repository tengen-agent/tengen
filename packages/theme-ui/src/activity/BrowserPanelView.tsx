import { Button, ButtonGroup, ButtonGroupItem } from "@tengen-agent/ui";
import type { FormEvent, JSX, ReactNode, Ref } from "react";

export interface BrowserPanelLabels {
	noSession: string;
	back: string;
	forward: string;
	stop: string;
	reload: string;
	addressPlaceholder: string;
	openExternal: string;
	empty: string;
	loading: string;
	failed: string;
	retry: string;
	newTab?: string;
	closeTab?: string;
	untitledTab?: string;
	mute?: string;
	unmute?: string;
}

export interface BrowserPanelTabItem {
	tabId: string;
	title: string;
	url: string;
	isLoading?: boolean;
	audible?: boolean;
	audioMuted?: boolean;
	discarded?: boolean;
}

export interface BrowserPanelFrozenFrame {
	dataUrl: string;
	width: number;
	height: number;
}

export interface BrowserPanelAudioControl {
	muted: boolean;
	audible: boolean;
	disabled: boolean;
	onToggle: () => void;
}

export interface BrowserPanelViewProps {
	children?: ReactNode;
	captureAction?: { label: string; disabled: boolean; onClick: () => void };
	/** Null when the host has no bound workspace — show empty state. */
	workspaceId: string | null;
	labels: BrowserPanelLabels;
	address: string;
	canBack: boolean;
	canForward: boolean;
	loading: boolean;
	failed: boolean;
	failedMessage?: string;
	hasPage: boolean;
	currentUrl: string;
	/** Host-owned native WebContentsView attaches to this measured viewport container. */
	viewportRef: Ref<HTMLDivElement>;
	addressInputRef?: Ref<HTMLInputElement>;
	/** Displayed while occluded or in BrowserCapture selection mode to prevent white flash. */
	frozenFrame?: BrowserPanelFrozenFrame | null;
	/** Scheme A: compact browser-owned multi-tab strip inside the browser panel. */
	tabs?: readonly BrowserPanelTabItem[];
	activeTabId?: string | null;
	onSelectTab?: (tabId: string) => void;
	onCloseTab?: (tabId: string) => void;
	onCreateTab?: () => void;
	audio?: BrowserPanelAudioControl;
	onAddressChange: (value: string) => void;
	onAddressFocus?: () => void;
	onAddressBlur?: () => void;
	onAddressSubmit: (event: FormEvent) => void;
	onBack: () => void;
	onForward: () => void;
	onStop: () => void;
	onReload: () => void;
	onOpenExternal: () => void;
	onRetry: () => void;
}

function toolbarIcon(icon: string): JSX.Element {
	return <span className={`${icon} text-[14px]`} />;
}

function formatTabLabel(tab: BrowserPanelTabItem, fallback: string): string {
	const title = tab.title.trim();
	if (title) return title;
	const rawUrl = tab.url.trim();
	if (!rawUrl) return fallback;
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol === "file:") {
			const segments = parsed.pathname.split("/").filter(Boolean);
			return decodeURIComponent(segments[segments.length - 1] ?? fallback);
		}
		return parsed.host || rawUrl;
	} catch {
		return rawUrl;
	}
}

/**
 * Host-owned built-in browser chrome shell.
 * Renders only presentation chrome, optional inner tab strip, and a measured viewport hole;
 * the live WebContentsView lives in Electron Main and is never remounted by React.
 */
export function BrowserPanelView({
	children,
	captureAction,
	workspaceId,
	labels,
	address,
	canBack,
	canForward,
	loading,
	failed,
	failedMessage,
	hasPage,
	currentUrl,
	viewportRef,
	addressInputRef,
	frozenFrame,
	tabs,
	activeTabId,
	onSelectTab,
	onCloseTab,
	onCreateTab,
	audio,
	onAddressChange,
	onAddressFocus,
	onAddressBlur,
	onAddressSubmit,
	onBack,
	onForward,
	onStop,
	onReload,
	onOpenExternal,
	onRetry,
}: BrowserPanelViewProps): JSX.Element {
	if (!workspaceId) {
		return (
			<div className="flex min-h-0 flex-1 items-center justify-center p-6 text-center text-[12px] text-muted-foreground/60">
				{labels.noSession}
			</div>
		);
	}

	const showTabStrip = Boolean(tabs && (tabs.length > 0 || onCreateTab));
	const untitledLabel = labels.untitledTab ?? labels.empty;
	const muteLabel = audio?.muted ? (labels.unmute ?? "Unmute") : (labels.mute ?? "Mute");

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			{showTabStrip && tabs ? (
				<div
					role="tablist"
					aria-label={labels.newTab ?? "Browser tabs"}
					className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border/50 bg-background/40 px-2 py-1"
				>
					<div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
						{tabs.map((tab) => {
							const active = tab.tabId === activeTabId;
							const tabLabel = formatTabLabel(tab, untitledLabel);
							return (
								<div
									key={tab.tabId}
									className={`group flex h-7 max-w-[180px] min-w-[72px] shrink-0 items-center gap-1.5 rounded-md border px-2 text-[11px] transition-colors ${
										active
											? "border-border/70 bg-card text-foreground"
											: "border-transparent bg-transparent text-muted-foreground hover:bg-foreground/[0.05] hover:text-foreground"
									}`}
								>
									<button
										type="button"
										role="tab"
										aria-selected={active}
										title={tab.url || tabLabel}
										onClick={() => onSelectTab?.(tab.tabId)}
										className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
									>
										{tab.isLoading ? (
											<span className="icon-[mdi--loading] h-3 w-3 shrink-0 animate-spin text-muted-foreground" />
										) : tab.audioMuted ? (
											<span className="icon-[mdi--volume-off] h-3 w-3 shrink-0 text-muted-foreground" />
										) : tab.audible ? (
											<span className="icon-[mdi--volume-high] h-3 w-3 shrink-0 text-primary" />
										) : (
											<span className="icon-[mdi--web] h-3 w-3 shrink-0 text-muted-foreground/70" />
										)}
										<span className="truncate">{tabLabel}</span>
									</button>
									{onCloseTab ? (
										<button
											type="button"
											title={labels.closeTab ?? "Close tab"}
											aria-label={`${labels.closeTab ?? "Close tab"}: ${tabLabel}`}
											onClick={(event) => {
												event.stopPropagation();
												onCloseTab(tab.tabId);
											}}
											className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground/60 opacity-70 transition-colors hover:bg-foreground/[0.08] hover:text-foreground group-hover:opacity-100"
										>
											<span className="icon-[mdi--close] h-3 w-3" />
										</button>
									) : null}
								</div>
							);
						})}
					</div>
					{onCreateTab ? (
						<Button
							type="button"
							variant="ghost"
							size="icon-xs"
							title={labels.newTab ?? "New tab"}
							aria-label={labels.newTab ?? "New tab"}
							onClick={onCreateTab}
							className="shrink-0"
						>
							<span className="icon-[mdi--plus] h-3.5 w-3.5" />
						</Button>
					) : null}
				</div>
			) : null}

			<div className="flex shrink-0 items-center gap-3 border-b border-border/60 px-3 py-1.5">
				<ButtonGroup blur={false} className="shrink-0">
					<ButtonGroupItem
						icon={toolbarIcon("icon-[mdi--arrow-left]")}
						title={labels.back}
						aria-label={labels.back}
						disabled={!canBack}
						onClick={onBack}
					/>
					<ButtonGroupItem
						icon={toolbarIcon("icon-[mdi--arrow-right]")}
						title={labels.forward}
						aria-label={labels.forward}
						disabled={!canForward}
						onClick={onForward}
					/>
					{loading ? (
						<ButtonGroupItem
							icon={toolbarIcon("icon-[mdi--close]")}
							title={labels.stop}
							aria-label={labels.stop}
							onClick={onStop}
						/>
					) : (
						<ButtonGroupItem
							icon={toolbarIcon("icon-[mdi--refresh]")}
							title={labels.reload}
							aria-label={labels.reload}
							onClick={onReload}
						/>
					)}
				</ButtonGroup>
				<form onSubmit={onAddressSubmit} className="min-w-0 flex-1">
					<input
						ref={addressInputRef}
						type="text"
						value={address}
						spellCheck={false}
						placeholder={labels.addressPlaceholder}
						onChange={(e) => onAddressChange(e.target.value)}
						onFocus={onAddressFocus}
						onBlur={onAddressBlur}
						className="h-8 w-full rounded-full bg-foreground/[0.06] px-3.5 text-[12px] text-foreground outline-none transition-colors placeholder:text-muted-foreground/50 hover:bg-foreground/[0.08] dark:bg-white/[0.08] dark:hover:bg-white/[0.1]"
					/>
				</form>
				<ButtonGroup blur={false} className="shrink-0">
					{audio ? (
						<ButtonGroupItem
							icon={toolbarIcon(audio.muted ? "icon-[mdi--volume-off]" : "icon-[mdi--volume-high]")}
							title={muteLabel}
							aria-label={muteLabel}
							active={audio.muted || audio.audible}
							disabled={audio.disabled}
							onClick={audio.onToggle}
						/>
					) : null}
					{captureAction ? (
						<ButtonGroupItem
							icon={toolbarIcon("icon-[mdi--camera-outline]")}
							title={captureAction.label}
							aria-label={captureAction.label}
							disabled={captureAction.disabled}
							onClick={captureAction.onClick}
						/>
					) : null}
					<ButtonGroupItem
						icon={toolbarIcon("icon-[mdi--open-in-new]")}
						title={labels.openExternal}
						aria-label={labels.openExternal}
						disabled={!currentUrl}
						onClick={onOpenExternal}
					/>
				</ButtonGroup>
			</div>

			<div ref={viewportRef} data-browser-viewport="true" className="relative flex min-h-0 flex-1 overflow-hidden">
				{frozenFrame ? (
					<img
						src={frozenFrame.dataUrl}
						alt=""
						aria-hidden="true"
						draggable={false}
						className="pointer-events-none h-full w-full select-none object-fill"
					/>
				) : null}
				{children}
				{!hasPage ? (
					<div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-muted p-6 text-center">
						<span className="icon-[mdi--web] h-8 w-8 text-muted-foreground/30" />
						<span className="text-[12px] text-muted-foreground/60">{labels.empty}</span>
					</div>
				) : null}
				{loading ? (
					<div className="pointer-events-none absolute right-2 top-2 flex items-center gap-1.5 rounded-md bg-background/80 px-2 py-1 text-[11px] text-muted-foreground shadow-sm">
						<span className="icon-[mdi--loading] h-3.5 w-3.5 animate-spin" />
						{labels.loading}
					</div>
				) : null}
				{failed ? (
					<div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-muted p-6 text-center">
						<span className="icon-[mdi--alert-circle-outline] h-8 w-8 text-muted-foreground/40" />
						<span className="text-[12px] text-muted-foreground/70">{failedMessage || labels.failed}</span>
						<Button variant="outline" size="sm" onClick={onRetry}>
							{labels.retry}
						</Button>
					</div>
				) : null}
			</div>
		</div>
	);
}
