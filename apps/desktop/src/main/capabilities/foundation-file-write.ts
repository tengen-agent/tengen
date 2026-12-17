import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { RuntimeToolExecutionError } from "@tengen/runtime-core/kernel";
import { runProviderFileIO, writeManagedLocalFile } from "@tengen/runtime-node/coding";
import { formatSshProjectUri, parseProjectLocation, SshRemoteCommandError } from "@tengen/ssh-transport";
import { CAPABILITY_ERROR_CODES, CapabilityError } from "@tengen-agent/capability-sdk";
import type { FilesystemWriteFileInput } from "@tengen-agent/capability-sdk/foundation";
import {
	assertFilesystemPathWithinProject,
	assertFilesystemRealPathWithinProject,
} from "../filesystem/filesystem-service.js";
import { getSshConnection } from "../ssh/ssh-runtime.js";

// 插件激活会话的 fs.write 已由适配器校验；撤权通过能力信号传递，不借用 Agent 身份。
export async function writeFoundationFile(
	{ path, content, encoding }: FilesystemWriteFileInput,
	{ signal }: { signal: AbortSignal },
): Promise<undefined> {
	try {
		signal.throwIfAborted();
		assertFilesystemPathWithinProject(path);
		const location = parseProjectLocation(path);
		if (location.kind === "ssh") {
			const { hostId, remotePath } = location;
			const connection = getSshConnection(hostId);
			await runProviderFileIO(signal, async () => {
				const original = await connection.captureMutationTarget(remotePath, signal);
				const authorize = () => {
					signal.throwIfAborted();
					assertFilesystemPathWithinProject(path);
					assertFilesystemPathWithinProject(formatSshProjectUri(hostId, original.target));
				};
				authorize();
				let revision: string | null = null;
				if (original.exists) {
					const hash = createHash("sha256");
					await connection.streamFile(original.target, signal, (chunk) => hash.update(chunk));
					revision = hash.digest("hex");
				}
				await connection.commitMutation(original, Buffer.from(content, encoding), revision, signal, authorize);
			});
			return undefined;
		}
		const requested = resolve(path);
		await writeManagedLocalFile({
			path: requested,
			content,
			encoding,
			signal,
			async authorize(canonicalPath) {
				await assertFilesystemRealPathWithinProject(requested);
				if (canonicalPath !== requested) await assertFilesystemRealPathWithinProject(canonicalPath);
			},
		});
		return undefined;
	} catch (error) {
		if (signal.aborted)
			throw new CapabilityError(CAPABILITY_ERROR_CODES.ABORTED, "Capability invocation was aborted");
		if (
			(error instanceof RuntimeToolExecutionError && error.details.code === "file_revision_conflict") ||
			(error instanceof SshRemoteCommandError && error.stderr === "ECONFLICT")
		) {
			throw new CapabilityError(CAPABILITY_ERROR_CODES.CONFLICT, error.message, { cause: error });
		}
		throw error;
	}
}
