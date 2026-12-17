import type {
	PluginArtifactsApi,
	PluginAgentToolRegistration,
	PluginContext,
	PluginImageRef,
	PluginJob,
	PluginJobRef,
	PluginJobsApi,
	PluginJobWaitOptions,
	PluginMediaArtifact,
	PluginMediaApi,
	PluginMediaJob,
} from "@tengen-agent/plugin-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ImageRepository } from "./image-repository";
import { registerImageTools, selectImageProvider } from "./image-tools";
import plugin from "./index";

interface GenerateToolInput {
	prompt: string;
	size?: string;
	aspectRatio?: string;
	quality?: "auto" | "low" | "medium" | "high" | "xhigh" | "max";
	background?: "auto" | "transparent" | "opaque";
	outputFormat?: "png" | "webp" | "jpeg";
}

interface EditToolInput extends GenerateToolInput {
	sourceImageId?: string;
	sourceImagePath?: string;
	sourceImageIds?: string[];
	sourceImagePaths?: string[];
	maskImagePath?: string;
	inputFidelity?: "low" | "high";
}

function toolContext<TInput>(input: TInput) {
	return {
		session: { id: "session-1", cwd: "/work/project" },
		trigger: { input },
	} as unknown as Parameters<PluginAgentToolRegistration<TInput>["handler"]>[0];
}

