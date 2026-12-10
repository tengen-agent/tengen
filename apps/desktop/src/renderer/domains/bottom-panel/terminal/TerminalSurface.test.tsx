// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import type { ComponentProps, JSX, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalEventEnvelope } from "../../../../shared/terminal-ipc";
import { BottomPanelInstanceProvider } from "../registry/instance-context";
import type { BottomPanelHandle } from "../registry/types";

interface FakeTerminalInstance {
	cols: number;
	rows: number;
	options: Record<string, unknown>;
	unicode: { activeVersion: string };
	selection: string;
	focused: boolean;
	clearCount: number;
	selectAllCount: number;
	customKeyHandler: ((event: KeyboardEvent) => boolean) | null;
	dataListeners: Array<(data: string) => void>;
}

const xtermState = vi.hoisted(() => ({
	instances: [] as FakeTerminalInstance[],
}));

const mockT = (key: string) => key;

vi.mock("react-i18next", () => ({
	useTranslation: () => ({ t: mockT }),
}));

vi.mock("@shared/lib/platform", () => ({
	isMac: false,
}));

interface MockMenuItemProps extends Omit<ComponentProps<"button">, "onSelect"> {
	onSelect?: (event: Event) => void;
}

vi.mock("@tengen-agent/ui/dropdown-menu", () => ({
	DropdownMenu: ({
		children,
		open,
		onOpenChange,
	}: {
		children: ReactNode;
		open?: boolean;
		onOpenChange?: (o: boolean) => void;
	}) =>
		open ? (
			<div
				data-testid="mock-dropdown-menu"
				onKeyDown={(event) => {
					if (event.key === "Escape") onOpenChange?.(false);
				}}
			>
				{children}
			</div>
		) : null,
	DropdownMenuTrigger: () => null,
	DropdownMenuContent: ({ children }: { children: ReactNode }) => <div role="menu">{children}</div>,
	DropdownMenuItem: ({ children, onSelect, disabled, ...props }: MockMenuItemProps) => (
		<button type="button" role="menuitem" disabled={disabled} onClick={() => onSelect?.({} as Event)} {...props}>
			{children}
		</button>
	),
	DropdownMenuSeparator: () => <hr />,
	DropdownMenuSub: ({ children }: { children: ReactNode }) => <div>{children}</div>,
	DropdownMenuSubTrigger: ({ children }: { children: ReactNode }) => (
		<button type="button" role="menuitem">
			{children}
		</button>
	),
	DropdownMenuSubContent: ({ children }: { children: ReactNode }) => <div role="menu">{children}</div>,
}));

vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

vi.mock("@xterm/xterm", () => ({
	Terminal: class MockTerminal {
		cols = 80;
		rows = 24;
		options: Record<string, unknown> = {};
		unicode = { activeVersion: "6" };
		selection = "";
		focused = false;
		clearCount = 0;
		selectAllCount = 0;
		customKeyHandler: ((event: KeyboardEvent) => boolean) | null = null;
		dataListeners: Array<(data: string) => void> = [];

		constructor() {
			xtermState.instances.push(this);
		}

		open(): void {}
		loadAddon(): void {}
		write(): void {}
		writeln(): void {}
		dispose(): void {}
		focus(): void {
			this.focused = true;
		}
		clear(): void {
			this.clearCount += 1;
		}
		selectAll(): void {
			this.selectAllCount += 1;
			this.selection = "all terminal output";
		}
		clearSelection(): void {
			this.selection = "";
		}
		hasSelection(): boolean {
			return this.selection.length > 0;
		}
		getSelection(): string {
			return this.selection;
		}
		paste(data: string): void {
			for (const listener of this.dataListeners) listener(data);
		}
		onData(listener: (data: string) => void): { dispose: () => void } {
			this.dataListeners.push(listener);
			return {
				dispose: () => {
					this.dataListeners = this.dataListeners.filter((entry) => entry !== listener);
				},
			};
		}
		attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean): void {
			this.customKeyHandler = handler;
		}
	},
}));

vi.mock("@xterm/addon-fit", () => ({
	FitAddon: class MockFitAddon {
		fit(): void {}
	},
}));

vi.mock("@xterm/addon-serialize", () => ({
	SerializeAddon: class MockSerializeAddon {
		serialize(): string {
			return "serialized";
		}
	},
}));

vi.mock("@xterm/addon-unicode11", () => ({
	Unicode11Addon: class MockUnicode11Addon {},
}));

