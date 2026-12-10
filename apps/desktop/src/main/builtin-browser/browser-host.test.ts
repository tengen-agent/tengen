import { EventEmitter } from "node:events";
import type { View, WebContents, WebContentsView } from "electron";
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
	BrowserWindow: class {},
	View: class {},
	WebContentsView: class {},
	shell: { openExternal: vi.fn(), openPath: vi.fn() },
}));

import type { BrowserRect } from "../../shared/builtin-browser.js";
import { type BackingWindowLike, BrowserBackingHost } from "./backing-host.js";
import { flattenAxTree, isAllowedCdpMethod } from "./browser-cdp.js";
import { BuiltinBrowserHost } from "./browser-host.js";
import { BuiltinBrowserPane, type HostWindowLike } from "./browser-pane.js";

function createFakeWindow(
	width = 1400,
	height = 900,
): HostWindowLike & {
	children: View[];
	destroyed: boolean;
} {
	const children: View[] = [];
	const win = {
		children,
		destroyed: false,
		isDestroyed: () => win.destroyed,
		getContentSize: () => [width, height] as [number, number],
		setContentSize: vi.fn(),
		destroy: vi.fn(() => {
			win.destroyed = true;
		}),
		contentView: {
			get children() {
				return children;
			},
			addChildView(view: View) {
				if (!children.includes(view)) children.push(view);
			},
			removeChildView(view: View) {
				const idx = children.indexOf(view);
				if (idx >= 0) children.splice(idx, 1);
			},
		},
	};
	return win;
}

interface FakeGuestControl {
	readonly wc: WebContents;
	readonly surface: View;
	readonly view: WebContentsView;
	readonly loadCalls: string[];
	readonly insertedCss: string[];
	readonly setBoundsCalls: BrowserRect[];
	readonly cdpSend: ReturnType<typeof vi.fn>;
	readonly cdpDetach: ReturnType<typeof vi.fn>;
	readonly setAudioMuted: ReturnType<typeof vi.fn>;
	emitAudio(audible: boolean): void;
	triggerWindowOpen(url: string): void;
	closeCount: number;
}

