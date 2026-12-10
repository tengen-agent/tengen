import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RuntimeToolResult } from "@tengen/runtime-core/kernel";
import {
	createLoopbackSshConnection,
	createLoopbackTempDir,
	toLoopbackRemotePath,
} from "@tengen/ssh-transport/testing";
import { describe, expect, it } from "vitest";
import { createSshCodingToolEnvironment } from "./ssh-tool-environment.js";

function createProject(): string {
	const root = createLoopbackTempDir("tengen-remote-project-");
	mkdirSync(join(root, "src/it's here"), { recursive: true });
	writeFileSync(join(root, "src/server.ts"), "const port = 3000;\nexport const cost = '$HOME';\n");
	writeFileSync(join(root, "src/it's here/notes.md"), "port forwarding\n");
	writeFileSync(join(root, "README.md"), "# demo\n");
	return toLoopbackRemotePath(root);
}

function createTools(remoteCwd: string) {
	const environment = createSshCodingToolEnvironment({
		connection: createLoopbackSshConnection(),
		remoteCwd,
		editPathPolicy: { getRejectionReason: () => undefined },
		writePathPolicy: { getRejectionReason: () => undefined },
	});
	return async (name: string, input: Record<string, unknown>): Promise<string> => {
		const tool = environment.registrations.find((item) => item.tool.name === name)?.tool;
		if (!tool) throw new Error(`tool not registered: ${name}`);
		const result: RuntimeToolResult = await tool.execute({
			sessionId: "s",
			turnId: "t",
			toolCallId: "c",
			input,
			signal: new AbortController().signal,
		} as never);
		return result.content.map((item) => (item.type === "text" ? item.text : "")).join("");
	};
}

describe("远程项目里的搜索工具（经回环 SSH 跑在真实 shell 上）", () => {
	// Windows 回环经 MSYS2 sh.exe 调本机原生 rg.exe 时，MSYS2 会把 /c/... 路径转换回
	// C:/...，导致 POSIX relative() 无法还原相对路径；真实 SSH 远端为 POSIX 宿主，
	// 这两条断言在 Linux/macOS CI 中运行。
	const posixLoopbackIt = it.runIf(process.platform !== "win32");

	posixLoopbackIt("grep 搜的是远端项目，命中带可用于 edit 的行号", async () => {
		const run = createTools(createProject());
		const output = await run("grep", { pattern: "port" });
		expect(output).toMatch(/^src\/server\.ts:1: const port = 3000;$/m);
		expect(output).toContain("src/it's here/notes.md:1:");
	});

	it("搜索模式里的 shell 元字符按字面量到达 ripgrep，不会被远端 shell 展开", async () => {
		const run = createTools(createProject());
		const output = await run("grep", { pattern: "'$HOME'", literal: true });
		expect(output).toContain("src/server.ts:2:");
	});

	posixLoopbackIt("glob、find 与 dir_tree 列出的是远端的文件", async () => {
		const run = createTools(createProject());
		expect((await run("glob", { pattern: "**/*.ts" })).trim()).toBe("src/server.ts");
		expect(await run("find", { pattern: "*.md" })).toContain("README.md");
		const tree = await run("dir_tree", {});
		expect(tree).toContain("src");
		expect(tree).toContain("server.ts");
	});

	it("路径不存在时照常报找不到，而不是静默给出空结果", async () => {
		const run = createTools(createProject());
		await expect(run("grep", { pattern: "x", path: "missing" })).rejects.toThrow(/Path not found/);
	});
});
