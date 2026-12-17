import type { RuntimeToolDefinition } from "@tengen/runtime-core/kernel";
import type { CodingToolFileMutationListener } from "@tengen/runtime-tools";
import { emitFileMutation } from "../../shared/file-mutation.js";
import { createLocalMutationHost } from "../../shared/local-file-mutation.js";
import { resolveExistingPath, type ToolPathHost } from "../../shared/path-resolution.js";
import { type BlockEditResult, prepareBlockEdits } from "./block-edit.js";
import { EDIT_TOOL_DESCRIPTION } from "./description.js";
import type { EditOperations, EditToolDetails, EditToolOptions } from "./edit-contracts.js";
import { generateDiffString, prepareExactTextEdit } from "./edit-text.js";
import { type EditToolInput, EditToolInputSchema } from "./schema.js";
import { detectStructuralRegression } from "./structural.js";

interface EditToolResult {
	readonly content: readonly [{ readonly type: "text"; readonly text: string }];
	readonly details: EditToolDetails;
}

/** Check the candidate file before writing; a rejected batch leaves the original untouched. */
async function assertNoStructuralRegression(
	before: string,
	after: string,
	displayPath: string,
	sites: BlockEditResult["sites"] = [],
): Promise<void> {
	const regression = await detectStructuralRegression(before, after, displayPath);
	if (!regression) return;

	const { offset, message } = regression.issue;
	const lineBreak = /\r\n|[\r\n\u2028\u2029]/;
	const precedingLines = after.slice(0, offset).split(lineBreak);
	const line = precedingLines.length;
	const prefix = precedingLines.at(-1) ?? "";
	const column = prefix.length + 1;
	const excerpt = `${prefix}${after.slice(offset).split(lineBreak, 1)[0]}`;
	const excerptStart = Math.max(0, column - 121);
	const preview = `${excerptStart > 0 ? "…" : ""}${excerpt.slice(excerptStart, excerptStart + 240)}${excerpt.length > excerptStart + 240 ? "…" : ""}`;
	const site = sites.find(({ startLine, endLine }) => line >= startLine && line <= endLine);
	const location = `line ${line}, column ${column}${site ? ` (in edits[${site.index}])` : ""}`;
	const diagnostic = regression.method === "syntax" ? "New syntax error" : "New delimiter imbalance detected";
	throw new Error(
		`Edit rejected — it would leave ${displayPath} structurally broken; NO changes were made.\n\n` +
			`${diagnostic} at ${location} in the proposed result: ${message}\n${line}:${preview}\n\n` +
			"Review the replacement and the surrounding code. The reported location can be after the text that caused the error.",
	);
}

async function checkAccess(operations: EditOperations, path: string, displayPath: string) {
	try {
		await operations.access(path);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			throw new Error(`File not found: ${displayPath}`, { cause: error });
		}
		throw error;
	}
}

async function executeBlockMode(
	operations: EditOperations,
	cwd: string,
	absolutePath: string,
	displayPath: string,
	edits: NonNullable<EditToolInput["edits"]>,
	signal: AbortSignal,
	pathHost?: ToolPathHost,
	onFileMutated?: CodingToolFileMutationListener,
): Promise<EditToolResult> {
	if (edits.length === 0) throw new Error("edits array is empty — provide at least one block edit.");
	if (signal.aborted) throw new Error("Operation aborted");
	await checkAccess(operations, absolutePath, displayPath);
	const rawBuffer = await operations.readFile(absolutePath);
	const rawContent = rawBuffer.toString("utf-8");
	if (signal.aborted) throw new Error("Operation aborted");
	const edit = prepareBlockEdits(rawContent, displayPath, edits);
	await assertNoStructuralRegression(rawContent, edit.content, displayPath, edit.sites);
	if (signal.aborted) throw new Error("Operation aborted");
	await operations.writeFile(absolutePath, edit.content, rawBuffer, signal);
	await emitFileMutation({
		listener: onFileMutated,
		toolName: "edit",
		cwd,
		absolutePath,
		pathHost,
		beforeBytes: rawBuffer,
		afterBytes: Buffer.from(edit.content, "utf-8"),
	});
	return {
		content: [{ type: "text", text: edit.receipt }],
		details: edit.details,
	};
}

