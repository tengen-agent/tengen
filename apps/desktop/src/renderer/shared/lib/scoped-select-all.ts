import { useCallback, useEffect, useRef } from "react";

const OWN_SELECTION =
	"textarea, select, [contenteditable=true], [role=textbox], .cm-editor, .monaco-editor, [data-terminal-surface], [data-tengen-plugin-root], webview, iframe";
const TEXT_INPUT_TYPES = new Set(["text", "search", "url", "tel", "email", "password", "number"]);

function hasOwnSelection(element: Element | null): boolean {
	return (
		Boolean(element?.closest(OWN_SELECTION)) ||
		(element instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(element.type))
	);
}

/** 只在正文、代码和预览等显式开放选择的连续内容区域内全选。 */
function selectableRegionOf(node: Node | null): Element | null {
	let region = node instanceof Element ? node : node?.parentElement;
	if (!region || getComputedStyle(region).userSelect === "none") return null;
	while (region.parentElement && getComputedStyle(region.parentElement).userSelect !== "none") {
		region = region.parentElement;
	}
	return region === document.documentElement || region === document.body ? null : region;
}

export function useSelectCurrentContent(): (event: KeyboardEvent) => void {
	const lastTarget = useRef<WeakRef<Element> | null>(null);
	useEffect(() => {
		const remember = (event: PointerEvent) => {
			lastTarget.current = event.target instanceof Element ? new WeakRef(event.target) : null;
		};
		document.addEventListener("pointerdown", remember, true);
		return () => document.removeEventListener("pointerdown", remember, true);
	}, []);

	return useCallback((event: KeyboardEvent) => {
		const target = lastTarget.current?.deref();
		if (
			hasOwnSelection(document.activeElement) ||
			(target?.isConnected && target.closest("[data-tengen-plugin-root]"))
		)
			return;
		event.preventDefault();
		const selection = document.getSelection();
		if (!selection) return;
		const region = selectableRegionOf(target?.isConnected ? target : selection.anchorNode);
		if (region) selection.selectAllChildren(region);
	}, []);
}
