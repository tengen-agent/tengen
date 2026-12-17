import { createReadStream } from "node:fs";
import { extname } from "node:path";
import { type Static, Type } from "@sinclair/typebox";
import {
	type RuntimeToolDefinition,
	RuntimeToolExecutionError,
	type RuntimeToolResult,
} from "@tengen/runtime-core/kernel";
import type { DesktopCommandPort } from "../../shared/desktop-command.js";
import { renderNumberedLines } from "../../shared/numbered-lines.js";
import { localToolPathHost, resolveReadPath, type ToolPathHost } from "../../shared/path-resolution.js";
import { decodeTextBuffer } from "../../shared/text-decoding.js";
import { DEFAULT_MAX_BYTES, formatSize, type TruncationResult, truncateHead } from "../../shared/truncation.js";
import { READ_TOOL_DESCRIPTION } from "./description.js";
import { detectSupportedImageMimeTypeFromBuffer, IMAGE_SNIFF_BYTES } from "./image-mime.js";
import {
	formatDimensionNote,
	formatImageResizeFailureNote,
	type ImageResizeOptions,
	type ImageResizeResult,
	isImageResizeFailure,
	resizeImageBuffer,
} from "./image-resize.js";
import { hasPdfMagic, readPdf, rejectOffsetLimitForPdf } from "./pdf-read.js";
import {
	countControlBytes,
	fileTooLarge,
	MAX_WHOLE_FILE_BYTES,
	ReadWindow,
	type TextRange,
	type TextWindow,
} from "./read-window.js";

export const ReadToolInputSchema = Type.Object({
	description: Type.Optional(
		Type.String({
			description: "Brief user-facing reason for this tool call (max 100 chars).",
			maxLength: 100,
		}),
	),
	path: Type.String({
		description: "Path to the file to read (relative or absolute)",
	}),
	offset: Type.Optional(Type.Number({ description: "Line number to start reading from (1-indexed)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of lines to read" })),
	pages: Type.Optional(
		Type.String({
			description:
				'PDF files only: pages to read, "3" or "1-5" (1-based, at most 20 per call). Defaults to the first 10 pages.',
		}),
	),
});

export type ReadToolInput = Static<typeof ReadToolInputSchema>;

export interface ReadToolDetails {
	readonly totalLines?: number;
	readonly truncation?: TruncationResult;
	readonly image?: {
		readonly originalPath: string;
		readonly originalMimeType: string;
		readonly originalSizeBytes: number;
		readonly originalWidth: number;
		readonly originalHeight: number;
		readonly processedMimeType: string;
		readonly processedSizeBytes: number;
		readonly processedWidth: number;
		readonly processedHeight: number;
		readonly wasResized: boolean;
	};
}

export interface ReadOperations {
	readFile(absolutePath: string): Promise<Buffer>;
	access(absolutePath: string): Promise<void>;
	detectImageMimeType?(absolutePath: string): Promise<string | null | undefined>;
}

export interface ReadImageProcessor {
	resize(buffer: Buffer, mimeType: string, options?: ImageResizeOptions): Promise<ImageResizeResult>;
}

export interface ReadSourceRequest {
	readonly range?: TextRange;
	readonly requestedPath?: string;
	readonly sessionId: string;
	readonly signal: AbortSignal;
}

export interface ReadToolOptions {
	/** 宿主提供一份已授权字节；失败不得回退到当前进程或旧 operations。 */
	readonly readSource?: (absolutePath: string, request: ReadSourceRequest) => Promise<Buffer | TextWindow>;
	readonly resolveSourcePath?: (path: string, request: ReadSourceRequest) => string;
	readonly readSignal?: AbortSignal;
	readonly processRead?: (
		request: ReadSourceRequest,
		process: (signal: AbortSignal) => Promise<RuntimeToolResult>,
	) => Promise<RuntimeToolResult>;
	readonly autoResizeImages?: boolean;
	readonly operations?: ReadOperations;
	readonly imageProcessor?: ReadImageProcessor;
	readonly imageResizeOptions?: ImageResizeOptions;
	readonly preserveFullText?: (absolutePath: string) => boolean;
	readonly binaryContentHint?: (extension: string) => string | undefined;
	/** 路径在哪台机器上解析；缺省为本机。远端项目必须换掉，见 {@link ToolPathHost}。 */
	readonly pathHost?: ToolPathHost;
	/** Tengen Desktop 命令端口；读 PDF 时用它抽文字层并把扫描页渲染成图片。缺省则 PDF 报“需要 Tengen Desktop”。 */
	readonly desktop?: DesktopCommandPort;
	/** 读 PDF 的临时目录根；缺省为系统临时目录。 */
	readonly pdfTempDirectory?: string;
}

