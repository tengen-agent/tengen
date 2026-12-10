import { previewTextTail } from "./text-preview-tail";

const THINKING_EXCERPT_BUDGET = 72;
const THINKING_EXCERPT_UPDATE_CODE_POINTS = 24;
export const THINKING_EXCERPT_MERGE_MS = 100;

export function thinkingExcerpt(text: string, streaming: boolean): string {
	return previewTextTail(text, THINKING_EXCERPT_BUDGET, { streaming });
}

/** Advance the commit watermark in complete batches; it does not cut the displayed text. */
export function advanceThinkingExcerpt(text: string, end: number, size = THINKING_EXCERPT_UPDATE_CODE_POINTS): number {
	if (text.length - end < size) return end;
	let offset = end;
	let count = 0;
	let consumed = end;
	for (const character of text.slice(end)) {
		offset += character.length;
		if (++count === size) {
			consumed = offset;
			count = 0;
		}
	}
	return consumed;
}
