// @vitest-environment jsdom
import { acquireBrowserOcclusion } from "@shared/lib/browser-occlusion";
import { activityPanelOpenAtom } from "@shared/store/atoms";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import type { PropsWithChildren } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	BrowserHostEvent,
	BrowserTabState,
	BrowserWorkspaceSnapshot,
	BuiltinBrowserApi,
} from "../../../../shared/builtin-browser";
import { ActivityTabActivationContextProvider } from "../registry/activation-context";
import { ActivityPanelContextProvider } from "../registry/context";
import { useBrowserPanelModel } from "./useBrowserPanelModel";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

function makeTab(overrides: Partial<BrowserTabState> = {}): BrowserTabState {
	return {
		workspaceId: "/work/project",
		tabId: "tab-1",
		url: "https://example.com/",
		title: "Example",
		isLoading: false,
		canGoBack: false,
		canGoForward: false,
		audioMuted: false,
		audible: false,
		discarded: false,
		navigationVersion: 1,
		lastActiveAt: 100,
		...overrides,
	};
}

function createFakeBrowserApi() {
	const listeners = new Set<(event: BrowserHostEvent) => void>();
	const api: BuiltinBrowserApi = {
		listTabs: vi.fn(async (workspaceId: string): Promise<BrowserWorkspaceSnapshot> => ({
			workspaceId,
			tabs: [],
			activeTabId: null,
		})),
		createTab: vi.fn(async ({ workspaceId }) => makeTab({ workspaceId, tabId: "tab-new", url: "", title: "" })),
		closeTab: vi.fn(async (workspaceId) => ({ workspaceId, tabs: [], activeTabId: null })),
		selectTab: vi.fn(async () => null),
		navigate: vi.fn(async ({ workspaceId, tabId, url }) =>
			makeTab({ workspaceId, tabId: tabId ?? "tab-1", url: url ?? "" }),
		),
		action: vi.fn(async () => undefined),
		setAudioMuted: vi.fn(async () => true),
		openExternal: vi.fn(async () => undefined),
		setPresentation: vi.fn(async () => undefined),
		hidePresentation: vi.fn(async () => undefined),
		captureSnapshot: vi.fn(async () => ({
			dataUrl: "data:image/jpeg;base64,ZnJvemVu",
			width: 800,
			height: 600,
			url: "https://example.com/",
		})),
		onEvent: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
	return {
		api,
		emit: (event: BrowserHostEvent) => {
			for (const listener of listeners) listener(event);
		},
	};
}

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

describe("useBrowserPanelModel (host-owned browser connector)", () => {
	it("hydrates tabs from Main and ignores stale listTabs replies after switching workspace", async () => {
		const { api } = createFakeBrowserApi();
		let resolveFirst!: (snapshot: BrowserWorkspaceSnapshot) => void;
		(api.listTabs as ReturnType<typeof vi.fn>).mockImplementation((workspaceId: string) => {
			if (workspaceId === "/work/a") {
				return new Promise<BrowserWorkspaceSnapshot>((resolve) => {
					resolveFirst = resolve;
				});
			}
			return Promise.resolve({
				workspaceId: "/work/b",
				tabs: [makeTab({ workspaceId: "/work/b", tabId: "tab-b", url: "https://b.test/" })],
				activeTabId: "tab-b",
			});
		});
		Object.defineProperty(window, "tengen", { configurable: true, value: { browser: api } });

		const store = createStore();
		store.set(activityPanelOpenAtom, true);
		let workspaceId = "/work/a";
		const Wrapper = ({ children }: PropsWithChildren) => (
			<Provider store={store}>
				<ActivityPanelContextProvider
					value={{ workspace: { id: workspaceId, cwd: workspaceId, runtimeIds: [] }, knowledgeHistory: false }}
				>
					<ActivityTabActivationContextProvider value={true}>{children}</ActivityTabActivationContextProvider>
				</ActivityPanelContextProvider>
			</Provider>
		);

		const hook = renderHook(() => useBrowserPanelModel(), { wrapper: Wrapper });
		workspaceId = "/work/b";
		hook.rerender();

		await waitFor(() => expect(hook.result.current.currentUrl).toBe("https://b.test/"));

		// A delayed reply from workspace A must NOT clobber workspace B's tab or address bar.
		await act(async () => {
			resolveFirst({
				workspaceId: "/work/a",
				tabs: [makeTab({ workspaceId: "/work/a", tabId: "tab-a", url: "https://a.test/" })],
				activeTabId: "tab-a",
			});
			await Promise.resolve();
		});
		expect(hook.result.current.workspaceId).toBe("/work/b");
		expect(hook.result.current.activeTabId).toBe("tab-b");
		expect(hook.result.current.currentUrl).toBe("https://b.test/");
	});

	it("captures a frozen frame and hides native presentation when occluded, then restores native view", async () => {
		const { api } = createFakeBrowserApi();
		(api.listTabs as ReturnType<typeof vi.fn>).mockResolvedValue({
			workspaceId: "/work/project",
			tabs: [makeTab()],
			activeTabId: "tab-1",
		});
		Object.defineProperty(window, "tengen", { configurable: true, value: { browser: api } });

		const store = createStore();
		store.set(activityPanelOpenAtom, true);
		const Wrapper = ({ children }: PropsWithChildren) => (
			<Provider store={store}>
				<ActivityPanelContextProvider
					value={{ workspace: { id: "/work/project", cwd: "/work/project", runtimeIds: [] }, knowledgeHistory: false }}
				>
					<ActivityTabActivationContextProvider value={true}>{children}</ActivityTabActivationContextProvider>
				</ActivityPanelContextProvider>
			</Provider>
		);

		const hook = renderHook(() => useBrowserPanelModel(), { wrapper: Wrapper });
		const viewport = document.createElement("div");
		viewport.getBoundingClientRect = () =>
			({ left: 400, top: 80, right: 1200, bottom: 780, width: 800, height: 700, x: 400, y: 80, toJSON: () => ({}) }) as DOMRect;
		(hook.result.current.viewportRef as { current: HTMLDivElement | null }).current = viewport;

		await waitFor(() => expect(hook.result.current.activeTabId).toBe("tab-1"));
		hook.rerender();

		await waitFor(() =>
			expect(api.setPresentation).toHaveBeenCalledWith({
				workspaceId: "/work/project",
				tabId: "tab-1",
				visible: true,
				bounds: { x: 400, y: 80, width: 800, height: 700 },
			}),
		);

		let release!: () => void;
		act(() => {
			release = acquireBrowserOcclusion();
		});
		await waitFor(() => expect(api.captureSnapshot).toHaveBeenCalledWith("/work/project", "tab-1"));
		await waitFor(() => expect(hook.result.current.frozenFrame?.dataUrl).toBe("data:image/jpeg;base64,ZnJvemVu"));
		expect(api.hidePresentation).toHaveBeenCalled();

		act(() => {
			release();
		});
		await waitFor(() => expect(hook.result.current.frozenFrame).toBeNull());
	});

	it("discards stale navigate responses when the user switches tabs mid-flight", async () => {
		const { api } = createFakeBrowserApi();
		(api.listTabs as ReturnType<typeof vi.fn>).mockResolvedValue({
			workspaceId: "/work/project",
			tabs: [
				makeTab({ tabId: "tab-1", url: "https://one.test/" }),
				makeTab({ tabId: "tab-2", url: "https://two.test/" }),
			],
			activeTabId: "tab-1",
		});
		let finishNav!: (tab: BrowserTabState) => void;
		(api.navigate as ReturnType<typeof vi.fn>).mockImplementation(
			() =>
				new Promise<BrowserTabState>((resolve) => {
					finishNav = resolve;
				}),
		);
		Object.defineProperty(window, "tengen", { configurable: true, value: { browser: api } });

		const store = createStore();
		store.set(activityPanelOpenAtom, true);
		const Wrapper = ({ children }: PropsWithChildren) => (
			<Provider store={store}>
				<ActivityPanelContextProvider
					value={{ workspace: { id: "/work/project", cwd: "/work/project", runtimeIds: [] }, knowledgeHistory: false }}
				>
					<ActivityTabActivationContextProvider value={true}>{children}</ActivityTabActivationContextProvider>
				</ActivityPanelContextProvider>
			</Provider>
		);

		const hook = renderHook(() => useBrowserPanelModel(), { wrapper: Wrapper });
		await waitFor(() => expect(hook.result.current.activeTabId).toBe("tab-1"));

		act(() => {
			hook.result.current.onAddressChange("https://slow.test/");
		});
		act(() => {
			hook.result.current.onAddressSubmit({ preventDefault: () => undefined } as unknown as React.FormEvent);
		});
		act(() => {
			hook.result.current.onSelectTab("tab-2");
		});
		expect(hook.result.current.activeTabId).toBe("tab-2");
		expect(hook.result.current.address).toBe("https://two.test/");

		await act(async () => {
			finishNav(makeTab({ tabId: "tab-1", url: "https://slow.test/" }));
			await Promise.resolve();
		});
		expect(hook.result.current.activeTabId).toBe("tab-2");
		expect(hook.result.current.address).toBe("https://two.test/");
	});
});
