import type { InputBarContentWidth } from "./types";

/** Maps the host layout to the width of the visible composer surface. */
export function inputBarContentWidthClassName(contentWidth: InputBarContentWidth): string {
	return contentWidth === "message"
		? "max-w-[var(--conversation-content-width,var(--container-3xl,48rem))]"
		: "max-w-2xl";
}
