import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeToolResult } from "@tengen/runtime-core/kernel";
import type { ForegroundCommandOperations } from "@tengen/runtime-tools";

export type { ForegroundCommandOperations } from "@tengen/runtime-tools";

import {
	type CommandExecutionContextOptions,
	type CommandSpawnContext,
	prependPathCorrectionNotes,
	resolveCommandExecutionContext,
} from "./command-execution-context.js";
import { CommandExecutionError, type CommandToolExecutor } from "./command-tool.js";
import {
	appendProtectedDirectoryWarning,
	type DirectorySnapshot,
	detectDirectoryChanges,
	snapshotDirectories,
} from "./protected-directory-changes.js";
import type { PathLiteralCorrection } from "./quoted-path-correction.js";
import {
	buildAnsiOutputDetail,
	createTerminalOutputStreamNormalizer,
	decodeTextBuffer,
	sanitizeTerminalOutput,
	stripTerminalOutput,
} from "./text-decoding.js";
import { DEFAULT_MAX_BYTES, formatSize, type TruncationResult, truncateTail } from "./truncation.js";

export const DEFAULT_COMMAND_BLOCK_UNTIL_SEC = 45;
const OUTPUT_UPDATE_THROTTLE_MS = 200;

export interface ForegroundCommandExecutorOptions extends CommandExecutionContextOptions {
	readonly operations: ForegroundCommandOperations;
	readonly blockUntilSec?: number;
	readonly protectedDirectories?: readonly string[];
}

export interface ForegroundCommandToolDetails {
	readonly truncation?: TruncationResult;
	readonly fullOutputPath?: string;
	readonly pathCorrections?: readonly PathLiteralCorrection[];
	/** 带 ANSI SGR 样式的展示文本，仅供 UI 卡片终端高亮，不替代面向模型的纯文本 content。 */
	readonly ansiOutput?: string;
}

export function createForegroundCommandToolExecutor(options: ForegroundCommandExecutorOptions): CommandToolExecutor {
	const blockUntilSec = options.blockUntilSec ?? DEFAULT_COMMAND_BLOCK_UNTIL_SEC;
	return {
		async execute(request) {
			request.signal.throwIfAborted();
			if (request.input.run_in_background) {
				throw new Error(
					"Background execution is not available in this session. Run the command without run_in_background.",
				);
			}

			const { spawnContext, pathCorrections } = resolveCommandExecutionContext(
				request.input.command,
				request.cwd,
				options,
			);

			const timeout = request.input.timeout ?? blockUntilSec;
			const execute = (signal: AbortSignal) =>
				executeForegroundCommand({
					operations: options.operations,
					spawnContext,
					timeout,
					usingDefaultTimeout: request.input.timeout === undefined,
					blockUntilSec,
					protectedDirectories: options.protectedDirectories ?? [],
					protectedSnapshot: snapshotDirectories(options.protectedDirectories ?? []),
					pathCorrections,
					signal,
					onUpdate: request.onUpdate,
				});
			return options.commandSession
				? options.commandSession.invoke(request, spawnContext, timeout, execute)
				: execute(request.signal);
		},
	};
}

interface ExecuteForegroundCommandOptions {
	readonly operations: ForegroundCommandOperations;
	readonly spawnContext: CommandSpawnContext;
	readonly timeout: number;
	readonly usingDefaultTimeout: boolean;
	readonly blockUntilSec: number;
	readonly protectedDirectories: readonly string[];
	readonly protectedSnapshot: DirectorySnapshot;
	readonly pathCorrections: readonly PathLiteralCorrection[];
	readonly signal: AbortSignal;
	readonly onUpdate?: (result: RuntimeToolResult) => void;
}