function executeExactTextMode(
	operations: EditOperations,
	cwd: string,
	absolutePath: string,
	displayPath: string,
	oldText: string,
	newText: string,
	replaceAll: boolean,
	signal: AbortSignal,
	pathHost?: ToolPathHost,
	onFileMutated?: CodingToolFileMutationListener,
): Promise<EditToolResult> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(new Error("Operation aborted"));
			return;
		}

		let aborted = false;
		const onAbort = (): void => {
			aborted = true;
			reject(new Error("Operation aborted"));
		};
		signal.addEventListener("abort", onAbort, { once: true });

		void (async () => {
			try {
				await checkAccess(operations, absolutePath, displayPath);
				if (aborted) return;
				const rawBuffer = await operations.readFile(absolutePath);
				const rawContent = rawBuffer.toString("utf-8");
				if (aborted) return;
				const edit = prepareExactTextEdit(rawContent, oldText, newText, displayPath, replaceAll);
				await assertNoStructuralRegression(rawContent, edit.content, displayPath);
				if (aborted) return;
				await operations.writeFile(absolutePath, edit.content, rawBuffer, signal);
				if (aborted) return;
				await emitFileMutation({
					listener: onFileMutated,
					toolName: "edit",
					cwd,
					absolutePath,
					pathHost,
					beforeBytes: rawBuffer,
					afterBytes: Buffer.from(edit.content, "utf-8"),
				});
				if (aborted) return;
				signal.removeEventListener("abort", onAbort);
				const diff = generateDiffString(edit.baseContent, edit.newContent);
				resolve({
					content: [
						{
							type: "text",
							text:
								(edit.replacedCount > 1
									? `Successfully replaced ${edit.replacedCount} occurrences in ${displayPath}.`
									: `Successfully replaced text in ${displayPath}.`) +
								(edit.strippedPrefixCount > 0
									? `\n\nNote: removed ${edit.strippedPrefixCount} leaked line-number prefix(es) from the replacement text.`
									: ""),
						},
					],
					details: { diff: diff.diff, firstChangedLine: diff.firstChangedLine },
				});
			} catch (error: unknown) {
				signal.removeEventListener("abort", onAbort);
				if (!aborted) reject(error);
			}
		})();
	});
}

export function createEditTool(cwd: string, options: EditToolOptions): RuntimeToolDefinition<EditToolInput> {
	const pathPolicy = options.pathPolicy;
	const bind = options.bindOperations ?? createLocalMutationHost(cwd).bindOperations;
	return {
		name: "edit",
		label: "edit",
		description: EDIT_TOOL_DESCRIPTION,
		inputSchema: EditToolInputSchema,
		supportsParallelToolCalls: false,
		async execute(request) {
			const { path, oldText, newText, edits, replaceAll } = request.input;
			const absolutePath = resolveExistingPath(path, cwd, options.pathHost);
			const rejectionReason = pathPolicy.getRejectionReason(absolutePath);
			if (rejectionReason !== undefined) throw new Error(rejectionReason);
			if (edits !== undefined && (oldText !== undefined || newText !== undefined)) {
				throw new Error("Use either `edits` (block mode) or `oldText`/`newText` (exact-text mode), not both.");
			}
			if (edits !== undefined && replaceAll === true) {
				throw new Error(
					"`replaceAll` only applies to exact-text mode: pass `oldText`/`newText` with `replaceAll: true` instead of `edits`.",
				);
			}
			const operations = options.operations ?? bind(request, pathPolicy);
			if (edits !== undefined) {
				return executeBlockMode(
					operations,
					cwd,
					absolutePath,
					path,
					edits,
					request.signal,
					options.pathHost,
					options.onFileMutated,
				);
			}
			if (oldText === undefined || newText === undefined) {
				throw new Error(
					"Missing edit payload: provide `edits` (block mode, preferred) or both `oldText` and `newText`.",
				);
			}
			return executeExactTextMode(
				operations,
				cwd,
				absolutePath,
				path,
				oldText,
				newText,
				replaceAll === true,
				request.signal,
				options.pathHost,
				options.onFileMutated,
			);
		},
	};
}
