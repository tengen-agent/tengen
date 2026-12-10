import type { TurnFileChangeItem } from "@tengen/runtime-core";
import type { TurnReviewComment, TurnReviewSide } from "../../../../shared/turn-changes";

const EXCERPT_MAX_LINES = 12;

interface ParsedDiffLine {
	readonly type: "hunk" | "add" | "del" | "ctx";
	readonly text: string;
	readonly oldNo?: number;
	readonly newNo?: number;
}

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

function parseUnifiedPatchLines(patch: string): ParsedDiffLine[] {
	const out: ParsedDiffLine[] = [];
	let oldNo = 0;
	let newNo = 0;
	let inHunk = false;
	for (const rawLine of patch.split("\n")) {
		const hunk = HUNK_RE.exec(rawLine);
		if (hunk) {
			oldNo = Number(hunk[1]);
			newNo = Number(hunk[2]);
			inHunk = true;
			out.push({ type: "hunk", text: rawLine });
			continue;
		}
		if (!inHunk) continue;
		if (rawLine.startsWith("\\")) continue;
		if (rawLine.startsWith("+")) {
			out.push({ type: "add", text: rawLine.slice(1), newNo });
			newNo += 1;
		} else if (rawLine.startsWith("-")) {
			out.push({ type: "del", text: rawLine.slice(1), oldNo });
			oldNo += 1;
		} else if (rawLine.startsWith(" ")) {
			out.push({ type: "ctx", text: rawLine.slice(1), oldNo, newNo });
			oldNo += 1;
			newNo += 1;
		}
	}
	return out;
}

/** Extracts the source lines for `start..end` on `side` as displayed in the diff gutter. */
export function excerptFromPatch(patch: string, side: TurnReviewSide, start: number, end: number): string[] {
	const [from, to] = start <= end ? [start, end] : [end, start];
	const out: string[] = [];
	for (const line of parseUnifiedPatchLines(patch)) {
		if (line.type === "hunk") continue;
		const lineNo = side === "additions" ? line.newNo : line.oldNo;
		if (lineNo === undefined) continue;
		if (side === "additions" && line.type === "del") continue;
		if (side === "deletions" && line.type === "add") continue;
		if (lineNo >= from && lineNo <= to) out.push(line.text);
	}
	return out;
}

function codeFence(lines: readonly string[]): string {
	const shown = lines.length > EXCERPT_MAX_LINES ? [...lines.slice(0, EXCERPT_MAX_LINES), "…"] : lines;
	const longest = Math.max(
		2,
		...shown.map((line) => (line.match(/`+/g) ?? []).reduce((max, run) => Math.max(max, run.length), 0)),
	);
	const ticks = "`".repeat(longest + 1);
	return `${ticks}\n${shown.join("\n")}\n${ticks}`;
}

export interface ReviewPromptLabels {
	readonly intro: string;
	readonly singleLine: (line: number) => string;
	readonly lineRange: (start: number, end: number) => string;
	readonly removedSuffix: string;
	readonly revertedFiles: (files: string) => string;
}

/** Builds a structured user prompt from inline diff comments, overall note, and reverted files. */
export function buildTurnReviewPrompt(input: {
	readonly files: readonly TurnFileChangeItem[];
	readonly revertedPaths: ReadonlySet<string>;
	readonly comments: readonly TurnReviewComment[];
	readonly note: string;
	readonly labels: ReviewPromptLabels;
}): string | null {
	const note = input.note.trim();
	const comments = input.comments.filter((comment) => comment.body.trim().length > 0);
	if (!note && comments.length === 0) return null;

	const order = new Map(input.files.map((file, index) => [file.path, index]));
	const sorted = [...comments].sort(
		(a, b) =>
			(order.get(a.path) ?? 0) - (order.get(b.path) ?? 0) || Math.min(a.start, a.end) - Math.min(b.start, b.end),
	);

	const parts: string[] = [input.labels.intro];
	if (note) parts.push(note);
	sorted.forEach((comment, index) => {
		const start = Math.min(comment.start, comment.end);
		const end = Math.max(comment.start, comment.end);
		const range = start === end ? input.labels.singleLine(start) : input.labels.lineRange(start, end);
		const loc = comment.side === "deletions" ? `${range} ${input.labels.removedSuffix}` : range;
		const block = [`${index + 1}. \`${comment.path}\` ${loc}`];
		if (comment.excerpt.length > 0) block.push(codeFence(comment.excerpt));
		block.push(comment.body.trim());
		parts.push(block.join("\n"));
	});

	const reverted = input.files.filter((file) => input.revertedPaths.has(file.path)).map((file) => `\`${file.path}\``);
	if (reverted.length > 0) parts.push(input.labels.revertedFiles(reverted.join(", ")));

	return parts.join("\n\n");
}
