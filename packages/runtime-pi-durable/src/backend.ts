import type { HistoryEntry, RuntimeHostSessionBackend } from "@tengen/runtime-core";
import { projectConversationDocumentHistory } from "@tengen/runtime-core/conversation";
import { assemble, type DurableBackendOptions } from "./ports.js";
import { DurableSession, offlineDocument } from "./session.js";
import { acquireFamily } from "./storage/lease.js";

export function createDurableSessionBackend(options: DurableBackendOptions): RuntimeHostSessionBackend {
	return {
		async createAssembly(request) {
			if (!request.sessionId || request.executionMode !== "sandbox")
				throw new Error("Expected isolated sandbox identity");
			const family = await acquireFamily(options.directory, request.sessionId, request.sessionPath);
			let binding: Awaited<ReturnType<typeof options.bind>> | undefined;
			let session: DurableSession | undefined;
			let closing: Promise<void> | undefined;
			async function close() {
				// 只有确认存储关闭后才可交锁；失败可重试尚未完成的释放步骤。
				if (session) {
					await session.close();
					session = undefined;
				}
				try {
					await binding?.dispose();
					binding = undefined;
				} finally {
					// 宿主资源释放失败仍要报告，但此时已无执行存储写者。
					await family.release();
				}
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
				session = new DurableSession(family.path, binding);
				await session.open(request.sessionPath !== undefined);
				if (request.sessionPath === undefined) await family.publish();
				return assemble(session, dispose);
			} catch (error) {
				try {
					await dispose();
				} catch (cleanup) {
					throw new AggregateError([error, cleanup], "Durable assembly rollback failed");
				}
				throw error;
			}
		},
	};
}

export async function readDurableHistory(directory: string, sessionId: string, path: string): Promise<HistoryEntry[]> {
	const lease = await acquireFamily(directory, sessionId, path);
	try {
		return await lease.offline(async (copy) =>
			projectConversationDocumentHistory(await offlineDocument(copy, sessionId)),
		);
	} finally {
		await lease.release();
	}
}