describe("image generation media tools", () => {
	const registrations = new Map<string, PluginAgentToolRegistration<unknown>>();
	const listProviders = vi.fn<PluginMediaApi["listProviders"]>();
	const submit = vi.fn<PluginMediaApi["submit"]>();
	const wait = vi.fn<
		(job: PluginJob | PluginJobRef | string, options?: PluginJobWaitOptions) => Promise<PluginJob>
	>();
	const persistArtifact = vi.fn<PluginArtifactsApi["persist"]>();
	const releaseArtifact = vi.fn<PluginArtifactsApi["release"]>();
	const persist = vi.fn<ImageRepository["persist"]>();
	const read = vi.fn<ImageRepository["read"]>();
	const lineage = vi.fn<ImageRepository["lineage"]>();
	const sessionLineages = vi.fn<ImageRepository["sessionLineages"]>();
	// 宿主的活动面板按会话各自记着打开了哪张卡；不带 sessionId 时落在用户正在看的会话上。
	const activityPanels = new Map<string, { tabId: string; cwd?: string }>();
	const openActivityTab = (tabId: string, options?: { cwd?: string; sessionId?: string }) => {
		activityPanels.set(options?.sessionId ?? "displayed-session", { tabId, cwd: options?.cwd });
	};
	const getImageGeneration = vi.fn();
	const media: PluginMediaApi = {
		registerProvider: vi.fn(),
		listProviders,
		onProvidersChanged: vi.fn(),
		submit,
	};
	const jobs: PluginJobsApi = {
		get: vi.fn(),
		cancel: vi.fn(),
		wait: async <TJob extends PluginJob = PluginJob>(
			job: TJob | PluginJobRef | string,
			options?: PluginJobWaitOptions,
		): Promise<TJob> => (await wait(job, options)) as TJob,
	};
	const artifacts: PluginArtifactsApi = { persist: persistArtifact, release: releaseArtifact };
	const repository: ImageRepository = { persist, read, lineage, sessionLineages };
	const ctx = {
		media,
		jobs,
		artifacts,
		agent: {
			registerTool: (registration: PluginAgentToolRegistration<unknown>) => {
				registrations.set(registration.id, registration);
				return { dispose() {} };
			},
		},
		ui: { openActivityTab },
		official: { agent: { getImageGeneration } },
	} as unknown as PluginContext;

	beforeEach(() => {
		registrations.clear();
		activityPanels.clear();
		vi.clearAllMocks();
		getImageGeneration.mockResolvedValue({});
		listProviders.mockResolvedValue([
			{
				id: "desktop-app:tengen",
				ownerId: "desktop-app",
				protocolVersion: 2,
				capabilities: [
					{ operation: "generate", kind: "image", modes: ["text-to-image", "image-to-image"] },
				],
			},
		]);
		releaseArtifact.mockResolvedValue();
		registerImageTools(ctx, repository);
	});

	function tool<TInput>(id: string): PluginAgentToolRegistration<TInput> {
		const registration = registrations.get(id);
		if (!registration) throw new Error(`tool was not registered: ${id}`);
		return registration as PluginAgentToolRegistration<TInput>;
	}

	// 两个工具每次调用都产生外部计费且不可撤销，描述必须自带排除段。
	it.each(["generate-image", "edit-image"])(
		"%s describes when NOT to use the billed operation",
		(id) => {
			const description = tool(id).description ?? "";
			expect(description).toMatch(/\bDo NOT use\b/);
			expect(description).toContain("Every call is billed");
		},
	);

	it("registers explicit positive routing for generated visual deliverables", () => {
		const description = tool("generate-image").description ?? "";
		expect(description).toContain("actual visual deliverable");
		expect(description).toContain("brief requests in any language");
		expect(description).toContain("Use `edit_image` only when modifying an existing image");
	});

	// 注册合同不再携带工具副作用分级。
	it.each(["generate-image", "edit-image"])("%s registers without side-effect metadata", (id) => {
		expect(tool(id)).not.toHaveProperty("side_effect");
	});

	it("saves the generated artifact as a plugin blob and releases the temporary handle", async () => {
		const artifact = imageArtifact("artifact-1", "image/png", 128);
		const job = succeededJob("job-1", artifact);
		const accepted: string[] = [];
		submit.mockImplementation(async () => {
			accepted.push(job.id);
			return job;
		});
		wait.mockResolvedValue(job);
		persistArtifact.mockResolvedValue({
			type: "plugin-blob",
			blobId: "blob-1",
			url: "tengen-media://local/blob-1",
			mimeType: "image/png",
			sizeBytes: 128,
		});
		const image: PluginImageRef = {
			id: "blob-1",
			rootId: "blob-1",
			url: "tengen-media://local/blob-1",
			mimeType: "image/png",
		};
		persist.mockResolvedValue(image);

		await expect(
			tool<GenerateToolInput>("generate-image").handler(toolContext({ prompt: "draw a fox", size: "1280x720" })),
		).resolves.toMatchObject({ ok: true, images: [image] });
		expect(submit).toHaveBeenCalledWith({
			operation: "generate",
			providerId: "desktop-app:tengen",
			kind: "image",
			mode: "text-to-image",
			prompt: "draw a fox",
			dimensions: { width: 1280, height: 720 },
			inputs: [],
		});
		expect(accepted).toEqual(["job-1"]);
		expect(wait).toHaveBeenCalledWith(job, { pollIntervalMs: 1_000 });
		expect(persistArtifact).toHaveBeenCalledWith(artifact, { type: "plugin-blob" });
		expect(releaseArtifact).toHaveBeenCalledWith(artifact);
		expect(persist).toHaveBeenCalledWith(
			{ id: "blob-1", url: "tengen-media://local/blob-1", mimeType: "image/png" },
			{ providerId: "desktop-app:tengen", sessionId: "session-1" },
		);
		// 带上触发会话，后台会话生成完不会在用户正在看的会话里打开面板。
		expect(activityPanels).toEqual(new Map([["session-1", { tabId: "history", cwd: "/work/project" }]]));
	});

	it("宿主已接收生图但等待回执断开时，不重提、不伪造图片记录或打开历史卡", async () => {
		registrations.clear();
		const records = new Map<string, string>();
		const pending: PluginMediaJob[] = [];
		const saved: PluginMediaArtifact[] = [];
		await plugin.activate({
			...ctx,
			media: {
				...media,
				async submit() {
					const id = `image-${pending.length + 1}`;
					pending.push({ id, domain: "media", operation: "generate", status: "running", artifacts: [] });
					return pending.at(-1);
				},
			},
			jobs: {
				async wait(job: PluginMediaJob) {
					if (!pending.includes(job)) throw new Error("unknown job");
					throw new Error("receipt unavailable");
				},
			},
			artifacts: { persist: async (artifact: PluginMediaArtifact) => saved.push(artifact) },
			storage: {
				readFile: async (path: string) => records.get(path) ?? null,
				writeFile: async (path: string, data: string) => records.set(path, data),
			},
			ui: { openActivityTab, registerInputAction: vi.fn(), registerCardRenderer: vi.fn(), registerActivityTab: vi.fn() },
		} as unknown as PluginContext);
		await expect(
			tool<GenerateToolInput>("generate-image").handler(toolContext({ prompt: "draw a fox" })),
		).rejects.toThrow("receipt unavailable");
		expect(pending).toMatchObject([{ id: "image-1", status: "running" }]);
		expect(saved).toEqual([]);
		expect(records.size).toBe(0);
		expect(activityPanels.size).toBe(0);
	});

	it("uses the configured provider and model and preserves the provider id on the image record", async () => {
		getImageGeneration.mockResolvedValue({
			textToImageProviderId: "remote:images",
			textToImageModelId: "google/gemini-image",
		});
		listProviders.mockResolvedValue([
			{
				id: "desktop-app:tengen",
				ownerId: "desktop-app",
				protocolVersion: 2,
				capabilities: [{
					operation: "generate",
					kind: "image",
					modes: ["text-to-image"],
					models: [{ id: "google/gemini-image", modes: ["text-to-image"] }],
				}],
			},
			{
				id: "remote:images",
				ownerId: "remote",
				protocolVersion: 2,
				displayName: "Remote Images",
				capabilities: [{ operation: "generate", kind: "image", modes: ["text-to-image"] }],
			},
		]);
		const artifact = imageArtifact("artifact-preferred", "image/png", 32);
		const job = succeededJob("job-preferred", artifact);
		submit.mockResolvedValue(job);
		wait.mockResolvedValue(job);
		persistArtifact.mockResolvedValue({
			type: "plugin-blob",
			blobId: "blob-preferred",
			url: "tengen-media://local/blob-preferred",
			mimeType: "image/png",
			sizeBytes: 32,
		});
		persist.mockResolvedValue({
			id: "blob-preferred",
			rootId: "blob-preferred",
			url: "tengen-media://local/blob-preferred",
			mimeType: "image/png",
			providerId: "remote:images",
		});

		await tool<GenerateToolInput>("generate-image").handler(toolContext({ prompt: "draw" }));

		expect(submit).toHaveBeenCalledWith(expect.objectContaining({
			providerId: "remote:images",
			modelId: "google/gemini-image",
		}));
		expect(persist).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ providerId: "remote:images" }),
		);
	});

	it("releases the temporary artifact when plugin persistence fails", async () => {
		const artifact = imageArtifact("artifact-2", "image/png", 64);
		const job = succeededJob("job-2", artifact);
		submit.mockResolvedValue(job);
		wait.mockResolvedValue(job);
		persistArtifact.mockRejectedValue(new Error("plugin storage unavailable"));

		await expect(
			tool<GenerateToolInput>("generate-image").handler(toolContext({ prompt: "draw" })),
		).rejects.toThrow("plugin storage unavailable");
		expect(releaseArtifact).toHaveBeenCalledWith(artifact);
		expect(persist).not.toHaveBeenCalled();
	});

	it("passes a local edit source as a workspace file handle", async () => {
		const artifact = imageArtifact("artifact-3", "image/webp", 96);
		const job = succeededJob("job-3", artifact);
		submit.mockResolvedValue(job);
		wait.mockResolvedValue(job);
		persistArtifact.mockResolvedValue({
			type: "plugin-blob",
			blobId: "blob-3",
			url: "tengen-media://local/blob-3",
			mimeType: "image/webp",
			sizeBytes: 96,
		});
		persist.mockResolvedValue({
			id: "blob-3",
			rootId: "blob-3",
			url: "tengen-media://local/blob-3",
			mimeType: "image/webp",
		});

		await tool<EditToolInput>("edit-image").handler(
			toolContext({ prompt: "add snow", sourceImagePath: "C:/project/source.png" }),
		);

		expect(submit).toHaveBeenCalledWith(
			expect.objectContaining({
				mode: "image-to-image",
				inputs: [
					{ kind: "image", source: { type: "workspace-file", path: "C:/project/source.png" } },
				],
			}),
		);
		expect(read).not.toHaveBeenCalled();
		expect(releaseArtifact).toHaveBeenCalledWith(artifact);
		expect(activityPanels).toEqual(new Map([["session-1", { tabId: "history", cwd: "/work/project" }]]));
	});

	it("forwards optional quality, background, aspectRatio, and outputFormat on generate_image", async () => {
		const artifact = imageArtifact("artifact-opts", "image/webp", 80);
		const job = succeededJob("job-opts", artifact);
		const submitted: unknown[] = [];
		submit.mockImplementation(async (request) => {
			submitted.push(request);
			return job;
		});
		wait.mockResolvedValue(job);
		persistArtifact.mockResolvedValue({
			type: "plugin-blob",
			blobId: "blob-opts",
			url: "tengen-media://local/blob-opts",
			mimeType: "image/webp",
			sizeBytes: 80,
		});
		persist.mockResolvedValue({
			id: "blob-opts",
			rootId: "blob-opts",
			url: "tengen-media://local/blob-opts",
			mimeType: "image/webp",
		});

		const output = await tool<GenerateToolInput>("generate-image").handler(
			toolContext({
				prompt: "transparent sticker of a cat",
				aspectRatio: "16:9",
				quality: "high",
				background: "transparent",
				outputFormat: "webp",
			}),
		);

		expect(output).toMatchObject({ ok: true, images: [{ id: "blob-opts", mimeType: "image/webp" }] });
		expect(submitted).toEqual([
			{
				operation: "generate",
				providerId: "desktop-app:tengen",
				kind: "image",
				mode: "text-to-image",
				prompt: "transparent sticker of a cat",
				aspectRatio: "16:9",
				quality: "high",
				background: "transparent",
				outputFormat: "webp",
				inputs: [],
			},
		]);
	});

	it("supports multi-image editing with maskImagePath and inputFidelity, and rejects over 16 references", async () => {
		const artifact = imageArtifact("artifact-multi", "image/png", 120);
		const job = succeededJob("job-multi", artifact);
		const submitted: unknown[] = [];
		const persistedMeta: unknown[] = [];
		submit.mockImplementation(async (request) => {
			submitted.push(request);
			return job;
		});
		wait.mockResolvedValue(job);
		read.mockImplementation(async (id: string) => ({
			id,
			rootId: `root-${id}`,
			url: `tengen-media://local/${id}`,
			mimeType: "image/png",
		}));
		lineage.mockResolvedValue([
			{
				id: "img-1",
				rootId: "root-img-1",
				url: "tengen-media://local/img-1",
				mimeType: "image/png",
			},
		]);
		persistArtifact.mockResolvedValue({
			type: "plugin-blob",
			blobId: "blob-multi",
			url: "tengen-media://local/blob-multi",
			mimeType: "image/png",
			sizeBytes: 120,
		});
		persist.mockImplementation(async (_blob, meta) => {
			persistedMeta.push(meta);
			return {
				id: "blob-multi",
				rootId: "root-img-1",
				url: "tengen-media://local/blob-multi",
				mimeType: "image/png",
			};
		});

		const output = await tool<EditToolInput>("edit-image").handler(
			toolContext({
				prompt: "blend subject onto scene",
				sourceImageIds: ["img-1"],
				sourceImagePaths: ["C:/project/ref-2.png"],
				maskImagePath: "C:/project/mask.png",
				inputFidelity: "high",
				background: "transparent",
				outputFormat: "png",
			}),
		);

		expect(output).toMatchObject({ ok: true, images: [{ id: "blob-multi", rootId: "root-img-1" }] });
		expect(submitted).toEqual([
			{
				operation: "generate",
				providerId: "desktop-app:tengen",
				kind: "image",
				mode: "image-to-image",
				prompt: "blend subject onto scene",
				inputFidelity: "high",
				background: "transparent",
				outputFormat: "png",
				inputs: [
					{ kind: "image", mimeType: "image/png", source: { type: "plugin-blob", blobId: "img-1" } },
					{ kind: "image", source: { type: "workspace-file", path: "C:/project/ref-2.png" } },
					{ role: "mask", kind: "image", source: { type: "workspace-file", path: "C:/project/mask.png" } },
				],
			},
		]);
		expect(persistedMeta).toEqual([expect.objectContaining({ parent: "img-1", rootId: "root-img-1" })]);

		const tooManyPaths = Array.from({ length: 17 }, (_, index) => `C:/project/ref-${index}.png`);
		await expect(
			tool<EditToolInput>("edit-image").handler(
				toolContext({
					prompt: "combine all",
					sourceImagePaths: tooManyPaths,
				}),
			),
		).resolves.toEqual({
			ok: false,
			retryable: true,
			error: "At most 16 reference images are supported.",
		});
	});
});

