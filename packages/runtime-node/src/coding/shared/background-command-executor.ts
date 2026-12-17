import type { RuntimeToolResult } from "@tengen/runtime-core/kernel";
import type { BackgroundCommandService, BackgroundCommandSnapshot } from "./background-command-service.js";
import {
	type CommandExecutionContextOptions,
	prependPathCorrectionNotes,
	resolveCommandExecutionContext,
} from "./command-execution-context.js";
import { CommandExecutionError, type CommandToolExecutor } from "./command-tool.js";
import { DEFAULT_COMMAND_BLOCK_UNTIL_SEC } from "./foreground-command-executor.js";
import {
	appendProtectedDirectoryWarning,
	detectDirectoryChanges,
	snapshotDirectories,
} from "./protected-directory-changes.js";
import type { PathLiteralCorrection } from "./quoted-path-correction.js";
import { buildAnsiOutputDetail, sanitizeTerminalOutput, stripTerminalOutput } from "./text-decoding.js";
import { DEFAULT_MAX_BYTES, formatSize, type TruncationResult, truncateTail } from "./truncation.js";

export interface BackgroundCommandExecutorOptions extends CommandExecutionContextOptions {
	readonly foregroundExecutor: CommandToolExecutor;
	readonly backgroundService: BackgroundCommandService;
	readonly blockUntilSec?: number;
	readonly protectedDirectories?: readonly string[];
}

export interface BackgroundCommandToolDetails {
	readonly truncation?: TruncationResult;
	readonly fullOutputPath?: string;
	readonly backgroundTaskId?: string;
	readonly autoPromoted?: boolean;
	readonly pathCorrections?: readonly PathLiteralCorrection[];
	/** 带 ANSI SGR 样式的展示文本，仅供 UI 卡片终端高亮，不替代面向模型的纯文本 content。 */
	readonly ansiOutput?: string;
}

export function createBackgroundCommandToolExecutor(options: BackgroundCommandExecutorOptions): CommandToolExecutor {
	const blockUntilSec = options.blockUntilSec ?? DEFAULT_COMMAND_BLOCK_UNTIL_SEC;
	return {
		async execute(request) {
			request.signal.throwIfAborted();
			if (
				options.commandSession?.foregroundOnly ||
				(!request.input.run_in_background && request.input.timeout !== undefined)
			) {
				return options.foregroundExecutor.execute(request);
			}

			const { spawnContext, pathCorrections } = resolveCommandExecutionContext(
				request.input.command,
				request.cwd,
				options,
			);

			const background = request.input.run_in_background;
			const execute = async (signal: AbortSignal): Promise<RuntimeToolResult> => {
				if (background) {
					const task = options.backgroundService.spawn({
						command: spawnContext.command,
						cwd: spawnContext.cwd,
						env: spawnContext.env,
						toolCallId: request.toolCallId,
					});
					const text = prependPathCorrectionNotes(
						`Command running in background with task ID: ${task.id}\n` +
							`Output file: ${task.outputFile}\n` +
							"A <task-notification> will be delivered automatically when the command finishes, so do not poll or sleep-wait for it with another command. " +
							"Use task_output only to read incremental output on demand, task_stop to terminate.",
						pathCorrections,
					);
					return {
						content: [{ type: "text", text }],
						details: {
							backgroundTaskId: task.id,
							fullOutputPath: task.outputFile,
							...(pathCorrections.length > 0 ? { pathCorrections } : {}),
						} satisfies BackgroundCommandToolDetails,
					};
				}

				const protectedDirectories = options.protectedDirectories ?? [];
				const protectedSnapshot = snapshotDirectories(protectedDirectories);
				const task = options.backgroundService.spawn({
					command: spawnContext.command,
					cwd: spawnContext.cwd,
					env: spawnContext.env,
					toolCallId: request.toolCallId,
					notifyOnlyIfPromoted: true,
					onForegroundUpdate: (snapshot) => request.onUpdate?.(createForegroundUpdate(snapshot, pathCorrections)),
				});
				const { stillRunning, snapshot, inlineOutput } = await options.backgroundService.wait(task.id, {
					maxMs: blockUntilSec * 1000,
					signal,
				});
				const protectedChanges = detectDirectoryChanges(
					protectedSnapshot,
					snapshotDirectories(protectedDirectories),
					protectedDirectories,
				);

				if (stillRunning) {
					return createAutoPromotedResult(
						request.input.command,
						blockUntilSec,
						snapshot,
						pathCorrections,
						protectedChanges,
					);
				}

				const fullOutput =
					inlineOutput ??
					options.backgroundService.readOutput(snapshot.id, { fromStart: true, advanceCursor: false });
				return createCompletedBackgroundResult(fullOutput, snapshot, pathCorrections, protectedChanges);
			};
			return options.commandSession
				? options.commandSession.invoke(request, spawnContext, undefined, execute)
				: execute(request.signal);
		},
	};
}

function createForegroundUpdate(
	task: BackgroundCommandSnapshot,
	pathCorrections: readonly PathLiteralCorrection[],
): RuntimeToolResult {
	const terminalTail = sanitizeTerminalOutput(task.tail);
	const truncation = truncateTail(stripTerminalOutput(terminalTail));
	const ansiTruncation = terminalTail.includes("\u001b") ? truncateTail(terminalTail) : undefined;
	return {
		content: [{ type: "text", text: truncation.content || "" }],
		details: {
			fullOutputPath: task.outputFile,
			...(pathCorrections.length > 0 ? { pathCorrections } : {}),
			...(ansiTruncation ? { ansiOutput: ansiTruncation.content || "" } : {}),
		} satisfies BackgroundCommandToolDetails,
	};
}

