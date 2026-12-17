import type {
	PluginAgentToolRegistration,
	PluginContext,
	PluginMediaComposeRequest,
	PluginMediaProviderHandlerContext,
	PluginMediaProviderJob,
	PluginMediaProviderRegistration,
} from "@tengen-agent/plugin-sdk";
import { expect, it, vi } from "vitest";
import { engineFilesHash } from "../src/engine/engine-files";
import plugin from "../src/index";

it("已启动的渲染按原任务停止，不发布成片；重复停用只关闭一次后台引擎", async () => {
	const jobId = "isolated-render";
	const port = 41321;
	let status = "running";
	const engines: { running: boolean }[] = [];
	const spawn = async () => {
		const engine = { running: true };
		engines.push(engine);
		return {
			port,
			onExit: vi.fn(),
			status: async () => engine,
			async stop() {
				if (!engine.running) throw new Error("Engine already stopped");
				engine.running = false;
			},
		};
	};
	const calls: string[] = [];
	const jobs: string[] = [];
	const uploadInput = async (id: string) => {
		jobs.push(id);
		return { ok: true, body: { id: jobId, status } };
	};
	const invocation = { invocationId: "compose-1", uploadInput } as unknown as PluginMediaProviderHandlerContext;
	const files = new Map<string, string>();
	const removed: string[] = [];
	const published: unknown[] = [];
	let provider: PluginMediaProviderRegistration;
	let render: PluginAgentToolRegistration | undefined;
	const ctx = {
		command: {
			run: async (_file: string, [flag]: string[]) => ({
				exitCode: 0,
				stdout: flag === "-p" ? "/isolated" : JSON.stringify({ hash: engineFilesHash(), server: true }),
			}),
			spawn,
		},
		network: {
			request: async ({ method, url }: { method?: string; url: string }) => {
				if (url.endsWith("/health")) return { ok: true, body: { ok: true } };
				calls.push(`${method} ${url}`);
				if (method === "DELETE") status = "cancelled";
				return { ok: true, body: { id: jobId, status } };
			},
		},
		ui: { registerActivityTab: vi.fn() },
		i18n: { t: (key: string) => key },
		agent: { registerTool: (tool: PluginAgentToolRegistration) => { render = tool; } },
		fs: {
			stat: async () => ({ size: 1 }),
			writeFile: async (path: string, content: string) => files.set(path, content),
			delete: async (path: string) => { removed.push(path); files.delete(path); },
		},
		artifacts: { persist: async (artifact: unknown) => published.push(artifact) },
		media: {
			registerProvider: (registration: PluginMediaProviderRegistration) => { provider = registration; },
			listProviders: async () => [{ id: `remotion-renderer:${provider.id}` }],
			submit: async ({ operation, inputs, output }: PluginMediaComposeRequest) => {
				const [{ id, kind, mimeType, source }] = inputs;
				if (!id || source.type !== "workspace-file" || !files.has(source.path)) throw new Error("Missing render document");
				return provider.submit({ operation, inputs: [{ id, kind, mimeType }], output }, invocation);
			},
		},
		jobs: {
			// 宿主收到用户停止请求后，等待端以原任务的查询结果为准。
			wait: async (job: PluginMediaProviderJob) => {
				expect(job).toEqual({ id: jobId, status: "running" });
				expect(await provider.cancelJob?.(job.id, invocation)).toEqual({ id: jobId, status: "cancelled" });
				return provider.getJob?.(job.id, invocation);
			},
		},
	} as unknown as PluginContext;
	await plugin.activate(ctx);
	try {
		if (render?.name !== "render_remotion_video") throw new Error("Missing render tool");
		const result = await render.handler({
			session: { id: "isolated", cwd: "/project" }, host: { fs: ctx.fs }, trigger: { input: { compositionId: "Intro" } },
		} as Parameters<typeof render.handler>[0]);
		expect(result).toMatchObject({ ok: false, error: "Rendering was cancelled." });
		expect(jobs).toHaveLength(1);
		expect(calls).toEqual([`DELETE http://127.0.0.1:${port}/jobs/${jobId}`, `GET http://127.0.0.1:${port}/jobs/${jobId}`]);
		expect(published).toEqual([]);
		const jobPath = `/project/.tengen/remotion/jobs/${jobs[0]}`;
		expect(removed).toEqual([`${jobPath}.json`, `${jobPath}.mp4`]);
		expect(files.size).toBe(0);
		expect(engines).toEqual([{ running: true }]);
	} finally {
		await plugin.deactivate?.();
	}
	await plugin.deactivate?.();
	expect(engines).toEqual([{ running: false }]);
});