function createFakeGuestFactory(
	options: {
		onLoadUrl?: (
			url: string,
			emitter: EventEmitter,
			setCurrent: (url: string, title?: string) => void,
		) => Promise<void>;
		cdpHandler?: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
	} = {},
) {
	let nextId = 100;
	const created: FakeGuestControl[] = [];

	const factory = (): { surface: View; view: WebContentsView } => {
		const id = ++nextId;
		const emitter = new EventEmitter();
		const debuggerEmitter = new EventEmitter();
		let currentUrl = "about:blank";
		let currentTitle = "";
		let destroyed = false;
		let throttled = true;
		let debuggerAttached = false;
		let windowOpenHandler: ((details: { url: string }) => { action: "deny" }) | undefined;
		const loadCalls: string[] = [];
		const insertedCss: string[] = [];
		const setBoundsCalls: BrowserRect[] = [];
		let cssSeq = 0;

		const cdpDetach = vi.fn(() => {
			debuggerAttached = false;
		});
		const cdpSend = vi.fn(async (method: string, params?: Record<string, unknown>) => {
			if (options.cdpHandler) return options.cdpHandler(method, params);
			if (method === "Accessibility.getFullAXTree") {
				return {
					nodes: [
						{
							nodeId: "1",
							role: { value: "RootWebArea" },
							name: { value: currentTitle || "Page" },
							childIds: ["2"],
						},
						{ nodeId: "2", role: { value: "button" }, name: { value: "Submit" }, backendDOMNodeId: 77 },
					],
				};
			}
			if (method === "Page.captureScreenshot") return { data: "anBn" };
			if (method === "DOM.resolveNode") return { object: { objectId: "obj-1" } };
			if (method === "Runtime.callFunctionOn") return { result: { value: { x: 50, y: 40 } } };
			if (method === "Runtime.evaluate") return { result: { value: 42 } };
			return {};
		});
		const setAudioMuted = vi.fn();

		const setCurrent = (url: string, title?: string) => {
			currentUrl = url;
			if (title !== undefined) currentTitle = title;
		};

		const wc = Object.assign(emitter, {
			id,
			mainFrame: { processId: 1, routingId: 1 },
			isDestroyed: () => destroyed,
			isLoading: () => false,
			getURL: () => currentUrl,
			getTitle: () => currentTitle,
			getBackgroundThrottling: () => throttled,
			setBackgroundThrottling: (next: boolean) => {
				throttled = next;
			},
			setAudioMuted,
			navigationHistory: {
				canGoBack: () => false,
				canGoForward: () => false,
				goBack: vi.fn(),
				goForward: vi.fn(),
			},
			session: {
				setPermissionRequestHandler: vi.fn(),
			},
			setWindowOpenHandler: (handler: (details: { url: string }) => { action: "deny" }) => {
				windowOpenHandler = handler;
			},
			insertCSS: vi.fn(async (css: string) => {
				insertedCss.push(css);
				return `css-${++cssSeq}`;
			}),
			removeInsertedCSS: vi.fn(async () => undefined),
			loadURL: vi.fn(async (url: string) => {
				loadCalls.push(url);
				if (options.onLoadUrl) {
					await options.onLoadUrl(url, emitter, setCurrent);
					return;
				}
				emitter.emit("did-start-navigation", {}, url, false, true);
				currentUrl = url;
				currentTitle = `Title:${new URL(url).hostname || "local"}`;
				emitter.emit("did-navigate", {}, url);
				emitter.emit("dom-ready");
			}),
			reload: vi.fn(),
			reloadIgnoringCache: vi.fn(),
			stop: vi.fn(),
			close: vi.fn(() => {
				destroyed = true;
				control.closeCount += 1;
			}),
			capturePage: vi.fn(async () => ({
				isEmpty: () => false,
				getSize: () => ({ width: 800, height: 600 }),
				toPNG: () => Buffer.from("png"),
				toJPEG: () => Buffer.from("jpg"),
			})),
			debugger: Object.assign(debuggerEmitter, {
				isAttached: () => debuggerAttached,
				attach: vi.fn(() => {
					debuggerAttached = true;
				}),
				detach: cdpDetach,
				sendCommand: cdpSend,
			}),
		}) as unknown as WebContents;

		let viewBounds: BrowserRect = { x: 0, y: 0, width: 0, height: 0 };
		const view = {
			webContents: wc,
			setBounds: vi.fn((bounds: BrowserRect) => {
				viewBounds = bounds;
			}),
			getBounds: () => viewBounds,
			setVisible: vi.fn(),
		} as unknown as WebContentsView;

		const surfaceChildren: View[] = [];
		const surface = {
			addChildView: (child: View) => {
				if (!surfaceChildren.includes(child)) surfaceChildren.push(child);
			},
			removeChildView: (child: View) => {
				const idx = surfaceChildren.indexOf(child);
				if (idx >= 0) surfaceChildren.splice(idx, 1);
			},
			setBounds: vi.fn((bounds: BrowserRect) => {
				setBoundsCalls.push(bounds);
			}),
			getBounds: () => setBoundsCalls.at(-1) ?? { x: 0, y: 0, width: 0, height: 0 },
			setVisible: vi.fn(),
		} as unknown as View;

		const control: FakeGuestControl = {
			wc,
			surface,
			view,
			loadCalls,
			insertedCss,
			setBoundsCalls,
			cdpSend,
			cdpDetach,
			setAudioMuted,
			emitAudio: (audible: boolean) => {
				emitter.emit("audio-state-changed", { audible });
			},
			triggerWindowOpen: (url: string) => {
				windowOpenHandler?.({ url });
			},
			closeCount: 0,
		};
		created.push(control);
		return { surface, view };
	};

	return { factory, created };
}

