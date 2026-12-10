import {
	lineNumberRange,
	renderNumberedLines,
	renderNumberedRegion,
	stripLineNumberPrefixes,
} from "../../shared/numbered-lines.js";
import type { EditToolDetails } from "./edit-contracts.js";
import {
	detectLineEnding,
	generateDiffString,
	normalizeForFuzzyMatch,
	normalizeToLF,
	restoreLineEndings,
	stripBom,
} from "./edit-text.js";
import type { BlockEditInput } from "./schema.js";

/** Lines of context around each changed site in the success receipt. Two is enough to re-locate a
 * change with a content-matched edit; a wider window does not reduce follow-up reads. */
const RECEIPT_CONTEXT = 2;
const RECEIPT_MAX_SITES = 8;
const MAX_CANDIDATES = 4;
const CANDIDATE_CONTEXT = 8;

export interface BlockEditResult {
	readonly content: string;
	readonly receipt: string;
	readonly sites: readonly { index: number; startLine: number; endLine: number }[];
	readonly details: EditToolDetails;
}

interface ResolvedBlock {
	/** 1-based, inclusive. */
	readonly startLine: number;
	readonly endLine: number;
	readonly newText: string;
	readonly index: number;
}

interface Match {
	readonly start: number;
	readonly end: number;
}

function compareKey(line: string): string {
	return normalizeForFuzzyMatch(line).replace(/\s+/g, " ").trim();
}

function needleLines(needle: string): string[] {
	const lines = normalizeToLF(needle).split("\n");
	while (lines.length > 0 && lines.at(-1) === "") lines.pop();
	return lines;
}

/** The first and last lines may be fragments; interior lines must match in full. */
function matchesAt(keys: readonly string[], parts: readonly string[], start: number): boolean {
	const head = parts[0];
	const end = start + parts.length - 1;
	if (!head || start < 0 || end >= keys.length) return false;
	if (!keys[start].includes(head) || !keys[end].includes(parts.at(-1) ?? head)) return false;
	for (let offset = 1; offset < parts.length - 1; offset++) {
		if (keys[start + offset] !== parts[offset]) return false;
	}
	return true;
}

function findMatches(keys: readonly string[], needle: string): Match[] {
	const parts = needleLines(needle).map(compareKey);
	if (!parts[0]) return [];
	const matches: Match[] = [];
	for (let start = 0; start + parts.length <= keys.length; start++) {
		if (matchesAt(keys, parts, start)) matches.push({ start: start + 1, end: start + parts.length });
	}
	return matches;
}

function describeMatches(lines: readonly string[], keys: readonly string[], matches: readonly Match[]): string {
	return matches
		.slice(0, MAX_CANDIDATES)
		.map((match) => {
			const start = match.start - 1;
			const end = match.end;
			const show = (first: number, last: number) =>
				renderNumberedLines(lines.slice(first, last), first + 1).join("\n");
			if (end - start > CANDIDATE_CONTEXT) {
				return `${renderNumberedRegion(lines, match.start)}\n…\n${renderNumberedRegion(lines, match.end)}`;
			}
			const unique = (first: number, last: number): boolean => {
				if (!keys[first] || !keys[last - 1]) return false;
				const parts = keys.slice(first, last);
				const prefix = start - first;
				return !matches.some((other) => other !== match && matchesAt(keys, parts, other.start - 1 - prefix));
			};
			// Prefer widening the start of the block, then try the following lines if the prefixes repeat.
			const first = Math.max(0, start - CANDIDATE_CONTEXT);
			const last = Math.min(lines.length, end + CANDIDATE_CONTEXT);
			for (let left = start; left >= first; left--) {
				if (unique(left, end)) return show(left, end);
			}
			for (let right = end + 1; right <= last; right++) {
				if (unique(start, right)) return show(start, right);
			}
			return show(first, last);
		})
		.join("\n---\n");
}