function executeForegroundCommand(options: ExecuteForegroundCommandOptions): Promise<RuntimeToolResult> {
	return new Promise((resolve, reject) => {
		let tempFilePath: string | undefined;
		let tempFileStream: ReturnType<typeof createWriteStream> | undefined;
		const plainFileDecoder = new TextDecoder();
		const plainFileNormalizer = createTerminalOutputStreamNormalizer("plain");
		let totalBytes = 0;
		const chunks: Buffer[] = [];
		let chunksBytes = 0;
		const maxChunksBytes = DEFAULT_MAX_BYTES * 2;
		let updateTimer: ReturnType<typeof setTimeout> | undefined;
		let lastUpdateAt = 0;
		let settled = false;

		const clearUpdateTimer = () => {
			if (!updateTimer) return;
			clearTimeout(updateTimer);
			updateTimer = undefined;
		};

		const closeTempFileStream = () => {
			if (!tempFileStream) return;
			const trailing = plainFileNormalizer.push(plainFileDecoder.decode()) + plainFileNormalizer.flush();
			if (trailing) tempFileStream.write(trailing);
			tempFileStream.end();
		};

		const emitUpdate = () => {
			if (!options.onUpdate || settled) return;
			lastUpdateAt = Date.now();
			const terminalOutput = sanitizeTerminalOutput(decodeTextBuffer(Buffer.concat(chunks)));
			const plainOutput = stripTerminalOutput(terminalOutput);
			const truncation = truncateTail(plainOutput);
			const ansiTruncation = terminalOutput.includes("\u001b") ? truncateTail(terminalOutput) : undefined;
			options.onUpdate({
				content: [{ type: "text", text: truncation.content || "" }],
				details: {
					truncation: truncation.truncated ? truncation : undefined,
					fullOutputPath: tempFilePath,
					...(ansiTruncation ? { ansiOutput: ansiTruncation.content || "" } : {}),
				},
			});
		};

		const scheduleUpdate = () => {
			if (!options.onUpdate || settled) return;
			const elapsed = Date.now() - lastUpdateAt;
			if (lastUpdateAt === 0 || elapsed >= OUTPUT_UPDATE_THROTTLE_MS) {
				clearUpdateTimer();
				emitUpdate();
				return;
			}
			if (updateTimer) return;
			updateTimer = setTimeout(() => {
				updateTimer = undefined;
				emitUpdate();
			}, OUTPUT_UPDATE_THROTTLE_MS - elapsed);
		};

		const handleData = (data: Uint8Array) => {
			const buffer = Buffer.from(data);
			totalBytes += buffer.length;
			if (totalBytes > DEFAULT_MAX_BYTES && !tempFilePath) {
				tempFilePath = createTempOutputPath();
				tempFileStream = createWriteStream(tempFilePath);
				for (const chunk of chunks) {
					const cleanChunk = plainFileNormalizer.push(plainFileDecoder.decode(chunk, { stream: true }));
					if (cleanChunk) tempFileStream.write(cleanChunk);
				}
			}
			if (tempFileStream) {
				const cleanChunk = plainFileNormalizer.push(plainFileDecoder.decode(buffer, { stream: true }));
				if (cleanChunk) tempFileStream.write(cleanChunk);
			}

			chunks.push(buffer);
			chunksBytes += buffer.length;
			while (chunksBytes > maxChunksBytes && chunks.length > 1) {
				const removed = chunks.shift();
				if (!removed) break;
				chunksBytes -= removed.length;
			}

			scheduleUpdate();
		};

		options.operations
			.exec(options.spawnContext.command, options.spawnContext.cwd, {
				onData: handleData,
				signal: options.signal,
				timeout: options.timeout,
				env: options.spawnContext.env,
			})
			.then(({ exitCode }) => {
				settled = true;
				clearUpdateTimer();
				closeTempFileStream();
				const protectedChanges = detectDirectoryChanges(
					options.protectedSnapshot,
					snapshotDirectories(options.protectedDirectories),
					options.protectedDirectories,
				);
				const terminalOutput = sanitizeTerminalOutput(decodeTextBuffer(Buffer.concat(chunks)));
				const fullOutput = stripTerminalOutput(terminalOutput);
				const truncation = truncateTail(fullOutput);
				let outputText = appendProtectedDirectoryWarning(truncation.content || "(no output)", protectedChanges);
				outputText = appendTruncationNotice(outputText, truncation, fullOutput, tempFilePath);
				outputText = prependPathCorrectionNotes(outputText, options.pathCorrections);

				let ansiOutput: string | undefined;
				if (terminalOutput.includes("\u001b")) {
					const ansiTruncation = truncateTail(terminalOutput);
					let formattedAnsi = appendProtectedDirectoryWarning(
						ansiTruncation.content || "(no output)",
						protectedChanges,
					);
					formattedAnsi = appendTruncationNotice(formattedAnsi, truncation, fullOutput, tempFilePath);
					formattedAnsi = prependPathCorrectionNotes(formattedAnsi, options.pathCorrections);
					ansiOutput = buildAnsiOutputDetail(formattedAnsi, Buffer.byteLength(outputText, "utf-8"));
				}

				const details = createCommandDetails(truncation, tempFilePath, options.pathCorrections, ansiOutput);
				if (exitCode === null) {
					reject(
						new CommandExecutionError(
							`${outputText}

Command interrupted without an exit code`,
							details,
						),
					);
					return;
				}
				if (exitCode !== 0) {
					const errorMessage = `${outputText}\n\nCommand exited with code ${exitCode}`;
					const errorDetails = ansiOutput
						? { ...details, ansiOutput: `${ansiOutput}\n\nCommand exited with code ${exitCode}` }
						: details;
					reject(new CommandExecutionError(errorMessage, errorDetails));
					return;
				}
				resolve({ content: [{ type: "text", text: outputText }], details });
			})
			.catch((error: Error) => {
				settled = true;
				clearUpdateTimer();
				closeTempFileStream();
				const terminalOutput = sanitizeTerminalOutput(decodeTextBuffer(Buffer.concat(chunks)));
				const plainOutput = stripTerminalOutput(terminalOutput);
				let output = prependPathCorrectionNotes(plainOutput, options.pathCorrections);
				let ansiOutput = terminalOutput.includes("\u001b")
					? buildAnsiOutputDetail(
							prependPathCorrectionNotes(terminalOutput, options.pathCorrections),
							Buffer.byteLength(output, "utf-8"),
						)
					: undefined;
				if (error.message === "aborted") {
					if (output) output += "\n\n";
					if (ansiOutput) ansiOutput += "\n\n";
					const suffix = "Command aborted";
					reject(
						new CommandExecutionError(
							`${output}${suffix}`,
							ansiOutput !== undefined ? { ansiOutput: `${ansiOutput}${suffix}` } : undefined,
						),
					);
					return;
				}
				if (error.message.startsWith("timeout:")) {
					if (output) output += "\n\n";
					if (ansiOutput) ansiOutput += "\n\n";
					const seconds = error.message.split(":")[1];
					let suffix = `Command timed out after ${seconds} seconds`;
					if (options.usingDefaultTimeout) {
						suffix +=
							`. Foreground commands without an explicit timeout are capped at ${options.blockUntilSec}s when background tasks are unavailable. ` +
							"For dev servers/watchers, enable background tasks and use run_in_background: true. " +
							"For long bounded work, pass a larger timeout.";
					}
					output += suffix;
					if (ansiOutput !== undefined) ansiOutput += suffix;
					reject(new CommandExecutionError(output, ansiOutput !== undefined ? { ansiOutput } : undefined));
					return;
				}
				reject(error);
			});
	});
}

