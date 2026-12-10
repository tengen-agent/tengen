import { describe, expect, it, vi } from "vitest";
import {
	buildTerminalContextMenuItems,
	copyTerminalSelection,
	createTerminalKeyEventHandler,
	pasteToTerminal,
	type TerminalClipboardApi,
	type TerminalClipboardTarget,
} from "./terminal-clipboard";

function createFakeTerminal(initialSelection = ""): {
	terminal: TerminalClipboardTarget;
	readonly pasted: readonly string[];
	readonly selection: string;
} {
	let currentSelection = initialSelection;
	const pasted: string[] = [];
	const terminal: TerminalClipboardTarget = {
		hasSelection: () => currentSelection.length > 0,
		getSelection: () => currentSelection,
		clearSelection: () => {
			currentSelection = "";
		},
		paste: (data: string) => {
			pasted.push(data);
		},
	};
	return {
		terminal,
		pasted,
		get selection() {
			return currentSelection;
		},
	};
}

function createFakeClipboard(initialText = ""): {
	api: TerminalClipboardApi;
	readonly text: string;
	readonly readCount: number;
	readonly writeCount: number;
} {
	let currentText = initialText;
	let readCount = 0;
	let writeCount = 0;
	return {
		api: {
			readText: async () => {
				readCount += 1;
				return currentText;
			},
			writeText: async (next: string) => {
				writeCount += 1;
				currentText = next;
			},
		},
		get text() {
			return currentText;
		},
		get readCount() {
			return readCount;
		},
		get writeCount() {
			return writeCount;
		},
	};
}

function createKeyEvent(overrides: Partial<KeyboardEvent> & { type?: string; key: string }): {
	event: KeyboardEvent;
	readonly defaultPrevented: boolean;
} {
	let defaultPrevented = false;
	const event = {
		type: overrides.type ?? "keydown",
		key: overrides.key,
		ctrlKey: overrides.ctrlKey ?? false,
		shiftKey: overrides.shiftKey ?? false,
		altKey: overrides.altKey ?? false,
		metaKey: overrides.metaKey ?? false,
		preventDefault: () => {
			defaultPrevented = true;
		},
	} as unknown as KeyboardEvent;
	return {
		event,
		get defaultPrevented() {
			return defaultPrevented;
		},
	};
}

describe("copyTerminalSelection", () => {
	it("copies selected text into the clipboard when a selection exists", async () => {
		const fake = createFakeTerminal("npm run test");
		const clipboard = createFakeClipboard();

		await expect(copyTerminalSelection(fake.terminal, clipboard.api)).resolves.toBe(true);
		expect(clipboard.text).toBe("npm run test");
		expect(clipboard.writeCount).toBe(1);
	});

	it("returns false without touching clipboard when there is no selection", async () => {
		const fake = createFakeTerminal("");
		const clipboard = createFakeClipboard("existing");

		await expect(copyTerminalSelection(fake.terminal, clipboard.api)).resolves.toBe(false);
		expect(clipboard.text).toBe("existing");
		expect(clipboard.writeCount).toBe(0);
	});

	it("handles clipboard write errors gracefully", async () => {
		const fake = createFakeTerminal("secret");
		const warnings: unknown[] = [];
		const warn = vi.spyOn(console, "warn").mockImplementation((...args) => {
			warnings.push(args);
		});
		const clipboard: TerminalClipboardApi = {
			writeText: async () => {
				throw new Error("denied");
			},
		};

		await expect(copyTerminalSelection(fake.terminal, clipboard)).resolves.toBe(false);
		expect(warnings).toHaveLength(1);
		warn.mockRestore();
	});
});

describe("pasteToTerminal", () => {
	it("pastes non-empty clipboard text into the terminal", async () => {
		const fake = createFakeTerminal();
		const clipboard = createFakeClipboard("git status\n");

		await expect(pasteToTerminal(fake.terminal, clipboard.api)).resolves.toBe(true);
		expect(fake.pasted).toEqual(["git status\n"]);
	});

	it("skips empty clipboard text and tolerates read failures", async () => {
		const fake = createFakeTerminal();
		await expect(pasteToTerminal(fake.terminal, createFakeClipboard("").api)).resolves.toBe(false);
		expect(fake.pasted).toEqual([]);

		const warnings: unknown[] = [];
		const warn = vi.spyOn(console, "warn").mockImplementation((...args) => {
			warnings.push(args);
		});
		await expect(
			pasteToTerminal(fake.terminal, {
				readText: async () => {
					throw new Error("blocked");
				},
			}),
		).resolves.toBe(false);
		expect(fake.pasted).toEqual([]);
		expect(warnings).toHaveLength(1);
		warn.mockRestore();
	});
});

