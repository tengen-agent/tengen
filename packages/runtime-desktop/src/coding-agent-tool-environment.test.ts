import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { createDesktopCodingAgentToolEnvironment } from "./coding-agent-tool-environment.js";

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