const defaultImageProcessor: ReadImageProcessor = {
	resize: (buffer, mimeType, options) => resizeImageBuffer(buffer, mimeType, options),
};

const KNOWN_BINARY_EXTENSIONS = new Set([
	".7z",
	".a",
	".bin",
	".class",
	".dat",
	".dll",
	".doc",
	".docx",
	".exe",
	".gz",
	".jar",
	".lib",
	".o",
	".obj",
	".odf",
	".odp",
	".ods",
	".odt",
	".pdf",
	".ppt",
	".pptx",
	".pyc",
	".pyo",
	".so",
	".tar",
	".war",
	".wasm",
	".xls",
	".xlsx",
	".zip",
]);

export function createReadTool(cwd: string, options: ReadToolOptions = {}): RuntimeToolDefinition<ReadToolInput> {
	const autoResizeImages = options.autoResizeImages ?? true;
	const { readSource, resolveSourcePath, readSignal } = options;
	if ((resolveSourcePath || readSignal || options.processRead) && !readSource)
		throw new Error("Host read configuration requires a read source");
	const operations = readSource ? undefined : options.operations;
	const imageProcessor = options.imageProcessor ?? defaultImageProcessor;
	const imageResizeOptions = options.imageResizeOptions;
	const preserveFullText = options.preserveFullText;
	const binaryContentHint = options.binaryContentHint;

	return {
		name: "read",
		label: "read",
		description: READ_TOOL_DESCRIPTION,
		inputSchema: ReadToolInputSchema,
		supportsParallelToolCalls: true,
		execute(request) {
			const { path, offset, limit, pages } = request.input;
			const signal = readSignal ? AbortSignal.any([request.signal, readSignal]) : request.signal;
			const sourceRequest: ReadSourceRequest = { sessionId: request.sessionId, signal, requestedPath: path };

			return new Promise<RuntimeToolResult>((resolve, reject) => {
				if (request.signal.aborted) {
					reject(new Error("Operation aborted"));
					return;
				}

				const absolutePath = resolveSourcePath
					? resolveSourcePath(path, sourceRequest)
					: resolveReadPath(path, cwd, options.pathHost ?? localToolPathHost);
				if (signal.aborted) {
					reject(new Error("Operation aborted"));
					return;
				}
				let aborted = false;
				const onAbort = () => {
					aborted = true;
					reject(new Error("Operation aborted"));
				};
				signal.addEventListener("abort", onAbort, { once: true });

				(async () => {
					try {
						const isPdfPath = extname(absolutePath).toLowerCase() === ".pdf";
						const fullText = preserveFullText?.(absolutePath) === true;
						const range =
							KNOWN_BINARY_EXTENSIONS.has(extname(absolutePath).toLowerCase()) || fullText
								? undefined
								: { offset, limit };
						let source: Buffer | TextWindow;
						let mimeType: string | null | undefined;
						if (operations) {
							await operations.access(absolutePath);
							if (aborted) return;
							if (!isPdfPath) mimeType = await operations.detectImageMimeType?.(absolutePath);
							if (aborted) return;
							if (mimeType) rejectPagesForNonPdf(pages);
							source = await operations.readFile(absolutePath);
						} else {
							source = readSource
								? await readSource(absolutePath, { ...sourceRequest, range })
								: await readDefaultSource(absolutePath, signal, range);
						}
						if (aborted) return;
						if (Buffer.isBuffer(source) && source.length > MAX_WHOLE_FILE_BYTES) {
							if (!range || mimeType) throw fileTooLarge();
							const reader = new ReadWindow(range);
							reader.push(source);
							source = await reader.finish();
						}
						const window = Buffer.isBuffer(source) ? undefined : source;
						const buffer = Buffer.isBuffer(source) ? source : source.bytes;
						if (!operations && !window && !isPdfPath)
							mimeType = await detectSupportedImageMimeTypeFromBuffer(buffer.subarray(0, IMAGE_SNIFF_BYTES));
						if (aborted) return;
						const process = async (processingSignal: AbortSignal): Promise<RuntimeToolResult> => {
							if (mimeType) {
								rejectPagesForNonPdf(pages);
								return readImage(
									absolutePath,
									mimeType,
									autoResizeImages,
									buffer,
									imageProcessor,
									imageResizeOptions,
								);
							} else {
								if (!window && (isPdfPath || hasPdfMagic(buffer))) {
									rejectOffsetLimitForPdf(offset, limit);
									return readPdf(buffer, pages, processingSignal, {
										desktop: options.desktop,
										tempDirectory: options.pdfTempDirectory,
										readPageImage: async (imagePath, bytes) =>
											(
												await readImage(
													imagePath,
													"image/png",
													autoResizeImages,
													bytes,
													imageProcessor,
													imageResizeOptions,
												)
											).content.flatMap(stripImageReadNote),
									});
								} else {
									rejectPagesForNonPdf(pages);
									return readText(
										absolutePath,
										path,
										offset,
										limit,
										buffer,
										fullText,
										binaryContentHint,
										window,
									);
								}
							}
						};
						const result = options.processRead
							? await options.processRead(sourceRequest, process)
							: await process(signal);
						if (aborted) {
							return;
						}
						signal.removeEventListener("abort", onAbort);
						resolve(result);
					} catch (error) {
						signal.removeEventListener("abort", onAbort);
						if (!aborted) {
							reject(classifyReadError(error, path, absolutePath));
						}
					}
				})();
			});
		},
	};
}