function createAutoPromotedResult(
	command: string,
	blockUntilSec: number,
	task: BackgroundCommandSnapshot,
	pathCorrections: readonly PathLiteralCorrection[],
	protectedChanges: readonly string[],
): RuntimeToolResult {
	const partial = stripTerminalOutput(task.tail || "").trim() || "(no output yet)";
	let text =
		`Command still running after ${blockUntilSec}s; auto-promoted to background task ${task.id}.\n` +
		`Command: ${command}\n` +
		`Partial output:\n${partial}\n` +
		`Full output file: ${task.outputFile}\n` +
		"Use task_output to read more, task_stop to terminate.\n" +
		"A <task-notification> will be delivered automatically when it finishes; do not poll or sleep-wait for it with another command.";
	text = appendProtectedDirectoryWarning(text, protectedChanges);
	text = prependPathCorrectionNotes(text, pathCorrections);
	return {
		content: [{ type: "text", text }],
		details: {
			backgroundTaskId: task.id,
			fullOutputPath: task.outputFile,
			autoPromoted: true,
			...(pathCorrections.length > 0 ? { pathCorrections } : {}),
		} satisfies BackgroundCommandToolDetails,
	};
}

function createCompletedBackgroundResult(
	fullOutput: string,
	task: BackgroundCommandSnapshot,
	pathCorrections: readonly PathLiteralCorrection[],
	protectedChanges: readonly string[],
): RuntimeToolResult {
	const terminalOutput = sanitizeTerminalOutput(fullOutput);
	const plainFullOutput = stripTerminalOutput(terminalOutput);
	const truncation = truncateTail(plainFullOutput);
	let outputText = appendProtectedDirectoryWarning(truncation.content || "(no output)", protectedChanges);
	const fullOutputPath = truncation.truncated ? task.outputFile : undefined;
	const truncationNotice = buildTruncationNotice(truncation, plainFullOutput, fullOutputPath);
	if (truncationNotice) outputText += truncationNotice;

	outputText = appendDetachedProcessNote(outputText, task);
	outputText = prependPathCorrectionNotes(outputText, pathCorrections);

	let ansiOutput: string | undefined;
	if (terminalOutput.includes("\u001b")) {
		const ansiTruncation = truncateTail(terminalOutput);
		let formattedAnsi = appendProtectedDirectoryWarning(ansiTruncation.content || "(no output)", protectedChanges);
		if (truncationNotice) formattedAnsi += truncationNotice;
		formattedAnsi = appendDetachedProcessNote(formattedAnsi, task);
		formattedAnsi = prependPathCorrectionNotes(formattedAnsi, pathCorrections);
		ansiOutput = buildAnsiOutputDetail(formattedAnsi, Buffer.byteLength(outputText, "utf-8"));
	}

	const details: BackgroundCommandToolDetails | undefined =
		truncation.truncated || pathCorrections.length > 0 || ansiOutput !== undefined
			? {
					...(truncation.truncated ? { truncation, fullOutputPath } : {}),
					...(pathCorrections.length > 0 ? { pathCorrections } : {}),
					...(ansiOutput !== undefined ? { ansiOutput } : {}),
				}
			: undefined;

	if (task.status !== "completed" && task.exitCode === undefined) {
		throw new CommandExecutionError(
			`${outputText}

Command ${task.status} without an exit code`,
			details,
		);
	}
	if (task.exitCode !== 0 && task.exitCode !== undefined) {
		const errorMessage = `${outputText}\n\nCommand exited with code ${task.exitCode}`;
		const errorDetails = ansiOutput
			? { ...details, ansiOutput: `${ansiOutput}\n\nCommand exited with code ${task.exitCode}` }
			: details;
		throw new CommandExecutionError(errorMessage, errorDetails);
	}
	return { content: [{ type: "text", text: outputText }], details };
}

function buildTruncationNotice(
	truncation: TruncationResult,
	fullOutput: string,
	fullOutputPath: string | undefined,
): string {
	if (!truncation.truncated) return "";
	const startLine = truncation.totalLines - truncation.outputLines + 1;
	const endLine = truncation.totalLines;
	if (truncation.lastLinePartial) {
		const lastLineSize = formatSize(Buffer.byteLength(fullOutput.split("\n").pop() || "", "utf-8"));
		return `\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${endLine} (line is ${lastLineSize}). Full output: ${fullOutputPath}]`;
	}
	if (truncation.truncatedBy === "lines") {
		return `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. Full output: ${fullOutputPath}]`;
	}
	return `\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Full output: ${fullOutputPath}]`;
}

/** Tells the model that processes it left running were adopted, and how to manage them. */
export function appendDetachedProcessNote(text: string, task: BackgroundCommandSnapshot): string {
	if (!task.detachedTaskId) return text;
	return (
		`${text}\n\n` +
		`[The command left processes running after the shell exited. They are now tracked as background task ${task.detachedTaskId}, ` +
		"visible to the user and kept running across sessions until stopped. Use task_output to read their output and task_stop to stop them. " +
		"For long-running processes, prefer run_in_background over shell backgrounding (&, nohup, disown).]"
	);
}