vi.mock("@xterm/addon-web-links", () => ({
	WebLinksAddon: class MockWebLinksAddon {},
}));

vi.mock("@xterm/addon-webgl", () => ({
	WebglAddon: class MockWebglAddon {
		onContextLoss(): void {}
		dispose(): void {}
	},
}));

const { TerminalSurface } = await import("./TerminalSurface");

function createHandle(overrides: Partial<BottomPanelHandle> = {}): BottomPanelHandle {
	return {
		tabId: "tab-term-1",
		cwd: "/workspace",
		active: true,
		payload: undefined,
		setMeta: () => {},
		setCloseGuard: () => {},
		setPayload: () => {},
		openTerminal: () => "tab-new",
		revealTab: () => true,
		...overrides,
	};
}

describe("TerminalSurface context menu and clipboard flow", () => {
	let terminalEventListener: ((envelope: TerminalEventEnvelope) => void) | null = null;
	let openedCount = 0;
	let ptyWrites: Array<{ terminalId: string; data: string }> = [];
	let clipboardText = "";
	const originalResizeObserver = globalThis.ResizeObserver;

	beforeEach(() => {
		xtermState.instances.length = 0;
		terminalEventListener = null;
		openedCount = 0;
		ptyWrites = [];
		clipboardText = "echo from-clipboard";

		globalThis.ResizeObserver = class MockResizeObserver {
			observe(): void {}
			disconnect(): void {}
			unobserve(): void {}
		} as unknown as typeof ResizeObserver;

		Object.defineProperty(window, "tengen", {
			configurable: true,
			value: {
				terminal: {
					open: async () => {
						openedCount += 1;
						return { terminalId: "pty-1", replay: "", replayTruncated: false };
					},
					write: async (terminalId: string, data: string) => {
						ptyWrites.push({ terminalId, data });
					},
					resize: async () => {},
					close: async () => {},
					foregroundProcess: async () => null,
					loadSnapshot: async () => null,
					saveSnapshot: async () => {},
					onEvent: (listener: (envelope: TerminalEventEnvelope) => void) => {
						terminalEventListener = listener;
						return () => {
							if (terminalEventListener === listener) terminalEventListener = null;
						};
					},
				},
			},
		});

		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: {
				readText: async () => clipboardText,
				writeText: async (next: string) => {
					clipboardText = next;
				},
			},
		});
	});

	afterEach(() => {
		globalThis.ResizeObserver = originalResizeObserver;
		vi.restoreAllMocks();
	});

	function renderSurface(handleOverrides: Partial<BottomPanelHandle> = {}) {
		const store = createStore();
		const handle = createHandle(handleOverrides);
		const renderWith = (nextHandle: BottomPanelHandle): JSX.Element => (
			<Provider store={store}>
				<BottomPanelInstanceProvider value={nextHandle}>
					<TerminalSurface />
				</BottomPanelInstanceProvider>
			</Provider>
		);
		const view = render(renderWith(handle));
		return {
			...view,
			handle,
			rerenderHandle: (next: Partial<BottomPanelHandle>) => view.rerender(renderWith({ ...handle, ...next })),
		};
	}

	it("opens context menu on right-click and executes paste, copy, select-all, and clear while restoring focus", async () => {
		renderSurface();
		await waitFor(() => expect(openedCount).toBe(1));
		const instance = xtermState.instances[0]!;
		const surface = document.querySelector("[data-terminal-surface='tab-term-1']") as HTMLElement;

		// No selection yet: Copy is disabled, Paste is enabled.
		fireEvent.contextMenu(surface, { clientX: 120, clientY: 160 });
		const copyItem = screen.getByRole("menuitem", { name: "bottomPanel.terminal.contextMenu.copy" });
		const pasteItem = screen.getByRole("menuitem", { name: "bottomPanel.terminal.contextMenu.paste" });
		expect((copyItem as HTMLButtonElement).disabled).toBe(true);
		expect((pasteItem as HTMLButtonElement).disabled).toBe(false);

		// Clicking Paste reads clipboard, forwards through xterm paste -> PTY write, closes menu, and refocuses terminal.
		instance.focused = false;
		fireEvent.click(pasteItem);
		await waitFor(() => expect(ptyWrites).toEqual([{ terminalId: "pty-1", data: "echo from-clipboard" }]));
		expect(screen.queryByRole("menu")).toBeNull();
		expect(instance.focused).toBe(true);

		// Select all from context menu, then right-click again to Copy.
		instance.focused = false;
		fireEvent.contextMenu(surface, { clientX: 140, clientY: 180 });
		fireEvent.click(screen.getByRole("menuitem", { name: "bottomPanel.terminal.contextMenu.selectAll" }));
		expect(instance.selectAllCount).toBe(1);
		expect(instance.focused).toBe(true);

		instance.focused = false;
		fireEvent.contextMenu(surface, { clientX: 140, clientY: 180 });
		const enabledCopy = screen.getByRole("menuitem", { name: "bottomPanel.terminal.contextMenu.copy" });
		expect((enabledCopy as HTMLButtonElement).disabled).toBe(false);
		fireEvent.click(enabledCopy);
		await waitFor(() => expect(clipboardText).toBe("all terminal output"));
		expect(screen.queryByRole("menu")).toBeNull();
		expect(instance.focused).toBe(true);

		// Clear screen from context menu.
		instance.focused = false;
		fireEvent.contextMenu(surface, { clientX: 140, clientY: 180 });
		fireEvent.click(screen.getByRole("menuitem", { name: "bottomPanel.terminal.contextMenu.clear" }));
		expect(instance.clearCount).toBe(1);
		expect(screen.queryByRole("menu")).toBeNull();
		expect(instance.focused).toBe(true);
	});

	it("disables Paste after the terminal process exits while keeping Copy, Select all, and Clear usable", async () => {
		renderSurface();
		await waitFor(() => expect(terminalEventListener).not.toBeNull());
		const instance = xtermState.instances[0]!;
		instance.selection = "exit log";

		act(() => {
			terminalEventListener?.({ terminalId: "pty-1", event: { kind: "exit", exitCode: 0 } });
		});

		const surface = document.querySelector("[data-terminal-surface='tab-term-1']") as HTMLElement;
		fireEvent.contextMenu(surface, { clientX: 80, clientY: 90 });

		expect(
			(screen.getByRole("menuitem", { name: "bottomPanel.terminal.contextMenu.paste" }) as HTMLButtonElement).disabled,
		).toBe(true);
		expect(
			(screen.getByRole("menuitem", { name: "bottomPanel.terminal.contextMenu.copy" }) as HTMLButtonElement).disabled,
		).toBe(false);
		expect(
			(screen.getByRole("menuitem", { name: "bottomPanel.terminal.contextMenu.selectAll" }) as HTMLButtonElement)
				.disabled,
		).toBe(false);
		expect(
			(screen.getByRole("menuitem", { name: "bottomPanel.terminal.contextMenu.clear" }) as HTMLButtonElement).disabled,
		).toBe(false);
	});

	it("closes an open context menu when the terminal tab becomes inactive", async () => {
		const { rerenderHandle } = renderSurface();
		await waitFor(() => expect(openedCount).toBe(1));
		const surface = document.querySelector("[data-terminal-surface='tab-term-1']") as HTMLElement;

		fireEvent.contextMenu(surface, { clientX: 100, clientY: 100 });
		expect(screen.getByRole("menu")).toBeTruthy();

		rerenderHandle({ active: false });
		expect(screen.queryByRole("menu")).toBeNull();
	});

	it("wires Ctrl+V paste and selection-aware Ctrl+C through xterm custom key event handler", async () => {
		renderSurface();
		await waitFor(() => expect(openedCount).toBe(1));
		const instance = xtermState.instances[0]!;
		const handler = instance.customKeyHandler;
		expect(handler).not.toBeNull();

		// Ctrl+V pastes clipboard text into PTY instead of letting xterm swallow it.
		const pasteEvent = new KeyboardEvent("keydown", { key: "v", ctrlKey: true, cancelable: true });
		expect(handler?.(pasteEvent)).toBe(false);
		expect(pasteEvent.defaultPrevented).toBe(true);
		await waitFor(() => expect(ptyWrites).toEqual([{ terminalId: "pty-1", data: "echo from-clipboard" }]));

		// Ctrl+C with selection copies and clears selection; next Ctrl+C passes through for SIGINT.
		instance.selection = "error line";
		const copyEvent = new KeyboardEvent("keydown", { key: "c", ctrlKey: true, cancelable: true });
		expect(handler?.(copyEvent)).toBe(false);
		await waitFor(() => expect(clipboardText).toBe("error line"));
		expect(instance.selection).toBe("");

		const sigintEvent = new KeyboardEvent("keydown", { key: "c", ctrlKey: true, cancelable: true });
		expect(handler?.(sigintEvent)).toBe(true);
	});
});