function resolveBlocks(
	lines: readonly string[],
	edits: readonly BlockEditInput[],
	displayPath: string,
): { resolved: readonly ResolvedBlock[]; strippedPrefixCount: number } {
	const resolved: ResolvedBlock[] = [];
	const failures: string[] = [];
	const keys = lines.map(compareKey);
	let strippedPrefixCount = 0;

	for (let index = 0; index < edits.length; index++) {
		const edit = edits[index];
		const headMatches = findMatches(keys, edit.oldText);
		if (headMatches.length === 0) {
			failures.push(
				`edits[${index}].oldText was not found in ${displayPath}. It must match the file's current text — copy the line you read, including its indentation or any unique part of it. Do not retype it from memory.`,
			);
			continue;
		}
		if (headMatches.length > 1) {
			failures.push(
				`edits[${index}].oldText matches ${headMatches.length} different places (lines ${headMatches
					.slice(0, MAX_CANDIDATES)
					.map((match) => match.start)
					.join(
						", ",
					)}${headMatches.length > MAX_CANDIDATES ? ", …" : ""}), so it cannot identify one block. Add distinctive lines from the intended candidate to oldText and keep any unchanged context in newText. If the previews still look alike, read a wider region. Use exact-text mode with \`replaceAll: true\` only if every match needs the same change. Candidate previews:\n${describeMatches(lines, keys, headMatches)}`,
			);
			continue;
		}

		const head = headMatches[0];
		let endLine = head.end;
		if (edit.oldEndText !== undefined) {
			const tailMatches = findMatches(keys, edit.oldEndText).filter((match) => match.start >= head.start);
			if (tailMatches.length === 0) {
				failures.push(
					`edits[${index}].oldEndText was not found at or after line ${head.start}. It marks where the block ends; copy that line from the file.`,
				);
				continue;
			}
			const tail = tailMatches[0];
			endLine = tail.end;
		}

		const sanitized = stripLineNumberPrefixes(edit.newText, lineNumberRange(head.start, endLine));
		strippedPrefixCount += sanitized.strippedLines.length;
		resolved.push({ startLine: head.start, endLine, newText: sanitized.text, index });
	}

	if (failures.length > 0) {
		throw new Error(
			`Edit rejected — ${failures.length} of ${edits.length} block(s) could not be located; NO changes were made (the batch is atomic).\n\n${failures.join("\n\n")}`,
		);
	}
	return { resolved, strippedPrefixCount };
}

function validateResolvedBlocks(resolved: readonly ResolvedBlock[]): readonly ResolvedBlock[] {
	const sorted = [...resolved].sort((left, right) => left.startLine - right.startLine || left.endLine - right.endLine);
	for (let index = 1; index < sorted.length; index++) {
		const previous = sorted[index - 1];
		const current = sorted[index];
		if (current.startLine <= previous.endLine) {
			throw new Error(
				`edits[${previous.index}] and edits[${current.index}] overlap (lines ${previous.startLine}-${previous.endLine} vs ${current.startLine}-${current.endLine}). Merge them into one edit.`,
			);
		}
	}
	return sorted;
}

function formatStrippedLineNumberNotice(count: number): string {
	if (count === 0) return "";
	return (
		`\n\nNote: removed ${count} leaked line-number prefix(es) (e.g. "42:") from the replacement text. ` +
		"Line numbers locate the block; they are never part of file content."
	);
}

export function prepareBlockEdits(
	rawContent: string,
	displayPath: string,
	edits: readonly BlockEditInput[],
): BlockEditResult {
	if (edits.length === 0) throw new Error("edits array is empty — provide at least one block edit.");
	const { bom, text: contentWithoutBom } = stripBom(rawContent);
	const originalEnding = detectLineEnding(contentWithoutBom);
	const normalized = normalizeToLF(contentWithoutBom);
	const lines = normalized.split("\n");

	const { resolved, strippedPrefixCount } = resolveBlocks(lines, edits, displayPath);
	const sorted = validateResolvedBlocks(resolved);
	const newLines = [...lines];
	let delta = 0;
	const sites: BlockEditResult["sites"][number][] = [];
	for (const edit of sorted) {
		const replacementLines = edit.newText === "" ? [] : edit.newText.split("\n");
		const at = edit.startLine - 1 + delta;
		const removeCount = edit.endLine - edit.startLine + 1;
		newLines.splice(at, removeCount, ...replacementLines);
		sites.push({ index: edit.index, startLine: at + 1, endLine: at + Math.max(1, replacementLines.length) });
		delta += replacementLines.length - removeCount;
	}

	const newNormalized = newLines.join("\n");
	if (newNormalized === normalized) {
		throw new Error(
			`No changes made to ${displayPath}. The replacement is identical to the text it replaces — check that newText is the new content, not a copy of oldText.`,
		);
	}

	const diffResult = generateDiffString(normalized, newNormalized);
	const receiptRegions = sites
		.slice(0, RECEIPT_MAX_SITES)
		.map(({ startLine }) => renderNumberedRegion(newLines, startLine, RECEIPT_CONTEXT))
		.join("\n---\n");
	const receipt =
		`Applied ${resolved.length} block edit(s) to ${displayPath}.\n\n` +
		`Current lines around the changes (use these to continue editing; line numbers shift after every edit):\n${receiptRegions}` +
		(sites.length > RECEIPT_MAX_SITES ? `\n(… ${sites.length - RECEIPT_MAX_SITES} more edit site(s) omitted)` : "") +
		formatStrippedLineNumberNotice(strippedPrefixCount);

	return {
		content: bom + restoreLineEndings(newNormalized, originalEnding),
		receipt,
		sites,
		details: {
			diff: diffResult.diff,
			firstChangedLine: diffResult.firstChangedLine,
			appliedEdits: resolved.length,
		},
	};
}
