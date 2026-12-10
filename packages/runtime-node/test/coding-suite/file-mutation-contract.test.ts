import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CodingToolFileMutation } from "@tengen/runtime-tools";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEditTool, createWriteTool } from "../../src/coding/index.js";

const permissivePathPolicy = { getRejectionReason: () => undefined };

function toolRequest<T>(input: T) {
	return {
		sessionId: "session-1",
		turnId: "turn-1",
		toolCallId: "call-1",
		input,
		signal: new AbortController().signal,
	};
}

describe("edit and write file-mutation observer contract", () => {
	let workspace: string;
	let outside: string;

	beforeEach(() => {
		workspace = mkdtempSync(join(tmpdir(), "tengen-mut-ws-"));
		outside = mkdtempSync(join(tmpdir(), "tengen-mut-out-"));
	});

	afterEach(() => {
		rmSync(workspace, { recursive: true, force: true });
		rmSync(outside, { recursive: true, force: true });
	});

	it("emits added then modified mutations for write with accurate before/after bytes", async () => {
		const mutations: CodingToolFileMutation[] = [];
		const writeTool = createWriteTool(workspace, {
			pathPolicy: permissivePathPolicy,
			onFileMutated: (m) => {
				mutations.push(m);
			},
		});

		await writeTool.execute(toolRequest({ path: "src/app.ts", content: "const a = 1;\n" }));
		await writeTool.execute(toolRequest({ path: "src/app.ts", content: "const a = 2;\n" }));

		expect(mutations).toHaveLength(2);
		expect(mutations[0]).toMatchObject({
			toolName: "write",
			relativePath: "src/app.ts",
			operation: "added",
			beforeBytes: null,
			binary: false,
			oversized: false,
		});
		expect(Buffer.from(mutations[0].afterBytes!).toString("utf-8")).toBe("const a = 1;\n");

		expect(mutations[1]).toMatchObject({
			toolName: "write",
			relativePath: "src/app.ts",
			operation: "modified",
			binary: false,
			oversized: false,
		});
		expect(Buffer.from(mutations[1].beforeBytes!).toString("utf-8")).toBe("const a = 1;\n");
		expect(Buffer.from(mutations[1].afterBytes!).toString("utf-8")).toBe("const a = 2;\n");
	});

	it("emits modified mutation for both exact-text and block edit modes", async () => {
		writeFileSync(join(workspace, "a.ts"), "line1\nline2\nline3\n");
		const mutations: CodingToolFileMutation[] = [];
		const editTool = createEditTool(workspace, {
			pathPolicy: permissivePathPolicy,
			onFileMutated: (m) => {
				mutations.push(m);
			},
		});

		await editTool.execute(toolRequest({ path: "a.ts", oldText: "line2", newText: "LINE_TWO" }));
		await editTool.execute(
			toolRequest({
				path: "a.ts",
				edits: [{ oldText: "line3", newText: "LINE_THREE" }],
			}),
		);

		expect(mutations).toHaveLength(2);
		expect(mutations[0]).toMatchObject({ toolName: "edit", relativePath: "a.ts", operation: "modified" });
		expect(Buffer.from(mutations[0].beforeBytes!).toString("utf-8")).toBe("line1\nline2\nline3\n");
		expect(Buffer.from(mutations[0].afterBytes!).toString("utf-8")).toBe("line1\nLINE_TWO\nline3\n");

		expect(mutations[1]).toMatchObject({ toolName: "edit", relativePath: "a.ts", operation: "modified" });
		expect(Buffer.from(mutations[1].beforeBytes!).toString("utf-8")).toBe("line1\nLINE_TWO\nline3\n");
		expect(Buffer.from(mutations[1].afterBytes!).toString("utf-8")).toBe("line1\nLINE_TWO\nLINE_THREE\n");
	});

	it("marks paths outside cwd with relativePath = null and isolates observer errors", async () => {
		const targetOutside = join(outside, "note.txt");
		const mutations: CodingToolFileMutation[] = [];
		const writeTool = createWriteTool(workspace, {
			pathPolicy: permissivePathPolicy,
			onFileMutated: (m) => {
				mutations.push(m);
				throw new Error("observer boom");
			},
		});

		const result = await writeTool.execute(toolRequest({ path: targetOutside, content: "hello\n" }));
		const first = result.content[0];
		expect(first.type === "text" ? first.text : "").toContain("Successfully wrote");
		expect(readFileSync(targetOutside, "utf-8")).toBe("hello\n");
		expect(mutations).toHaveLength(1);
		expect(mutations[0].relativePath).toBeNull();
	});

	it("does not emit mutation when edit or write is rejected or fails", async () => {
		const mutations: CodingToolFileMutation[] = [];
		const rejectingPolicy = { getRejectionReason: () => "blocked" };
		const writeTool = createWriteTool(workspace, {
			pathPolicy: rejectingPolicy,
			onFileMutated: (m) => {
				mutations.push(m);
			},
		});
		const editTool = createEditTool(workspace, {
			pathPolicy: permissivePathPolicy,
			onFileMutated: (m) => {
				mutations.push(m);
			},
		});

		await writeTool.execute(toolRequest({ path: "denied.ts", content: "x" }));
		await expect(editTool.execute(toolRequest({ path: "missing.ts", oldText: "a", newText: "b" }))).rejects.toThrow(
			/File not found/,
		);
		expect(mutations).toHaveLength(0);
	});
});
