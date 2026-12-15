import { CapabilityRegistry } from "@tengen/capability-runtime";
import { CAPABILITY_LAYERS } from "@tengen-agent/capability-sdk";
import { expect, it, vi } from "vitest";
import { ArtifactStore } from "../artifacts/artifact-store.js";
import { JobManager } from "../jobs/job-manager.js";
import { getDesktopMediaRuntime, registerDesktopMediaProviders } from "./media-providers.js";

vi.mock("electron", () => ({ app: {}, net: { fetch: async () => new Response(null, { status: 400 }) } }));
vi.mock("../logger.js", () => ({
	getAppLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../media-generation/migrate-custom-image-providers.js", () => ({
	migrateLegacyCustomImageProviders: async () => ({ migratedCount: 0, providerIdMap: {} }),
}));
vi.mock("../models/model-credential-store.js", () => ({
	getDesktopModelCredentialStore: () => ({ get: () => "test-key" }),
}));
vi.mock("../models/model-settings-host.js", () => ({
	getDesktopModelSettingsService: () => ({}),
	onDesktopModelSettingsChanged: () => vi.fn(),
}));
vi.mock("../models/model-settings-service.js", () => ({
	MASKED_MODEL_API_KEY: "***",
	readModelsConfigSync: () => ({
		providers: {
			gateway: {
				credentialRef: "credential",
				baseUrl: "https://gateway.test/v1",
				models: [{ id: "sample", imageGeneration: { textToImage: true } }],
			},
		},
	}),
}));
vi.mock("../proxy/proxy-host.js", () => ({
	desktopModelFetch: (id?: string) => async (url: string, init: RequestInit) => {
		if (id !== "gateway" || url !== "https://gateway.test/v1/images/generations") return Response.error();
		if (new Headers(init.headers).get("authorization") !== "Bearer test-key") return Response.error();
		return Response.json({ error: { message: "Gateway credentials expired" } }, { status: 401 });
	},
}));

it("内置生图使用原始模型服务商 ID 而非媒体注册 ID 路由，并保留鉴权失败语义", async () => {
	const store = new ArtifactStore();
	const registry = new CapabilityRegistry(CAPABILITY_LAYERS.DOMAIN);
	const registration = registerDesktopMediaProviders(registry, store, new JobManager());
	try {
		const result = await getDesktopMediaRuntime().providers.submit(
			{
				ownerId: "test",
				providerId: "model-config:gateway",
				operation: "generate",
				kind: "image",
				mode: "text-to-image",
				modelId: "sample",
				prompt: "sample",
				inputs: [],
			},
			new AbortController().signal,
		);
		expect(result).toMatchObject({ status: "failed", error: { code: "unauthenticated", retryable: false } });
		expect(result.error?.message).toContain("Gateway credentials expired");
	} finally {
		registration.dispose();
		store.dispose();
	}
});
