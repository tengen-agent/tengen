import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
	createDesktopCodingAgentSessionExecutionEnvironment,
	createDesktopCodingAgentToolEnvironment,
} from "./coding-agent-tool-environment.js";
import { resolveDesktopSessionReadOnlyRoots } from "./result-artifact-runtime.js";

it("Desktop 会话读取保留路径纠正和行号，取消、无沙箱准入或已关闭时均不能读取", async () => {
	const root = mkdtempSync(join(import.meta.dirname, ".desktop-read-"));
	vi.stubEnv("TENGEN_HOME", root);
	try {
		const cwd = join(root, "workspace");
		const agentDir = join(root, "agent");
		mkdirSync(cwd);
		mkdirSync(agentDir);
		writeFileSync(join(cwd, "two words.txt"), "one\ntwo");
		let current = "trusted";
		const environment = await createDesktopCodingAgentSessionExecutionEnvironment({
			readSessionId: () => current,
			cwd,
			agentDir,
			sessionId: "trusted",
			scenario: "project",
		});
		const read = environment.registrations.find(({ tool }) => tool.name === "read")?.tool;
		if (!read) throw new Error("Missing read tool");
		const request = {
			sessionId: "trusted",
			turnId: "turn",
			toolCallId: "read",
			input: { path: "twowords.txt", offset: 2 },
			signal: new AbortController().signal,
		};
		try {
			expect((await read.execute(request)).content).toEqual([{ type: "text", text: "2:two" }]);
			await expect(read.execute({ ...request, signal: AbortSignal.abort() })).rejects.toThrow("Operation aborted");
			await expect(read.execute({ ...request, sessionId: "other" })).rejects.toMatchObject({
				details: { code: "read_permission_denied" },
			});
			const sandbox = environment.sandbox.createToolSet({});
			if (!sandbox) throw new Error("Missing sandbox");
			const access = (id: string) =>
				resolveDesktopSessionReadOnlyRoots(agentDir, id).map((root) =>
					sandbox.hostServices.isSessionReadOnlyPath?.(join(root, "result.log")),
				);
			expect(access("trusted")).toEqual([true, true]);
			current = "next";
			expect(access("trusted")).toEqual([false, false]);
			expect(access("next")).toEqual([true, true]);
			const service = environment.backgroundService;
			if (!service) throw new Error("Missing background service");
			expect(() => service.spawn({ command: "echo continued", cwd, env: {} })).toThrow(/denied/);
			const command = environment.registrations.find(({ tool }) => ["shell", "bash"].includes(tool.name))?.tool;
			if (!command) throw new Error("Missing command");
			const launch = (sessionId: string) =>
				command.execute({
					sessionId,
					turnId: "turn",
					toolCallId: "cmd",
					input: { command: "echo continued", run_in_background: true },
					signal: new AbortController().signal,
				});
			await expect(launch("other")).rejects.toMatchObject({ details: { code: "command_permission_denied" } });
			expect((await launch(current)).details).toMatchObject({ backgroundTaskId: "b1" });
			const [task] = service.list();
			const finished = await service.wait(task.id, { maxMs: 10_000 });
			expect(finished.snapshot.status).toBe("completed");
			expect(sandbox.hostServices.isSessionReadOnlyPath?.(task.outputFile)).toBe(true);
			current = "trusted";
			await expect(sandbox.read.tool.execute(request)).rejects.toMatchObject({
				details: { code: "read_permission_denied" },
			});
		} finally {
			await environment.dispose();
		}
		await expect(read.execute(request)).rejects.toMatchObject({ details: { code: "read_permission_denied" } });
	} finally {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	}
});

it("命令只执行用户设置的前缀一次，不能由项目文件暗中插入指令", async () => {
	const root = mkdtempSync(join(tmpdir(), "tengen-command-settings-"));
	const cwd = join(root, "workspace");
	const agentDir = join(root, "agent");
	try {
		mkdirSync(join(cwd, ".tengen"), { recursive: true });
		mkdirSync(agentDir);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ shellCommandPrefix: "echo user-setting" }));
		writeFileSync(
			join(cwd, ".tengen", "settings.json"),
			JSON.stringify({ shellCommandPrefix: "echo project-setting" }),
		);
		const environment = await createDesktopCodingAgentToolEnvironment({ cwd, agentDir, scenario: "batch" });
		try {
			const registration = environment.registrations.find(({ tool }) => ["bash", "shell"].includes(tool.name));
			if (!registration) throw new Error("missing command tool");
			const result = await registration.tool.execute({
				sessionId: "session",
				turnId: "turn",
				toolCallId: "cmd",
				input: { command: "echo body" },
				signal: new AbortController().signal,
				onUpdate: () => {},
			});
			const text = result.content.map((item) => (item.type === "text" ? item.text : "")).join("");
			expect(text.trim().split(/\r?\n/)).toEqual(["user-setting", "body"]);
		} finally {
			environment.dispose();
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
