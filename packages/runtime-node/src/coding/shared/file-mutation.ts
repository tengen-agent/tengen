import {
	type CodingToolFileMutation,
	type CodingToolFileMutationListener,
	MAX_FILE_MUTATION_SNAPSHOT_BYTES,
} from "@tengen/runtime-tools";
import * as Diff from "diff";
import { localToolPathHost, type ToolPathHost } from "./path-resolution.js";

const BINARY_PROBE_BYTES = 8192;
const textDecoder = new TextDecoder("utf-8", { fatal: false });

function countTextLines(text: string): number {
	if (text.length === 0) return 0;
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines.length;
}

/**
 * 计算单次 `write` 的增删行数，复用与回合变更汇总一致的 `Diff.diffLines` 及大文件/二进制边界。
 * 遇到二进制或超限文件时返回 `undefined`，避免在大文件写入路径做昂贵 diff。
 */
export function computeWriteLineStats(
	beforeBytes: Uint8Array | null,
	afterContent: string,
	afterBytes: Uint8Array,
): { readonly additions: number; readonly deletions: number } | undefined {
	const beforeSize = beforeBytes?.byteLength ?? 0;
	const afterSize = afterBytes.byteLength;
	if (beforeSize > MAX_FILE_MUTATION_SNAPSHOT_BYTES || afterSize > MAX_FILE_MUTATION_SNAPSHOT_BYTES) {
		return undefined;
	}
	if ((beforeBytes !== null && hasNullByte(beforeBytes)) || hasNullByte(afterBytes)) {
		return undefined;
	}
	if (beforeBytes === null) {
		return { additions: countTextLines(afterContent), deletions: 0 };
	}
	const beforeText = textDecoder.decode(beforeBytes);
	const parts = Diff.diffLines(beforeText, afterContent);
	let additions = 0;
	let deletions = 0;
	for (const part of parts) {
		if (!part.added && !part.removed) continue;
		const count = countTextLines(part.value);
		if (part.added) additions += count;
		else deletions += count;
	}
	return { additions, deletions };
}

function hasNullByte(bytes: Uint8Array): boolean {
	const limit = Math.min(bytes.byteLength, BINARY_PROBE_BYTES);
	for (let index = 0; index < limit; index += 1) {
		if (bytes[index] === 0) return true;
	}
	return false;
}

/**
 * Compute a normalized workspace-relative POSIX path when `absolutePath` lies
 * inside `cwd`, or `null` when it is outside or equal to `cwd`.
 */
export function toWorkspaceRelativePath(
	cwd: string,
	absolutePath: string,
	pathHost: ToolPathHost = localToolPathHost,
): string | null {
	const resolvedCwd = pathHost.path.resolve(cwd);
	const resolvedTarget = pathHost.path.resolve(absolutePath);
	const rel = pathHost.path.relative(resolvedCwd, resolvedTarget);
	if (rel.length === 0 || rel === "." || pathHost.path.isAbsolute(rel)) return null;
	const posix = rel.replaceAll("\\", "/");
	if (posix === ".." || posix.startsWith("../")) return null;
	return posix;
}

export interface EmitFileMutationInput {
	readonly listener: CodingToolFileMutationListener | undefined;
	readonly toolName: "edit" | "write";
	readonly cwd: string;
	readonly absolutePath: string;
	readonly pathHost?: ToolPathHost;
	readonly beforeBytes: Uint8Array | null;
	readonly afterBytes: Uint8Array;
}

/**
 * Build a {@link CodingToolFileMutation} and invoke `listener` on a best-effort
 * basis: observer failures never roll back or reject a committed write.
 */
export async function emitFileMutation(input: EmitFileMutationInput): Promise<void> {
	if (!input.listener) return;
	const beforeSize = input.beforeBytes?.byteLength ?? 0;
	const afterSize = input.afterBytes.byteLength;
	const oversized = beforeSize > MAX_FILE_MUTATION_SNAPSHOT_BYTES || afterSize > MAX_FILE_MUTATION_SNAPSHOT_BYTES;
	const binary = (input.beforeBytes !== null && hasNullByte(input.beforeBytes)) || hasNullByte(input.afterBytes);
	const mutation: CodingToolFileMutation = {
		toolName: input.toolName,
		absolutePath: input.absolutePath,
		relativePath: toWorkspaceRelativePath(input.cwd, input.absolutePath, input.pathHost),
		operation: input.beforeBytes === null ? "added" : "modified",
		beforeBytes: oversized ? null : input.beforeBytes,
		afterBytes: oversized ? null : input.afterBytes,
		binary,
		oversized,
	};
	try {
		await input.listener(mutation);
	} catch {
		// Observer failures are isolated so a committed tool edit still succeeds.
	}
}
