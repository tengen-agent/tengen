import * as fs from "node:fs/promises";
import { join } from "node:path";
import { CapabilityAccessController, CapabilityHub } from "@tengen/capability-runtime";
import { type SshMutationTarget, SshRemoteCommandError } from "@tengen/ssh-transport";
import { CAPABILITY_ERROR_CODES } from "@tengen-agent/capability-sdk";
import { expect, it, onTestFinished, vi } from "vitest";
import { ArtifactStore } from "../artifacts/artifact-store.js";
import { getBrowserAutomationService } from "../browser-automation/index.js";
import { allowProjectRoot } from "../filesystem/filesystem-service.js";
import { JobManager } from "../jobs/job-manager.js";
import { registerDesktopFoundationProviders } from "./foundation-providers.js";
import { PLUGIN_CAPABILITY_PERMISSIONS, PluginCapabilityAdapter } from "./integrations/plugin/index.js";

vi.mock("electron", () => ({ app: { isPackaged: false }, net: {} }));
vi.mock("../browser-automation/index.js", () => ({ getBrowserAutomationService: () => ({ closeAll: vi.fn() }) }));
const remote = vi.hoisted(() => ({
	probes: 0,
	files: new Map<string, Buffer>(),
	connected: true,
	replaced: false,
	redirect: false,
}));
vi.mock("../ssh/ssh-runtime.js", () => ({
	getSshConnection: () => ({
		async captureMutationTarget(path: string) {
			remote.probes++;
			return { path, target: remote.redirect ? "/private/file" : path, exists: remote.files.has(path) };
		},
		async streamFile(path: string, signal: AbortSignal, consume: (chunk: Buffer) => void) {
			signal.throwIfAborted();
			const bytes = remote.files.get(path);
			if (!bytes) throw new Error("missing");
			consume(bytes);
		},
		async commitMutation(
			original: SshMutationTarget,
			bytes: Buffer,
			revision: string | null,
			signal: AbortSignal,
			check: () => void,
		) {
			check();
			signal.throwIfAborted();
			if (!remote.connected) throw new Error("disconnected");
			if (original.exists) expect(revision).toMatch(/^[a-f0-9]{64}$/);
			else expect(revision).toBeNull();
			if (remote.replaced) throw new SshRemoteCommandError("conflict", "build-01", 73, "ECONFLICT");
			remote.files.set(original.target, bytes);
		},
	}),
}));

// 在项目根 realpath 已返回、权限检查即将完成时模拟外部写者，不依赖计时。
let onResolved: ((path: string) => Promise<void>) | undefined;
vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof fs>();
	return {
		...real,
		async realpath(path: string) {
			const resolved = await real.realpath(path);
			await onResolved?.(path);
			return resolved;
		},
	};
});

async function setup() {
	const root = await fs.mkdtemp(join(import.meta.dirname, ".plugin-write-"));
	onTestFinished(async () => {
		onResolved = undefined;
		await fs.rm(root, { recursive: true, force: true });
	});
	const project = join(root, "project");
	await fs.mkdir(project);
	allowProjectRoot(project);
	const hub = new CapabilityHub();
	const artifacts = new ArtifactStore({ root: join(root, "artifacts") });
	const jobs = new JobManager();
	const providers = registerDesktopFoundationProviders(hub.foundation, artifacts, jobs, getBrowserAutomationService());
	const adapter = new PluginCapabilityAdapter(new CapabilityAccessController(hub), {
		isOfficialPlugin: () => false,
		resolvePermissions: (pluginId) => (pluginId === "writer" ? [PLUGIN_CAPABILITY_PERMISSIONS.FILESYSTEM_WRITE] : []),
	});
	onTestFinished(() => {
		adapter.dispose();
		providers.dispose();
		jobs.dispose();
		artifacts.dispose();
	});
	return { adapter, session: adapter.openSession("writer"), root, project };
}

it("插件仅持有 fs.write 也能新建、覆盖和清空项目文件，不向调用者交付原始内容", async () => {
	const { adapter, session, project } = await setup();
	const file = join(project, "sub", "data.bin");
	expect(() => adapter.writeFile(adapter.openSession("other"), file, "denied")).toThrowError(
		expect.objectContaining({ code: CAPABILITY_ERROR_CODES.ACCESS_DENIED }),
	);
	expect(await fs.readdir(project)).toEqual([]);
	await expect(adapter.writeFile(session, file, "内容")).resolves.toBeUndefined();
	expect(await fs.readFile(file, "utf8")).toBe("内容");
	const bytes = Buffer.from([0, 255, 128]);
	await adapter.writeFile(session, file, bytes.toString("base64"), "base64");
	expect(await fs.readFile(file)).toEqual(bytes);
	await adapter.writeFile(session, file, "");
	expect(await fs.readFile(file, "utf8")).toBe("");
});

it("原路径越界和项目内链接跳出均不允许创建", async () => {
	const { adapter, session, project, root } = await setup();
	const external = join(root, "external");
	await fs.mkdir(external);
	const link = join(project, "alias");
	await fs.symlink(external, link, process.platform === "win32" ? "junction" : "dir");
	for (const directory of [external, link]) {
		await expect(adapter.writeFile(session, join(directory, "nested", "file"), "denied")).rejects.toThrow();
	}
	expect(await fs.readdir(external)).toEqual([]);
});

it("校验项目根期间同名同内容文件被替换时返回冲突且不覆盖", async () => {
	const { adapter, session, project } = await setup();
	const file = join(project, "file.txt");
	await fs.writeFile(file, "original");
	onResolved = async (path) => {
		if (path !== project) return;
		onResolved = undefined;
		await fs.rename(file, `${file}.original`);
		await fs.writeFile(file, "original");
	};
	await expect(adapter.writeFile(session, file, "overwrite")).rejects.toMatchObject({
		code: CAPABILITY_ERROR_CODES.CONFLICT,
	});
	expect(await fs.readFile(file, "utf8")).toBe("original");
	expect(await fs.readFile(`${file}.original`, "utf8")).toBe("original");
});

it("关闭插件能力会话会取消在途写入而非仅丢弃结果", async () => {
	const { adapter, session, project } = await setup();
	const pending = adapter.writeFile(session, join(project, "new", "file.txt"), "never");
	adapter.closeSession(session);
	await expect(pending).rejects.toMatchObject({ code: CAPABILITY_ERROR_CODES.ABORTED });
	expect(await fs.readdir(project)).toEqual([]);
});

it("远端仅按已登记主机和目录写入，连接错误不回退本机", async () => {
	const { adapter, session } = await setup();
	const uri = "ssh://build-01/srv/project";
	allowProjectRoot(uri);
	await expect(adapter.writeFile(session, "ssh://other/srv/project/file.txt", "denied")).rejects.toThrow();
	expect(remote.probes).toBe(0);
	await adapter.writeFile(session, `${uri}/file.txt`, "remote");
	remote.replaced = true;
	await expect(adapter.writeFile(session, `${uri}/file.txt`, "stale")).rejects.toMatchObject({
		code: CAPABILITY_ERROR_CODES.CONFLICT,
	});
	remote.replaced = false;
	remote.redirect = true;
	await expect(adapter.writeFile(session, `${uri}/file.txt`, "escape")).rejects.toThrow();
	remote.redirect = false;
	remote.connected = false;
	await expect(adapter.writeFile(session, `${uri}/file.txt`, "overwrite")).rejects.toMatchObject({
		cause: { message: "disconnected" },
	});
	expect([...remote.files]).toEqual([["/srv/project/file.txt", Buffer.from("remote")]]);
});
