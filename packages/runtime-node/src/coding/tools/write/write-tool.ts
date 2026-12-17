import { type Static, Type } from "@sinclair/typebox";
import type { RuntimeToolDefinition } from "@tengen/runtime-core/kernel";
import type { CodingToolFileMutationListener } from "@tengen/runtime-tools";
import { computeWriteLineStats, emitFileMutation } from "../../shared/file-mutation.js";
import { createLocalMutationHost } from "../../shared/local-file-mutation.js";
import {
	localToolPathHost,
	resolveToCwd,
	resolveWritablePath,
	type ToolPathHost,
} from "../../shared/path-resolution.js";
import { WRITE_TOOL_DESCRIPTION } from "./description.js";

export const WriteToolInputSchema = Type.Object({
	description: Type.Optional(
		Type.String({
			description: "Brief user-facing reason for this tool call (max 100 chars).",
			maxLength: 100,
		}),
	),
	path: Type.String({ description: "Path to the file to write (relative or absolute)" }),
	content: Type.String({ description: "Content to write to the file" }),
});

export type WriteToolInput = Static<typeof WriteToolInputSchema>;

export interface WriteToolDetails {
	readonly additions: number;
	readonly deletions: number;
}

export interface WriteOperations {
	/** null 表示仅新建，未提供表示既有自定义端口没有原始文件探测。 */
	readonly writeFile: (
		absolutePath: string,
		content: string,
		before?: Uint8Array | null,
		signal?: AbortSignal,
	) => Promise<void>;
	readonly mkdir: (directory: string) => Promise<void>;
	/**
	 * Optional pre-write reader used for revision checks, mutation tracking and line-diff stats.
	 * Returns `null` when the target path does not yet exist.
	 */
	readonly tryReadFile?: (absolutePath: string) => Promise<Buffer | null>;
}

export interface WritePathPolicy {
	readonly getRejectionReason: (absolutePath: string) => string | undefined;
}

export interface WriteToolOptions {
	readonly operations?: WriteOperations;
	readonly bindOperations?: (
		request: { sessionId: string; signal: AbortSignal },
		policy: WritePathPolicy,
	) => WriteOperations;
	readonly pathPolicy: WritePathPolicy;
	/** 路径在哪台机器上解析；缺省为本机。远端项目必须换掉，见 {@link ToolPathHost}。 */
	readonly pathHost?: ToolPathHost;
	/** Committed file-mutation observer; errors are isolated from tool results. */
	readonly onFileMutated?: CodingToolFileMutationListener;
}

export function createWriteTool(cwd: string, options: WriteToolOptions): RuntimeToolDefinition<WriteToolInput> {
	const pathPolicy = options.pathPolicy;
	const bind = options.bindOperations ?? createLocalMutationHost(cwd).bindOperations;
	const pathHost = options.pathHost ?? localToolPathHost;
	return {
		name: "write",
		label: "write",
		description: WRITE_TOOL_DESCRIPTION,
		inputSchema: WriteToolInputSchema,
		supportsParallelToolCalls: false,
		async execute(request) {
			const { path, content } = request.input;
			const requestedPath = resolveToCwd(path, cwd, pathHost);
			const absolutePath = resolveWritablePath(path, cwd, pathHost);
			const rejectionReason = pathPolicy.getRejectionReason(absolutePath);
			if (rejectionReason !== undefined) {
				return {
					content: [
						{
							type: "text",
							text: rejectionReason,
						},
					],
					details: undefined,
				};
			}

			const directory = pathHost.path.dirname(absolutePath);
			const pathRetargeted = requestedPath !== absolutePath;
			const notes = pathRetargeted ? [`[Auto-corrected output path: "${path}" -> "${absolutePath}"]`] : [];
			return executeWrite({
				operations: options.operations ?? bind(request, pathPolicy),
				cwd,
				directory,
				absolutePath,
				content,
				notes,
				signal: request.signal,
				pathHost,
				onFileMutated: options.onFileMutated,
			});
		},
	};
}

interface ExecuteWriteOptions {
	readonly operations: WriteOperations;
	readonly cwd: string;
	readonly directory: string;
	readonly absolutePath: string;
	readonly content: string;
	readonly notes: readonly string[];
	readonly signal: AbortSignal;
	readonly pathHost: ToolPathHost;
	readonly onFileMutated?: CodingToolFileMutationListener;
}

function executeWrite(options: ExecuteWriteOptions): Promise<{
	readonly content: readonly [{ readonly type: "text"; readonly text: string }];
	readonly details: WriteToolDetails | undefined;
}> {
	return new Promise((resolve, reject) => {
		if (options.signal.aborted) {
			reject(new Error("Operation aborted"));
			return;
		}
		let aborted = false;
		const onAbort = (): void => {
			aborted = true;
			reject(new Error("Operation aborted"));
		};
		options.signal.addEventListener("abort", onAbort, { once: true });

		void (async () => {
			try {
				const beforeBytes = options.operations.tryReadFile
					? await options.operations.tryReadFile(options.absolutePath)
					: undefined;
				if (aborted) return;
				await options.operations.mkdir(options.directory);
				if (aborted) return;
				await options.operations.writeFile(options.absolutePath, options.content, beforeBytes, options.signal);
				if (aborted) return;
				const afterBytes = Buffer.from(options.content, "utf-8");
				await emitFileMutation({
					listener: options.onFileMutated,
					toolName: "write",
					cwd: options.cwd,
					absolutePath: options.absolutePath,
					pathHost: options.pathHost,
					beforeBytes: beforeBytes ?? null,
					afterBytes,
				});
				if (aborted) return;
				const details =
					beforeBytes !== undefined ? computeWriteLineStats(beforeBytes, options.content, afterBytes) : undefined;
				options.signal.removeEventListener("abort", onAbort);
				resolve({
					content: [
						{
							type: "text",
							text:
								`${options.notes.join("\n")}${options.notes.length > 0 ? "\n" : ""}` +
								`Successfully wrote ${options.content.length} bytes to ${options.absolutePath}`,
						},
					],
					details,
				});
			} catch (error: unknown) {
				options.signal.removeEventListener("abort", onAbort);
				if (!aborted) reject(error);
			}
		})();
	});
}