function createCommandDetails(
	truncation: TruncationResult,
	fullOutputPath: string | undefined,
	pathCorrections: readonly PathLiteralCorrection[],
	ansiOutput?: string,
): ForegroundCommandToolDetails | undefined {
	if (truncation.truncated || pathCorrections.length > 0 || ansiOutput !== undefined) {
		return {
			...(truncation.truncated ? { truncation, fullOutputPath } : {}),
			...(pathCorrections.length > 0 ? { pathCorrections } : {}),
			...(ansiOutput !== undefined ? { ansiOutput } : {}),
		};
	}
	return undefined;
}

function appendTruncationNotice(
	text: string,
	truncation: TruncationResult,
	fullOutput: string,
	fullOutputPath: string | undefined,
): string {
	if (!truncation.truncated) return text;
	const startLine = truncation.totalLines - truncation.outputLines + 1;
	const endLine = truncation.totalLines;
	if (truncation.lastLinePartial) {
		const lastLineSize = formatSize(Buffer.byteLength(fullOutput.split("\n").pop() || "", "utf-8"));
		return `${text}\n\n[Showing last ${formatSize(truncation.outputBytes)} of line ${endLine} (line is ${lastLineSize}). Full output: ${fullOutputPath}]`;
	}
	if (truncation.truncatedBy === "lines") {
		return `${text}\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines}. Full output: ${fullOutputPath}]`;
	}
	return `${text}\n\n[Showing lines ${startLine}-${endLine} of ${truncation.totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Full output: ${fullOutputPath}]`;
}

function createTempOutputPath(): string {
	return join(tmpdir(), `pi-bash-${randomBytes(8).toString("hex")}.log`);
}

export type { CommandSpawnContext, CommandSpawnHook } from "./command-execution-context.js";