describe("selectImageProvider", () => {
	const providers = [
		{
			id: "desktop-app:tengen",
			ownerId: "desktop-app",
			protocolVersion: 2 as const,
			capabilities: [{ operation: "generate" as const, kind: "image" as const, modes: ["text-to-image" as const] }],
		},
		{
			id: "remote:images",
			ownerId: "remote",
			protocolVersion: 2 as const,
			capabilities: [{ operation: "generate" as const, kind: "image" as const, modes: ["text-to-image" as const] }],
		},
	];

	it("prefers the configured provider over the built-in provider", () => {
		expect(selectImageProvider(providers, "text-to-image", "remote:images").id).toBe("remote:images");
	});

	it("fails closed when a configured provider is unavailable", () => {
		expect(() => selectImageProvider(providers, "text-to-image", "missing:provider")).toThrow(
			"selected image provider is unavailable",
		);
	});

	it("keeps the built-in provider as the automatic default", () => {
		expect(selectImageProvider(providers, "text-to-image").id).toBe("desktop-app:tengen");
	});
});

function imageArtifact(id: string, mimeType: string, sizeBytes: number): PluginMediaArtifact {
	return { id, kind: "image", mimeType, sizeBytes, lifetime: "temporary" };
}

function succeededJob(id: string, artifact: PluginMediaArtifact): PluginMediaJob {
	return {
		id,
		domain: "media",
		operation: "generate",
		status: "succeeded",
		artifacts: [artifact],
	};
}