describe("createTerminalKeyEventHandler", () => {
	it.each([
		{ name: "Ctrl+V", shiftKey: false, key: "v" },
		{ name: "Ctrl+V with CapsLock", shiftKey: false, key: "V" },
		{ name: "Ctrl+Shift+V", shiftKey: true, key: "V" },
	])("intercepts $name on non-macOS and pastes clipboard text", async ({ shiftKey, key }) => {
		const fake = createFakeTerminal();
		const clipboard = createFakeClipboard("echo hello");
		const handler = createTerminalKeyEventHandler(fake.terminal, {
			isMac: false,
			canPaste: () => true,
			clipboard: clipboard.api,
		});
		const keyPress = createKeyEvent({ key, ctrlKey: true, shiftKey });

		expect(handler(keyPress.event)).toBe(false);
		expect(keyPress.defaultPrevented).toBe(true);
		await vi.waitFor(() => expect(fake.pasted).toEqual(["echo hello"]));
	});

	it("blocks Ctrl+V control character without pasting when terminal is not running", () => {
		const fake = createFakeTerminal();
		const clipboard = createFakeClipboard("echo hello");
		const handler = createTerminalKeyEventHandler(fake.terminal, {
			isMac: false,
			canPaste: () => false,
			clipboard: clipboard.api,
		});
		const keyPress = createKeyEvent({ key: "v", ctrlKey: true });

		expect(handler(keyPress.event)).toBe(false);
		expect(keyPress.defaultPrevented).toBe(true);
		expect(clipboard.readCount).toBe(0);
		expect(fake.pasted).toEqual([]);
	});

	it("copies and clears selection on Ctrl+C when text is selected, and passes through SIGINT when empty", async () => {
		const fake = createFakeTerminal("selected output");
		const clipboard = createFakeClipboard();
		const handler = createTerminalKeyEventHandler(fake.terminal, {
			isMac: false,
			canPaste: () => true,
			clipboard: clipboard.api,
		});

		const first = createKeyEvent({ key: "c", ctrlKey: true });
		expect(handler(first.event)).toBe(false);
		expect(first.defaultPrevented).toBe(true);
		expect(fake.selection).toBe("");
		await vi.waitFor(() => expect(clipboard.text).toBe("selected output"));

		// Second Ctrl+C has no selection left and must pass through to xterm as SIGINT.
		const second = createKeyEvent({ key: "c", ctrlKey: true });
		expect(handler(second.event)).toBe(true);
		expect(second.defaultPrevented).toBe(false);
	});

	it("handles Ctrl+Shift+C on non-macOS without clearing selection or sending SIGINT", async () => {
		const fake = createFakeTerminal("line 1");
		const clipboard = createFakeClipboard();
		const handler = createTerminalKeyEventHandler(fake.terminal, {
			isMac: false,
			canPaste: () => true,
			clipboard: clipboard.api,
		});

		const keyPress = createKeyEvent({ key: "C", ctrlKey: true, shiftKey: true });
		expect(handler(keyPress.event)).toBe(false);
		expect(keyPress.defaultPrevented).toBe(true);
		expect(fake.selection).toBe("line 1");
		await vi.waitFor(() => expect(clipboard.text).toBe("line 1"));
	});

	it("leaves macOS shortcuts, non-keydown events, and unrelated keys to xterm/native handling", () => {
		const fake = createFakeTerminal("selected");
		const clipboard = createFakeClipboard("clip");

		const macHandler = createTerminalKeyEventHandler(fake.terminal, {
			isMac: true,
			canPaste: () => true,
			clipboard: clipboard.api,
		});
		expect(macHandler(createKeyEvent({ key: "v", metaKey: true }).event)).toBe(true);
		expect(macHandler(createKeyEvent({ key: "v", ctrlKey: true }).event)).toBe(true);
		expect(macHandler(createKeyEvent({ key: "c", ctrlKey: true }).event)).toBe(true);

		const winHandler = createTerminalKeyEventHandler(fake.terminal, {
			isMac: false,
			canPaste: () => true,
			clipboard: clipboard.api,
		});
		expect(winHandler(createKeyEvent({ type: "keyup", key: "v", ctrlKey: true }).event)).toBe(true);
		expect(winHandler(createKeyEvent({ key: "l", ctrlKey: true }).event)).toBe(true);
		expect(winHandler(createKeyEvent({ key: "v", ctrlKey: true, altKey: true }).event)).toBe(true);

		expect(clipboard.readCount).toBe(0);
		expect(clipboard.writeCount).toBe(0);
		expect(fake.pasted).toEqual([]);
	});
});

describe("buildTerminalContextMenuItems", () => {
	it("builds copy, paste, separator, select-all, and clear items with expected disabled states and actions", () => {
		const executed: string[] = [];

		const items = buildTerminalContextMenuItems({
			hasSelection: false,
			canPaste: true,
			labels: { copy: "Copy", paste: "Paste", selectAll: "Select all", clear: "Clear" },
			onCopy: () => executed.push("copy"),
			onPaste: () => executed.push("paste"),
			onSelectAll: () => executed.push("selectAll"),
			onClear: () => executed.push("clear"),
		});

		expect(items.map((node) => `${node.kind}:${node.id}`)).toEqual([
			"item:copy",
			"item:paste",
			"separator:edit-separator",
			"item:select-all",
			"item:clear",
		]);
		expect(items[0]).toMatchObject({ kind: "item", id: "copy", disabled: true });
		expect(items[1]).toMatchObject({ kind: "item", id: "paste", disabled: false });
		expect(items[3]).toMatchObject({ kind: "item", id: "select-all" });
		expect(items[4]).toMatchObject({ kind: "item", id: "clear" });

		for (const item of items) {
			if (item.kind === "item") item.onSelect();
		}
		expect(executed).toEqual(["copy", "paste", "selectAll", "clear"]);
	});
});
