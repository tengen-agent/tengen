import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SshConnection, type SshHost } from "@tengen/ssh-transport";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createDesktopCodingAgentSessionExecutionEnvironment } from "./coding-agent-tool-environment.js";
import { resolveDesktopSessionReadOnlyRoots } from "./result-artifact-runtime.js";
import * as connections from "./ssh-connection-resolver.js";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function fixture(confirmLocalRead?: (path: string, signal: AbortSignal) => Promise<boolean>) {
	const home = await mkdtemp(join(import.meta.dirname, ".remote-local-"));
	onTestFinished(() => rm(home, { recursive: true, force: true }));
	vi.stubEnv("TENGEN_HOME", home);
	const agentDir = join(home, "agent");
	let current = "one";
	const remote: string[] = [];
	const host: SshHost = { id: "test", label: "test", target: "test", source: "manual" };
	const connection = new SshConnection(host, {
		runner: {
			async run({ argv }) {
				remote.push(argv.at(-1) ?? "");
				return { exitCode: 0, stdout: Buffer.from("remote"), stderr: "", aborted: false };
			},
		},
	});
	vi.spyOn(connections, "resolveDesktopSshConnection").mockReturnValue(connection);
	const pluginSkills: string[] = [];
	const context = {
		readPluginSkillRoots: () => pluginSkills,
		cwd: "ssh://test/srv/project",
		agentDir,
		scenario: "project" as const,
		sessionId: current,
		readSessionId: () => current,
		confirmLocalRead,
	};
	const env = await createDesktopCodingAgentSessionExecutionEnvironment(context);
	onTestFinished(() => env.dispose());
	const tool = env.registrations.find(({ tool }) => tool.name === "read")?.tool;
	if (!tool) throw new Error("Missing read tool");
	const read = async (path: string, signal = new AbortController().signal) => {
		const result = await tool.execute({
			sessionId: current,
			turnId: "turn",
			toolCallId: "read",
			input: { path },
			signal,
		});
		return result.content[0];
	};
	async function local(path: string) {
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, "local");
		return path;
	}
	return {
		home,
		agentDir,
		pluginSkills,
		local,
		read,
		remote,
		continueAs: (id: string) => {
			current = id;
		},
	};
}

const denied = { details: { code: "read_permission_denied", retryable: false } };

it("远程会话旧本机引用单次批准，重复请求须重新询问，拒绝不转发", async () => {
	const prompts: string[] = [];
	const { home, read, local, remote } = await fixture(async (path) => {
		prompts.push(path);
		return prompts.length === 1;
	});
	const path = await local(join(home, "image-cache", "draft", "legacy.txt"));
	expect(await read(path)).toMatchObject({ text: "1:local" });
	await expect(read(path)).rejects.toMatchObject(denied);
	expect(prompts).toEqual([path, path]);
	expect(remote).toEqual([]);
	expect(await read("main.ts")).toMatchObject({ text: "1:remote" });
	expect(remote).toHaveLength(1);
});

it("只自动读取当前会话附件、产物和技能；无交互端不批准旧引用", async () => {
	const { home, agentDir, read, local, remote, continueAs } = await fixture();
	const owned = await local(join(resolveDesktopSessionReadOnlyRoots(agentDir, "one")[0], "result.json"));
	const image = await local(join(home, "image-cache", "one", "attachment.txt"));
	const skill = await local(join(home, "skills", "sample", "guide.md"));
	for (const path of [owned, image, skill]) expect(await read(path)).toMatchObject({ text: "1:local" });
	continueAs("two");
	await expect(read(owned)).rejects.toMatchObject(denied);
	await expect(read(image)).rejects.toMatchObject(denied);
	expect(remote).toEqual([]);
});

it.each(["cancel", "continue"])("等待本机确认期间 %s 后不交付迟到的允许", async (change) => {
	const controller = new AbortController();
	const { home, local, read, remote, continueAs } = await fixture(async () => {
		if (change === "cancel") controller.abort();
		else continueAs("two");
		return true;
	});
	const path = await local(join(home, "image-cache", "draft", "legacy.txt"));
	const result = read(path, controller.signal);
	if (change === "cancel") await expect(result).rejects.toThrow("Operation aborted");
	else await expect(result).rejects.toMatchObject(denied);
	expect(remote).toEqual([]);
});

it("只允许已授权插件的技能资料，撤销后不再读取", async () => {
	const { home, local, read, remote, pluginSkills } = await fixture();
	const plugin = join(home, "plugins", "example");
	const root = join(plugin, "skills");
	const guide = await local(join(root, "guide.md"));
	const other = await local(join(plugin, "settings.json"));
	pluginSkills.push(root);
	expect(await read(guide)).toMatchObject({ text: "1:local" });
	await expect(read(other)).rejects.toMatchObject(denied);
	pluginSkills.pop();
	await expect(read(guide)).rejects.toMatchObject(denied);
	expect(remote).toEqual([]);
});

it("敏感资料与其他会话产物不可询问；批准期间被替换的旧引用不得交付", async () => {
	const prompts: string[] = [];
	const { home, agentDir, read, local, remote } = await fixture(async (path) => {
		prompts.push(path);
		await rename(path, `${path}.old`);
		await writeFile(path, "changed");
		return true;
	});
	const other = await local(join(resolveDesktopSessionReadOnlyRoots(agentDir, "two")[0], "result.json"));
	const sensitive = await local(join(agentDir, "auth.json"));
	const legacy = await local(join(home, "pasted-text", "draft", "pasted-id.txt"));
	for (const path of [other, sensitive, join(agentDir, "missing"), legacy])
		await expect(read(path)).rejects.toMatchObject(denied);
	expect(prompts).toEqual([legacy]);
	expect(remote).toEqual([]);
});
