import { createHash } from "node:crypto";
import { posix } from "node:path";
import { RuntimeToolExecutionError } from "@tengen/runtime-core/kernel";
import type {
	EditOperations,
	NodeFileReadSession,
	WriteOperations,
	WritePathPolicy,
} from "@tengen/runtime-node/coding";
import { type SshConnection, type SshMutationTarget, SshRemoteCommandError } from "@tengen/ssh-transport";

function revisionConflict(): never {
	throw new RuntimeToolExecutionError("Remote file changed before commit. Read the current file and retry.", {
		code: "file_revision_conflict",
		retryable: false,
	});
}

function mapConflict(error: unknown): never {
	if (error instanceof SshRemoteCommandError && error.stderr === "ECONFLICT") revisionConflict();
	throw error;
}

/** 每次工具调用独占原目标。只持有远端路径，绝不套用读取工具的本机例外。 */
export function bindSshMutation(
	connection: SshConnection,
	session: NodeFileReadSession,
	sessionId: string,
	requestSignal: AbortSignal,
	policy?: WritePathPolicy,
) {
	const signal = AbortSignal.any([requestSignal, session.fullAccess.readSignal]);
	const check = () => {
		session.assertSubject(sessionId);
		signal.throwIfAborted();
	};
	const expand = async (path: string) => {
		check();
		const target = await connection.expandRemotePath(path, signal);
		check();
		return target;
	};
	let snapshot: SshMutationTarget | undefined;
	const authorize = (target: string) => {
		check();
		const reason = policy?.getRejectionReason(target);
		if (reason !== undefined) throw new Error(reason);
	};
	const capture = async (path: string) => {
		const expanded = await expand(path);
		const target = await session
			.runFileIO(signal, () => connection.captureMutationTarget(expanded, signal))
			.catch(mapConflict);
		authorize(target.target);
		snapshot = target;
		return target;
	};
	const read = (target: string) => session.readRemoteRevision(target, { sessionId, signal });
	return {
		async access(path) {
			if (!(await capture(path)).exists) throw Object.assign(new Error("File not found"), { code: "ENOENT" });
		},
		async readFile(path) {
			const target = snapshot ?? (await capture(path));
			if (!target.exists || target.path !== (await expand(path))) revisionConflict();
			return read(target.target);
		},
		async tryReadFile(path) {
			const target = await capture(path);
			return target.exists ? read(target.target) : null;
		},
		async mkdir(directory) {
			// 仅检查调用顺序；建目录也必须等待本次写入授权。
			if (!snapshot || posix.dirname(snapshot.path) !== (await expand(directory))) revisionConflict();
		},
		async writeFile(path, content, before) {
			const original = snapshot;
			if (!original || before === undefined || original.exists !== (before !== null)) revisionConflict();
			if ((await expand(path)) !== original.path) revisionConflict();
			await session.runWrite({ path: original.target, content, sessionId, signal }, async (active) => {
				const revision = before === null ? null : createHash("sha256").update(before).digest("hex");
				await connection
					.commitMutation(original, Buffer.from(content), revision, active, () => authorize(original.target))
					.catch(mapConflict);
			});
		},
	} satisfies EditOperations & WriteOperations;
}
