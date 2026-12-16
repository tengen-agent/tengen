import { join } from "node:path";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { type FauxResponseStep, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
	type Conversation,
	createRegistry,
	defineDoc,
	type Extension,
	Harness,
	type HarnessOptions,
	MemoryStorage,
	type Report,
	type SubmissionId,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { expect, onTestFinished } from "vitest";

export type Policy = NonNullable<HarnessOptions["inboxPolicy"]>;
export type Intent = { runId: SubmissionId; priority?: SubmissionId; stop?: boolean };

// 只保存宿主排序偏好。失效的 ID 不产生输入，未列出的新输入仍然由 Pi 的顺序决定。
export const controls = defineDoc<{
	revision: number;
	paused: boolean;
	order: (SubmissionId | "compact")[];
}>({
	kind: "tengen.test.inbox",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ revision: 0, paused: false, order: [] }),
	checkpointWhen: () => true,
});

// 临时停止和优先意图只绑定已经准入的本轮；不进入持久化控制文档。
export function policy(intent: () => Intent | undefined = () => undefined): Policy {
	return async ({ phase, conversationId, runId, items }, docs) => {
		const state = await docs.doc(controls, conversationId);
		const current = intent();
		const active = current?.runId === runId ? current : undefined;
		if (active?.stop) {
			state.paused = true;
			state.revision++;
			return "stop";
		}
		if (state.paused) return [];
		const pending = new Set(items.map((item) => item.id));
		const eligible: SubmissionId[] = [];
		for (const id of state.order) {
			if (id === "compact") {
				pending.clear();
				break;
			}
			if (pending.delete(id)) eligible.push(id);
		}
		eligible.push(...pending);
		// 等到最终准入才提交优先项；准备期间仍可撤回或让位于安全停止。
		if (phase === "postTools") return [];
		if (phase === "request") {
			return active?.priority !== undefined && eligible.includes(active.priority) ? [active.priority] : [];
		}
		return eligible.slice(0, 1);
	};
}

export async function open(
	responses: FauxResponseStep[],
	inboxPolicy: HarnessOptions["inboxPolicy"],
	extension?: Extension,
	directory?: string,
): Promise<{ harness: Harness; root: Conversation; faux: ReturnType<typeof fauxProvider> }> {
	const models = createModels();
	const faux = fauxProvider();
	models.setProvider(faux.provider);
	faux.setResponses(responses);
	const registry = createRegistry();
	if (extension) registry.install(extension);
	const reports: Report[] = [];
	const storage = directory ? await openNodeSqliteStorage(join(directory, "inbox.sqlite")) : new MemoryStorage();
	const harness = await Harness.open(
		storage,
		{
			models,
			registry,
			inboxPolicy,
			settings: { retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1 } },
			onReport: (report) => reports.push(report),
		},
		ctx,
	);
	onTestFinished(async () => {
		await harness.close(ctx);
		expect(reports).toEqual([]);
	});
	const root = await harness.root(ctx, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	return { harness, root, faux };
}