describe("BuiltinBrowserHost", () => {
	it("preserves pages across tab, workspace, and panel visibility switches without reloading", async () => {
		const mainWindow = createFakeWindow(1400, 900);
		const backingHost = new BrowserBackingHost({
			createWindow: (size) => createFakeWindow(size.width, size.height) as unknown as BackingWindowLike,
		});
		const guests = createFakeGuestFactory();
		let now = 1_000;
		let seq = 0;

		const host = new BuiltinBrowserHost({
			backingHost,
			initialTheme: "dark",
			getZoomFactor: () => 1.25,
			now: () => {
				now += 10;
				return now;
			},
			createTabId: () => `tab-${++seq}`,
			createPane: ({ backingHost: bh, initialTheme, onState, onOpenNewTab }) =>
				new BuiltinBrowserPane({
					backingHost: bh,
					initialTheme,
					onState,
					onOpenNewTab,
					createNativeViews: guests.factory,
				}),
		});
		host.setWindow(mainWindow);

		const tabA = await host.createTab({ workspaceId: "/work/a", url: "https://a.example.com/" });
		const tabB = await host.createTab({ workspaceId: "/work/b", url: "https://b.example.com/" });

		// Present tab A -> mounted in mainWindow with 1.25x zoom scaling.
		host.setPresentation({
			workspaceId: "/work/a",
			tabId: tabA.tabId,
			visible: true,
			bounds: { x: 400, y: 80, width: 600, height: 500 },
		});
		expect(mainWindow.children).toContain(guests.created[0]!.surface);
		expect(guests.created[0]!.setBoundsCalls.at(-1)).toEqual({ x: 500, y: 100, width: 750, height: 625 });
		expect(guests.created[0]!.insertedCss).toContain(":root { color-scheme: dark; }");

		// Switch to workspace B -> tab A parks in backingHost without reloading.
		host.setPresentation({
			workspaceId: "/work/b",
			tabId: tabB.tabId,
			visible: true,
			bounds: { x: 400, y: 80, width: 600, height: 500 },
		});
		expect(mainWindow.children).not.toContain(guests.created[0]!.surface);
		expect(mainWindow.children).toContain(guests.created[1]!.surface);
		expect(backingHost.parkedCount).toBe(1);

		// Collapse panel -> both parked, zero reloads.
		host.hidePresentation();
		expect(mainWindow.children).toHaveLength(0);
		expect(backingHost.parkedCount).toBe(2);

		// Switch back to tab A -> exact same WebContentsView reattached, still only 1 loadURL call.
		host.setPresentation({
			workspaceId: "/work/a",
			tabId: tabA.tabId,
			visible: true,
			bounds: { x: 400, y: 80, width: 600, height: 500 },
		});
		expect(mainWindow.children).toContain(guests.created[0]!.surface);
		expect(guests.created[0]!.loadCalls).toEqual(["https://a.example.com/"]);
		expect(guests.created[1]!.loadCalls).toEqual(["https://b.example.com/"]);

		// Renderer reload only detaches presentation; pages remain intact for listTabs rehydration.
		host.detachPresentation();
		expect(mainWindow.children).toHaveLength(0);
		expect(host.listTabs("/work/a").tabs.map((t) => t.tabId)).toEqual([tabA.tabId]);
		expect(host.listTabs("/work/b").tabs.map((t) => t.tabId)).toEqual([tabB.tabId]);

		host.dispose();
	});

	it("opens window.open links in a new tab of the same workspace and prevents stale async navigation cross-talk", async () => {
		const mainWindow = createFakeWindow();
		const backingHost = new BrowserBackingHost({
			createWindow: (size) => createFakeWindow(size.width, size.height) as unknown as BackingWindowLike,
		});
		const pendingNavs = new Map<string, () => void>();
		const guests = createFakeGuestFactory({
			onLoadUrl: async (url, emitter, setCurrent) => {
				if (url.includes("slow.example.com")) {
					await new Promise<void>((resolve) => {
						pendingNavs.set(url, () => {
							emitter.emit("did-start-navigation", {}, url, false, true);
							setCurrent(url, "Slow");
							emitter.emit("did-navigate", {}, url);
							resolve();
						});
					});
					return;
				}
				emitter.emit("did-start-navigation", {}, url, false, true);
				setCurrent(url, "Fast");
				emitter.emit("did-navigate", {}, url);
			},
		});

		let seq = 0;
		const host = new BuiltinBrowserHost({
			backingHost,
			createTabId: () => `tab-${++seq}`,
			createPane: ({ backingHost: bh, initialTheme, onState, onOpenNewTab }) =>
				new BuiltinBrowserPane({
					backingHost: bh,
					initialTheme,
					onState,
					onOpenNewTab,
					createNativeViews: guests.factory,
				}),
		});
		host.setWindow(mainWindow);

		const tab1 = await host.createTab({ workspaceId: "/work/a", url: "https://first.example.com/" });
		// Trigger slow navigation on tab1, then supersede with a fast navigation on tab1.
		const slowPromise = host.navigate({
			workspaceId: "/work/a",
			tabId: tab1.tabId,
			url: "https://slow.example.com/",
		});
		const fastResult = await host.navigate({
			workspaceId: "/work/a",
			tabId: tab1.tabId,
			url: "https://fast.example.com/",
		});
		expect(fastResult?.url).toBe("https://fast.example.com/");

		// Finish the superseded slow navigation -> must return null and NOT overwrite fast URL.
		pendingNavs.get("https://slow.example.com/")?.();
		expect(await slowPromise).toBeNull();
		expect(host.listTabs("/work/a").tabs[0]?.url).toBe("https://fast.example.com/");

		// Clicking target="_blank" opens a new tab in the same workspace without overwriting tab1.
		guests.created[0]!.triggerWindowOpen("https://popup.example.com/");
		await vi.waitFor(() => expect(host.listTabs("/work/a").tabs).toHaveLength(2));
		expect(host.listTabs("/work/a").tabs[0]?.url).toBe("https://fast.example.com/");
		expect(host.listTabs("/work/a").tabs[1]?.url).toBe("https://popup.example.com/");

		host.dispose();
	});

	it("evicts oldest idle background panes via bounded LRU while exempting audible tabs and restores lazily", async () => {
		const mainWindow = createFakeWindow();
		const backingHost = new BrowserBackingHost({
			createWindow: (size) => createFakeWindow(size.width, size.height) as unknown as BackingWindowLike,
		});
		const guests = createFakeGuestFactory();
		let now = 100;
		let seq = 0;

		const host = new BuiltinBrowserHost({
			backingHost,
			maxLiveBackgroundPanes: 1,
			now: () => {
				now += 10;
				return now;
			},
			createTabId: () => `tab-${++seq}`,
			createPane: ({ backingHost: bh, initialTheme, onState, onOpenNewTab }) =>
				new BuiltinBrowserPane({
					backingHost: bh,
					initialTheme,
					onState,
					onOpenNewTab,
					createNativeViews: guests.factory,
				}),
		});
		host.setWindow(mainWindow);

		const t1 = await host.createTab({ workspaceId: "/w", url: "https://one.example.com/" });
		guests.created[0]!.emitAudio(true); // t1 is audible -> exempt from LRU eviction!
		const t2 = await host.createTab({ workspaceId: "/w", url: "https://two.example.com/" });
		const t3 = await host.createTab({ workspaceId: "/w", url: "https://three.example.com/" });

		// Present t3 -> t1 is exempt (audible), t2 is the single allowed background pane.
		host.setPresentation({
			workspaceId: "/w",
			tabId: t3.tabId,
			visible: true,
			bounds: { x: 0, y: 0, width: 800, height: 600 },
		});
		expect(host.listTabs("/w").tabs.find((t) => t.tabId === t1.tabId)?.discarded).toBe(false);
		expect(host.listTabs("/w").tabs.find((t) => t.tabId === t2.tabId)?.discarded).toBe(false);

		// Create t4 -> background non-exempt panes exceed limit 1, so oldest idle t2 is discarded while audible t1 stays live!
		const t4 = await host.createTab({ workspaceId: "/w", url: "https://four.example.com/" });
		host.setPresentation({
			workspaceId: "/w",
			tabId: t4.tabId,
			visible: true,
			bounds: { x: 0, y: 0, width: 800, height: 600 },
		});
		expect(host.listTabs("/w").tabs.find((t) => t.tabId === t1.tabId)?.discarded).toBe(false);
		expect(host.listTabs("/w").tabs.find((t) => t.tabId === t2.tabId)?.discarded).toBe(true);
		expect(host.listTabs("/w").tabs.find((t) => t.tabId === t2.tabId)?.url).toBe("https://two.example.com/");

		// Re-selecting discarded t2 lazily restores it with its remembered URL.
		host.selectTab("/w", t2.tabId);
		await vi.waitFor(() => expect(host.listTabs("/w").tabs.find((t) => t.tabId === t2.tabId)?.discarded).toBe(false));
		expect(host.listTabs("/w").tabs.find((t) => t.tabId === t2.tabId)?.url).toBe("https://two.example.com/");

		host.dispose();
	});

	it("isolates companion agent sessions, enforces CDP allowlist, and detaches debugger on timeout", async () => {
		const mainWindow = createFakeWindow();
		const backingHost = new BrowserBackingHost({
			createWindow: (size) => createFakeWindow(size.width, size.height) as unknown as BackingWindowLike,
		});
		let hangCdp = false;
		const guests = createFakeGuestFactory({
			cdpHandler: async (method) => {
				if (hangCdp && method === "Runtime.evaluate") {
					return new Promise(() => undefined);
				}
				if (method === "Accessibility.getFullAXTree") {
					return {
						nodes: [
							{ nodeId: "1", role: { value: "RootWebArea" }, name: { value: "App" }, childIds: ["2"] },
							{ nodeId: "2", role: { value: "button" }, name: { value: "Run" }, backendDOMNodeId: 99 },
						],
					};
				}
				if (method === "Page.captureScreenshot") return { data: "c2hvdA==" };
				if (method === "DOM.resolveNode") return { object: { objectId: "obj-99" } };
				if (method === "Runtime.callFunctionOn") return { result: { value: { x: 25, y: 25 } } };
				if (method === "Runtime.evaluate") return { result: { value: "ok" } };
				return {};
			},
		});

		let seq = 0;
		const host = new BuiltinBrowserHost({
			backingHost,
			cdpTimeoutMs: 120,
			createTabId: () => `tab-${++seq}`,
			createPane: ({ backingHost: bh, initialTheme, onState, onOpenNewTab }) =>
				new BuiltinBrowserPane({
					backingHost: bh,
					initialTheme,
					onState,
					onOpenNewTab,
					createNativeViews: guests.factory,
				}),
		});
		host.setWindow(mainWindow);

		// Session A navigates in background (panel hidden!) without revealing or stealing focus.
		const navA = await host.agentNavigate({
			sessionId: "session-a",
			workspaceId: "/work/a",
			url: "https://app-a.example.com/",
		});
		expect(navA?.url).toBe("https://app-a.example.com/");

		// Session B in workspace B cannot fall back to Session A's page.
		await expect(host.agentSnapshot({ sessionId: "session-b", workspaceId: "/work/b" })).rejects.toThrow(
			/No built-in browser page/,
		);

		// Session A can snapshot, click, screenshot, evaluate while hidden/parked.
		const snap = await host.agentSnapshot({ sessionId: "session-a", workspaceId: "/work/a" });
		expect(snap.tree).toContain('e2 button "Run"');
		await host.agentClick({ sessionId: "session-a", workspaceId: "/work/a", uid: "e2" });
		const shot = await host.agentScreenshot({ sessionId: "session-a", workspaceId: "/work/a" });
		expect(shot.data).toBe("c2hvdA==");

		// CDP allowlist blocks high-risk methods (Cookie/Network/Target).
		expect(isAllowedCdpMethod("Network.getCookies")).toBe(false);
		expect(isAllowedCdpMethod("DOM.getDocument")).toBe(true);
		await expect(
			host.agentCdp({ sessionId: "session-a", workspaceId: "/work/a", method: "Network.getCookies" }),
		).rejects.toThrow(/not allowed/i);

		// Timeout detaches debugger so stuck dialogs cannot hang the agent forever.
		hangCdp = true;
		await expect(
			host.agentEvaluate({ sessionId: "session-a", workspaceId: "/work/a", expression: "while(true){}" }),
		).rejects.toThrow(/timed out/i);
		expect(guests.created[0]!.wc.debugger.isAttached()).toBe(false);

		// Pure AXTree flattener skips ignored nodes.
		const flat = flattenAxTree([
			{ nodeId: "1", ignored: true, childIds: ["2"] },
			{ nodeId: "2", role: { value: "link" }, name: { value: "Home" }, backendDOMNodeId: 12 },
		]);
		expect(flat.tree).toBe('- e1 link "Home"');
		expect(flat.uids.get("e1")).toBe(12);

		host.dispose();
	});
});
