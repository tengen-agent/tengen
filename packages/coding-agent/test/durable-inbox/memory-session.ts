import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { type FauxResponseStep, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
	type Conversation,
	createRegistry,
	type Extension,
	Harness,
	MemoryStorage,
	type Report,
} from "@earendil-works/pi-durable";
import { expect, onTestFinished } from "vitest";

export function gate<T = void>() {
	let release!: (value: T) => void;
	const reached = new Promise<T>((resolve) => {
		release = resolve;
	});
	return { reached, release };
}

export async function memorySession(
	responses: FauxResponseStep[],
	extension?: Extension,
): Promise<{
	harness: Harness;
	root: Conversation;
	storage: MemoryStorage;
	faux: ReturnType<typeof fauxProvider>;
}> {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider(faux.provider);
	faux.setResponses(responses);
	const registry = createRegistry();
	if (extension) registry.install(extension);
	const reports: Report[] = [];
	const storage = new MemoryStorage();
	const harness = await Harness.open(
		storage,
		{
			models,
			registry,
			settings: { retry: { enabled: false }, compaction: { enabled: false, keepRecentTokens: 1 } },
			onReport: (report) => reports.push(report),
		},
		context,
	);
	onTestFinished(async () => {
		await harness.close(context);
		expect(reports).toEqual([]);
	});
	const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
	return { harness, root, storage, faux };
}
