import type { ContextMenuNode } from "@tengen-agent/theme-ui/shared";

/** 剪贴板操作所需的最小终端接口，便于在组件和单测间复用同一实现。 */
export interface TerminalClipboardTarget {
	hasSelection(): boolean;
	getSelection(): string;
	clearSelection(): void;
	paste(data: string): void;
}

export interface TerminalClipboardApi {
	readText?: () => Promise<string>;
	writeText?: (text: string) => Promise<void>;
}

function resolveClipboard(clipboard?: TerminalClipboardApi | null): TerminalClipboardApi | null {
	if (clipboard !== undefined) return clipboard;
	if (typeof navigator === "undefined" || !navigator.clipboard) return null;
	return navigator.clipboard;
}

export async function copyTerminalSelection(
	terminal: Pick<TerminalClipboardTarget, "hasSelection" | "getSelection">,
	clipboard?: TerminalClipboardApi | null,
): Promise<boolean> {
	if (!terminal.hasSelection()) return false;
	const selection = terminal.getSelection();
	if (!selection) return false;
	const api = resolveClipboard(clipboard);
	if (!api?.writeText) return false;
	try {
		await api.writeText(selection);
		return true;
	} catch (error) {
		console.warn("[TerminalSurface] copy failed:", error);
		return false;
	}
}

export async function pasteToTerminal(
	terminal: Pick<TerminalClipboardTarget, "paste">,
	clipboard?: TerminalClipboardApi | null,
): Promise<boolean> {
	const api = resolveClipboard(clipboard);
	if (!api?.readText) return false;
	try {
		const text = await api.readText();
		if (!text) return false;
		terminal.paste(text);
		return true;
	} catch (error) {
		console.warn("[TerminalSurface] paste failed:", error);
		return false;
	}
}

export interface TerminalKeyEventHandlerOptions {
	readonly isMac: boolean;
	readonly canPaste: () => boolean;
	readonly clipboard?: TerminalClipboardApi | null;
}

/**
 * 接管 Windows / Linux 下的终端复制粘贴快捷键。
 *
 * xterm 默认把单独的 Ctrl+V 转成控制字符 ^V (\x16) 并调用 preventDefault，导致浏览器原生 paste
 * 事件被吞掉；这里拦截 Ctrl+V / Ctrl+Shift+V 主动读剪贴板并走 terminal.paste()，同时阻止浏览器
 * 重复触发 paste。Ctrl+C 在有选区时改为复制并清空选区，无选区时放行发 SIGINT；macOS 保持原生
 * Cmd+C/V/A 与 Unix Ctrl 控制字符语义不变。
 */
export function createTerminalKeyEventHandler(
	terminal: TerminalClipboardTarget,
	options: TerminalKeyEventHandlerOptions,
): (event: KeyboardEvent) => boolean {
	return (event: KeyboardEvent): boolean => {
		if (event.type !== "keydown") return true;
		if (options.isMac) return true;
		if (!event.ctrlKey || event.altKey || event.metaKey) return true;

		const key = event.key.toLowerCase();
		if (key === "v") {
			event.preventDefault();
			if (options.canPaste()) void pasteToTerminal(terminal, options.clipboard);
			return false;
		}
		if (key === "c") {
			if (event.shiftKey) {
				event.preventDefault();
				void copyTerminalSelection(terminal, options.clipboard);
				return false;
			}
			if (terminal.hasSelection()) {
				event.preventDefault();
				void copyTerminalSelection(terminal, options.clipboard);
				terminal.clearSelection();
				return false;
			}
		}
		return true;
	};
}

export interface TerminalContextMenuLabels {
	readonly copy: string;
	readonly paste: string;
	readonly selectAll: string;
	readonly clear: string;
}

export interface BuildTerminalContextMenuOptions {
	readonly hasSelection: boolean;
	readonly canPaste: boolean;
	readonly labels: TerminalContextMenuLabels;
	readonly onCopy: () => void;
	readonly onPaste: () => void;
	readonly onSelectAll: () => void;
	readonly onClear: () => void;
}

export function buildTerminalContextMenuItems({
	hasSelection,
	canPaste,
	labels,
	onCopy,
	onPaste,
	onSelectAll,
	onClear,
}: BuildTerminalContextMenuOptions): readonly ContextMenuNode[] {
	return [
		{
			kind: "item",
			id: "copy",
			label: labels.copy,
			iconClassName: "icon-[solar--copy-linear]",
			disabled: !hasSelection,
			onSelect: onCopy,
		},
		{
			kind: "item",
			id: "paste",
			label: labels.paste,
			iconClassName: "icon-[solar--clipboard-linear]",
			disabled: !canPaste,
			onSelect: onPaste,
		},
		{ kind: "separator", id: "edit-separator" },
		{
			kind: "item",
			id: "select-all",
			label: labels.selectAll,
			iconClassName: "icon-[solar--checklist-minimalistic-linear]",
			onSelect: onSelectAll,
		},
		{
			kind: "item",
			id: "clear",
			label: labels.clear,
			iconClassName: "icon-[solar--broom-linear]",
			onSelect: onClear,
		},
	];
}
