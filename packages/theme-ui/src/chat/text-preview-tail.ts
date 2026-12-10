const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const ELLIPSIS = "…";

// Keep common technical identifiers together, while allowing CJK text to break between graphemes.
const WORDS =
	/(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{M}\p{N}@._/\\:'’+#~%-])+/gu;
const WORD_CONTENT = /[\p{L}\p{N}]/u;
const ORPHAN_PUNCTUATION = /^[.,!?;、。！，：；？)\]}]+(?=\s|$)/u;
const DELIMITED_END = /[\s`.,!?;、。！，：；？)\]}]$/u;
const CLOSING_PUNCTUATION = /^[,!?;、。！，：；？)\]}]*$/u;

function normalizePreview(text: string): string {
	return text
		.replace(/^\s{0,3}(?:#{1,6}\s+|>\s+|[-*+]\s+)/gm, "")
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/(^|[\s(])__([^_]+)__(?!\.[\p{L}\p{N}])(?=$|[\s).,!?:;])/gu, "$1$2")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?:;])/g, "$1$2")
		.replace(/\s+/g, " ")
		.trim();
}

/** Find the tail boundary without iterating graphemes for the whole transcript. */
function tailStart(text: string, budget: number): number {
	const segments = graphemes.segment(text);
	let start = text.length;
	for (let left = budget; left > 0 && start > 0; left--) {
		start = segments.containing(start - 1)?.index ?? 0;
	}
	return start;
}

function truncateTail(line: string, budget: number): string {
	if (!line || budget <= 0) return "";
	if (line.length <= budget || tailStart(line, budget) === 0) return line;
	if (budget === 1) return ELLIPSIS;

	const start = tailStart(line, budget - 1);
	const offset = start > 0 ? line.lastIndexOf(" ", start - 1) + 1 : 0;
	let cut = start;
	for (const match of line.slice(offset).matchAll(WORDS)) {
		const wordStart = offset + match.index;
		if (wordStart >= start) break;
		const wordEnd = wordStart + match[0].length;
		if (wordEnd <= start || !WORD_CONTENT.test(match[0])) continue;
		const segment = graphemes.segment(line).containing(wordEnd);
		cut = segment && segment.index < wordEnd ? segment.index + segment.segment.length : wordEnd;
		break;
	}
	const tail = line.slice(cut).trimStart().replace(ORPHAN_PUNCTUATION, "").trimStart();
	return tail ? `${ELLIPSIS}${tail}` : ELLIPSIS;
}

/** Keep the latest readable text, with omissions counted against the grapheme budget. */
export function previewTextTail(text: string, budget: number, { streaming = false } = {}): string {
	if (budget <= 0) return "";
	let line = normalizePreview(text);
	let trailingOmission = false;
	const closedEmphasis = /(?:\*\*|__)$/u.test(text) && !/(?:\*\*|__)$/u.test(line);
	const incomplete = streaming && !closedEmphasis && !DELIMITED_END.test(text);
	const overBudget = line.length > budget && tailStart(line, budget) > 0;
	if (line && (incomplete || overBudget)) {
		const offset = line.lastIndexOf(" ") + 1;
		const last = line.slice(offset);
		for (const match of last.matchAll(WORDS)) {
			const remainder = last.slice(match.index + match[0].length);
			if (!CLOSING_PUNCTUATION.test(remainder) || !WORD_CONTENT.test(match[0])) continue;
			const oversized = overBudget && match[0].length >= budget && tailStart(match[0], budget - 1) > 0;
			if (incomplete || oversized) {
				line = line.slice(0, offset + match.index).replace(/[\s([{]+$/u, "");
				trailingOmission = !incomplete;
			}
			break;
		}
	}
	if (!trailingOmission) return truncateTail(line, budget);
	// An oversized last token should not crowd out the readable context that precedes it.
	const context = truncateTail(line, budget - 1);
	return context && context !== ELLIPSIS ? `${context}${ELLIPSIS}` : ELLIPSIS;
}
