import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { BrowserPanelView, type BrowserPanelViewProps } from "./index";

const baseLabels: BrowserPanelViewProps["labels"] = {
	noSession: "No workspace selected",
	back: "Back",
	forward: "Forward",
	reload: "Reload",
	stop: "Stop",
	openExternal: "Open External",
	addressPlaceholder: "Enter URL",
	empty: "Open a page to preview",
	loading: "Loading",
	failed: "Load failed",
	retry: "Retry",
	newTab: "New Tab",
	closeTab: "Close Tab",
	untitledTab: "Untitled",
	mute: "Mute",
	unmute: "Unmute",
};

function makeProps(overrides: Partial<BrowserPanelViewProps> = {}): BrowserPanelViewProps {
	return {
		workspaceId: "ws-1",
		address: "",
		currentUrl: "",
		hasPage: false,
		loading: false,
		canBack: false,
		canForward: false,
		failed: false,
		viewportRef: () => undefined,
		labels: baseLabels,
		onAddressChange: () => undefined,
		onAddressSubmit: () => undefined,
		onBack: () => undefined,
		onForward: () => undefined,
		onReload: () => undefined,
		onStop: () => undefined,
		onOpenExternal: () => undefined,
		onRetry: () => undefined,
		...overrides,
	};
}

describe("BrowserPanelView", () => {
	it("renders empty state when no page is open and never emits a legacy webview tag", () => {
		const markup = renderToStaticMarkup(<BrowserPanelView {...makeProps()} />);
		expect(markup).toContain("Open a page to preview");
		expect(markup).not.toContain("<webview");
	});

	it("renders Scheme A inner multi-tab strip, audio mute control, and frozen frame underlay", () => {
		const markup = renderToStaticMarkup(
			<BrowserPanelView
				{...makeProps({
					address: "https://example.com",
					currentUrl: "https://example.com",
					hasPage: true,
					tabs: [
						{
							tabId: "t1",
							url: "https://example.com",
							title: "Docs",
							isLoading: false,
							audible: true,
							audioMuted: false,
							discarded: false,
						},
						{
							tabId: "t2",
							url: "https://tengen.dev",
							title: "Tengen",
							isLoading: false,
							audible: false,
							audioMuted: false,
							discarded: true,
						},
					],
					activeTabId: "t1",
					audio: {
						muted: false,
						audible: true,
						disabled: false,
						onToggle: () => undefined,
					},
					frozenFrame: {
						dataUrl: "data:image/jpeg;base64,ZmFrZQ==",
						width: 640,
						height: 480,
					},
					onSelectTab: () => undefined,
					onCreateTab: () => undefined,
					onCloseTab: () => undefined,
				})}
			/>,
		);
		expect(markup).toContain("Docs");
		expect(markup).toContain("Tengen");
		expect(markup).toContain('aria-label="Mute"');
		expect(markup).toContain('aria-label="New Tab"');
		expect(markup).toContain('src="data:image/jpeg;base64,ZmFrZQ=="');
		expect(markup).not.toContain("<webview");
	});

	it("renders load error overlay with retry button when navigation fails", () => {
		const withMessage = renderToStaticMarkup(
			<BrowserPanelView
				{...makeProps({
					address: "https://broken.test",
					currentUrl: "https://broken.test",
					hasPage: true,
					failed: true,
					failedMessage: "ERR_CONNECTION_REFUSED",
				})}
			/>,
		);
		expect(withMessage).toContain("ERR_CONNECTION_REFUSED");
		expect(withMessage).toContain("Retry");

		const fallbackLabel = renderToStaticMarkup(
			<BrowserPanelView
				{...makeProps({
					address: "https://broken.test",
					currentUrl: "https://broken.test",
					hasPage: true,
					failed: true,
				})}
			/>,
		);
		expect(fallbackLabel).toContain("Load failed");
		expect(fallbackLabel).toContain("Retry");
	});
});