async function readImage(
	absolutePath: string,
	mimeType: string,
	autoResizeImages: boolean,
	buffer: Buffer,
	imageProcessor: ReadImageProcessor,
	imageResizeOptions: ImageResizeOptions | undefined,
): Promise<RuntimeToolResult> {
	if (!autoResizeImages) {
		return {
			content: [
				{ type: "text", text: `Read image file [${mimeType}]` },
				{ type: "image", data: buffer.toString("base64"), mimeType },
			],
			details: {
				image: {
					originalPath: absolutePath,
					originalMimeType: mimeType,
					originalSizeBytes: buffer.length,
					originalWidth: 0,
					originalHeight: 0,
					processedMimeType: mimeType,
					processedSizeBytes: buffer.length,
					processedWidth: 0,
					processedHeight: 0,
					wasResized: false,
				},
			} satisfies ReadToolDetails,
		};
	}

	const resized = await imageProcessor.resize(buffer, mimeType, imageResizeOptions);
	if (isImageResizeFailure(resized)) {
		return {
			content: [{ type: "text", text: formatImageResizeFailureNote(resized, absolutePath) }],
			details: undefined,
		};
	}

	const dimensionNote = formatDimensionNote(resized);
	let textNote = `Read image file [${resized.mimeType}]`;
	if (dimensionNote) {
		textNote += `\n${dimensionNote}`;
	}
	return {
		content: [
			{ type: "text", text: textNote },
			{ type: "image", data: resized.data, mimeType: resized.mimeType },
		],
		details: {
			image: {
				originalPath: absolutePath,
				originalMimeType: mimeType,
				originalSizeBytes: buffer.length,
				originalWidth: resized.originalWidth,
				originalHeight: resized.originalHeight,
				processedMimeType: resized.mimeType,
				processedSizeBytes: Buffer.byteLength(resized.data, "base64"),
				processedWidth: resized.width,
				processedHeight: resized.height,
				wasResized: resized.wasResized,
			},
		} satisfies ReadToolDetails,
	};
}

function rejectPagesForNonPdf(pages: string | undefined): void {
	if (pages === undefined) return;
	throw new RuntimeToolExecutionError("`pages` only applies to PDF files. Use offset and limit for text files.", {
		code: "read_pages_not_pdf",
		retryable: false,
	});
}

/** A PDF page already has its own heading, so drop the generic "Read image file" note but keep dimension/failure notes. */
function stripImageReadNote(part: RuntimeToolResult["content"][number]): RuntimeToolResult["content"] {
	if (part.type !== "text") return [part];
	const remainder = part.text.replace(/^Read image file \[[^\]]*\]\n?/, "").trim();
	return remainder ? [{ type: "text", text: remainder }] : [];
}

async function readDefaultSource(path: string, signal: AbortSignal, range?: TextRange) {
	const reader = new ReadWindow(range);
	for await (const chunk of createReadStream(path, { signal, highWaterMark: 256 * 1024 })) reader.push(chunk);
	return reader.finish();
}

