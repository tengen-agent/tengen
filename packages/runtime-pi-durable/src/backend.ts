import type { HistoryEntry, RuntimeHostSessionBackend } from "@tengen/runtime-core";
import { projectConversationDocumentHistory } from "@tengen/runtime-core/conversation";
import type { DurableForkDirectory } from "./fork.js";
import { assemble, type DurableBackendOptions } from "./ports.js";
import { queueCommands } from "./queue-commands.js";
import { createControl } from "./queue-control.js";
import { DurableSession, offlineDocument } from "./session.js";
import { acquireFamily } from "./storage/lease.js";

export function createDurableSessionBackend(options: DurableBackendOptions): RuntimeHostSessionBackend {
	return {
		async createAssembly(request) {
			if (!request.sessionId || request.executionMode !== "sandbox")
				throw new Error("Expected isolated sandbox identity");
			const branch = request.sessionPath
				? options.forks?.resolve(request.sessionId, request.sessionPath)
				: undefined;
			const family = await acquireFamily(
				options.directory,
				branch?.familyId ?? request.sessionId,
				branch?.familyPath ?? request.sessionPath,
			);
			let binding: Awaited<ReturnType<typeof options.bind>> | undefined;
			let session: DurableSession | undefined;
			let closing: Promise<void> | undefined;
			async function close() {
				const errors: unknown[] = [];
				if (session) {
					try {
						await session.stop();
					} catch (error) {
						errors.push(error);
					}
					try {
						await session.closeStorage();
						session = undefined;
					} catch (error) {
						// 未确认关闭时保留宿主绑定和排他权，重试只做未完成的关闭步骤。
						if (errors.length)
							throw new AggregateError([...errors, error], "Durable stop and storage close failed");
						throw error;
					}
				}
				try {
					await binding?.dispose();
					binding = undefined;
				} catch (error) {
					errors.push(error);
				}
				try {
					await family.release();
				} catch (error) {
					errors.push(error);
				}
				if (errors.length === 1) throw errors[0];
				if (errors.length > 1) throw new AggregateError(errors, "Durable session cleanup failed");
			}
			const dispose = () => {
				closing ??= close().catch((error) => {
					closing = undefined;
					throw error;
				});
				return closing;
			};
			try {
				binding = await options.bind(request);
				if (
					binding.sessionId !== request.sessionId ||
					!binding.revision ||
					binding.read.name !== "read" ||
					(request.agent && request.agent.id !== binding.agentId) ||
					(request.cwd && request.cwd !== binding.cwd)
				) {
					throw new Error("Invalid Durable host binding");
				}
				session = new DurableSession(family.path, binding, options.forks, branch ? request.sessionPath : undefined);
				const requestedModel = request.model && `${request.model.provider}/${request.model.id}`;
				await session.open(request.sessionPath !== undefined, requestedModel);
				if (request.sessionPath === undefined) await family.publish();
				const control = createControl(session);
				session.queue.commands = queueCommands(session, control);
				binding.attachControl?.(control);
				return assemble(session, dispose);
			} catch (error) {
				try {
					await dispose();
				} catch (cleanup) {
					const failures = [error, cleanup];
					// 装配尚未返回，宿主无从重试 dispose。仅补一次未确认的存储关闭，
					// 不重新准入、取消或启动工作，仍向调用者报告原始故障。
					if (session) {
						try {
							await dispose();
						} catch (retryError) {
							failures.push(retryError);
							if (session) family.retainRollback(dispose);
						}
					}
					throw new AggregateError(failures, "Durable assembly rollback failed");
				}
				throw error;
			}
		},
	};
}

export async function readDurableHistory(
	directory: string,
	sessionId: string,
	path: string,
	forks?: Pick<DurableForkDirectory, "resolve">,
): Promise<HistoryEntry[]> {
	const branch = forks?.resolve(sessionId, path);
	const lease = await acquireFamily(directory, branch?.familyId ?? sessionId, branch?.familyPath ?? path);
	try {
		return await lease.offline(async (copy) =>
			projectConversationDocumentHistory(await offlineDocument(copy, sessionId, branch ? path : undefined)),
		);
	} finally {
		await lease.release();
	}
}