async function readText(
	absolutePath: string,
	requestedPath: string,
	offset: number | undefined,
	limit: number | undefined,
	buffer: Buffer,
	fullText: boolean,
	binaryContentHint: ReadToolOptions["binaryContentHint"],
	window?: TextWindow,
): Promise<RuntimeToolResult> {
	const extension = extname(absolutePath).toLowerCase();
	if (!window && (KNOWN_BINARY_EXTENSIONS.has(extension) || countControlBytes(buffer) > buffer.length * 0.3)) {
		const extensionLabel = extension || "(no extension)";
		return {
			content: [
				{
					type: "text",
					text: `Binary file detected (${extensionLabel}, ${formatSize(buffer.length)}). Raw bytes are not shown to avoid context pollution.${formatBinaryContentHint(binaryContentHint?.(extension))}`,
				},
			],
			details: undefined,
		};
	}

	const textContent = decodeTextBuffer(buffer);
	const allLines = textContent.split("\n");
	const totalLines = window?.totalLines ?? allLines.length;
	const startLine = offset ? Math.max(0, offset - 1) : 0;
	const startLineDisplay = startLine + 1;
	if (startLine >= totalLines) {
		throw new RuntimeToolExecutionError(`Offset ${offset} is beyond end of file (${totalLines} lines total)`, {
			code: "read_offset_out_of_range",
			retryable: false,
			metadata: { path: absolutePath, offset, totalLines },
		});
	}

	let selectedContent: string;
	let userLimitedLines: number | undefined;
	if (window) {
		selectedContent = textContent;
		if (limit !== undefined) userLimitedLines = Math.min(limit, totalLines - startLine);
	} else if (limit !== undefined) {
		const endLine = Math.min(startLine + limit, totalLines);
		selectedContent = allLines.slice(startLine, endLine).join("\n");
		userLimitedLines = endLine - startLine;
	} else {
		selectedContent = allLines.slice(startLine).join("\n");
	}

	const numberedContent = (raw: string): string => renderNumberedLines(raw.split("\n"), startLineDisplay).join("\n");
	const remainingNote = (): string => {
		if (userLimitedLines === undefined || startLine + userLimitedLines >= totalLines) {
			return "";
		}
		const remaining = totalLines - (startLine + userLimitedLines);
		const nextOffset = startLine + userLimitedLines + 1;
		return `\n\n[${remaining} more lines in file. Use offset=${nextOffset} to continue.]`;
	};

	// The caller may mark domain-owned documents as atomic so partial content is never
	// mistaken for a complete document.
	if (fullText) {
		return {
			content: [{ type: "text", text: numberedContent(selectedContent) + remainingNote() }],
			details: { totalLines } satisfies ReadToolDetails,
		};
	}

	const prefix = truncateHead(selectedContent);
	const truncation = window
		? { ...prefix, totalLines: userLimitedLines ?? totalLines - startLine, totalBytes: window.selectedBytes }
		: prefix;
	let outputText: string;
	let details: ReadToolDetails;

	if (truncation.firstLineExceedsLimit) {
		const firstLineSize = formatSize(window?.firstLineBytes ?? Buffer.byteLength(allLines[startLine], "utf-8"));
		outputText = `[Line ${startLineDisplay} is ${firstLineSize}, exceeds ${formatSize(DEFAULT_MAX_BYTES)} limit. Use bash: sed -n '${startLineDisplay}p' ${requestedPath} | head -c ${DEFAULT_MAX_BYTES}]`;
		details = { totalLines, truncation };
	} else if (truncation.truncated) {
		const endLineDisplay = startLineDisplay + truncation.outputLines - 1;
		const nextOffset = endLineDisplay + 1;
		outputText = numberedContent(truncation.content);
		if (truncation.truncatedBy === "lines") {
			outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalLines}. Use offset=${nextOffset} to continue.]`;
		} else {
			outputText += `\n\n[Showing lines ${startLineDisplay}-${endLineDisplay} of ${totalLines} (${formatSize(DEFAULT_MAX_BYTES)} limit). Use offset=${nextOffset} to continue.]`;
		}
		details = { totalLines, truncation };
	} else {
		outputText = numberedContent(truncation.content) + remainingNote();
		details = { totalLines };
	}

	return {
		content: [{ type: "text", text: outputText }],
		details,
	};
}

/**
 * Maps filesystem errno values onto distinct, actionable tool errors. Without this every
 * failure reaches the model as one undifferentiated error and it retries the same read.
 */
export function classifyReadError(error: unknown, requestedPath: string, absolutePath: string): unknown {
	if (error instanceof RuntimeToolExecutionError) {
		return error;
	}
	const errno = errnoCode(error);
	if (!errno) {
		return error;
	}
	const location = requestedPath === absolutePath ? requestedPath : `${requestedPath} (${absolutePath})`;
	const metadata = { path: absolutePath };
	switch (errno) {
		case "ENOENT":
		case "ENOTDIR":
			return new RuntimeToolExecutionError(
				`File not found: ${location}`,
				{ code: "read_file_not_found", retryable: false, metadata },
				{ cause: error },
			);
		case "EISDIR":
			return new RuntimeToolExecutionError(
				`${location} is a directory, not a file. Use the \`ls\` tool to list its contents.`,
				{ code: "read_is_a_directory", retryable: false, metadata },
				{ cause: error },
			);
		case "EACCES":
		case "EPERM":
			return new RuntimeToolExecutionError(
				`Permission denied: ${location}`,
				{ code: "read_permission_denied", retryable: false, metadata },
				{ cause: error },
			);
		default:
			return error;
	}
}

function errnoCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null) {
		return undefined;
	}
	const code = (error as { readonly code?: unknown }).code;
	return typeof code === "string" ? code : undefined;
}

function formatBinaryContentHint(hint: string | undefined): string {
	const normalized = hint?.trim();
	return normalized ? `\n${normalized}` : "";
}
