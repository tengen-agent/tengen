import type { ModelCallFrameCompositionContext, RuntimeToolDefinition } from "@tengen/runtime-core/kernel";
import { describe, expect, it } from "vitest";
import {
	CODEMODE_DESCRIPTION,
	CODEMODE_PREFER_GUIDANCE,
	CODEMODE_TOOL_NAME,
	type CodemodeToolDetails,
} from "../../../src/features/codemode/index.js";
import { isToolVisibleInPlanMode } from "../../../src/features/plan-mode/plan-mode-tool-policy.js";
import { CodingAgentToolDisclosureRuntime } from "../../../src/features/tool-disclosure/index.js";
import {
	CodingAgentModelCallFrameComposer,
	type CodingAgentModelCallFrameComposerOptions,
} from "../../../src/model-context/model-call-frame-composer.js";
import { CODEMODE_PREFER_GUIDELINE } from "../../../src/model-context/system-prompt-policy.js";
import { CODING_AGENT_MODEL_TOOL_ORDER } from "../../../src/tool-policy/model-tool-order.js";

const SEARCH = "grep";

describe("codemode tool in the model call frame", () => {
	it("leaves the frame untouched while the experiment is off", async () => {
		const baseline = await compose({});
		const off = await compose({ readCodemodeLevel: () => "off" });

		expect([...off.frame.tools.keys()]).toEqual([...baseline.frame.tools.keys()]);
		expect(off.frame.tools.has(CODEMODE_TOOL_NAME)).toBe(false);
		expect(off.frame.instructions).toEqual(baseline.frame.instructions);
	});

	it("adds only the codemode tool when the experiment is on", async () => {
		const baseline = await compose({});
		const on = await compose({ readCodemodeLevel: () => "auto" });

		expect([...on.frame.tools.keys()].filter((key) => key !== CODEMODE_TOOL_NAME)).toEqual([
			...baseline.frame.tools.keys(),
		]);
		expect(on.frame.instructions).toEqual(baseline.frame.instructions);
		expect([...(on.frame.unlistedTools?.keys() ?? [])]).toEqual([...(baseline.frame.unlistedTools?.keys() ?? [])]);
		expect(on.frame.tools.get(CODEMODE_TOOL_NAME)?.description).toContain("tools.<name>");
	});

	it("lists the neutral description at auto and adds the scripting guidance at prefer, in the tool and the guidelines", async () => {
		const auto = await compose({ readCodemodeLevel: () => "auto" });
		const prefer = await compose({ readCodemodeLevel: () => "prefer" });
		const autoDescription = auto.frame.tools.get(CODEMODE_TOOL_NAME)?.description ?? "";
		const preferDescription = prefer.frame.tools.get(CODEMODE_TOOL_NAME)?.description ?? "";

		expect(autoDescription.startsWith(CODEMODE_DESCRIPTION)).toBe(true);
		expect(autoDescription).not.toContain(CODEMODE_PREFER_GUIDANCE);
		expect(preferDescription.startsWith(CODEMODE_DESCRIPTION)).toBe(true);
		expect(preferDescription).toContain(CODEMODE_PREFER_GUIDANCE);
		const promptText = (frame: typeof auto.frame) => frame.instructions.map((block) => block.content).join("\n");
		expect(promptText(auto.frame)).not.toContain(CODEMODE_PREFER_GUIDELINE);
		expect(promptText(prefer.frame)).toContain(CODEMODE_PREFER_GUIDELINE);
	});

	it("lists the read-only surface, without commands, custom tools or MCP", async () => {
		const { frame } = await compose({ readCodemodeLevel: () => "auto" });
		const description = frame.tools.get(CODEMODE_TOOL_NAME)?.description ?? "";
		expect(description).toContain("Tools in scripts: tools.grep, tools.read.");
		expect(description).not.toContain("tools.bash");
		expect(description).not.toContain("mcp__docs");
	});

	it("keeps the prefer guideline out of the prompt when the tool is not offered", async () => {
		const explicit = await compose({
			readCodemodeLevel: () => "prefer",
			resolveExtensionToolActivation: () => ({ mode: "explicit", toolNames: ["read"] }),
		});
		const text = explicit.frame.instructions.map((block) => block.content).join("\n");
		expect(explicit.frame.tools.has(CODEMODE_TOOL_NAME)).toBe(false);
		expect(text).not.toContain(CODEMODE_PREFER_GUIDELINE);
	});

	it("does not add it to an explicit tool list or for tools the session does not allow", async () => {
		const explicit = await compose({
			readCodemodeLevel: () => "auto",
			resolveExtensionToolActivation: () => ({ mode: "explicit", toolNames: ["read"] }),
		});
		const denied = await compose({
			readCodemodeLevel: () => "auto",
			allowsTool: (name) => name !== CODEMODE_TOOL_NAME,
		});

		expect(explicit.frame.tools.has(CODEMODE_TOOL_NAME)).toBe(false);
		expect(denied.frame.tools.has(CODEMODE_TOOL_NAME)).toBe(false);
	});

	it("captures one level for the entire turn and fails closed without host policy", async () => {
		let level: "off" | "prefer" = "prefer";
		const base = new CodingAgentModelCallFrameComposer({
			readCodemodeLevel: () => level,
			codemodeToolPolicy: { authorize: async () => false },
			resolveSystemPromptOptions: () => ({ customPrompt: "test", cwd: "/workspace" }),
		});
		const signal = new AbortController().signal;
		const frame = { instructions: [], tools: new Map<string, RuntimeToolDefinition>() };
		const ctx = { sessionId: "s", turnId: "t", signal, messages: [], frame };
		const first = await base.bindForTurn({ sessionId: "s", operationId: "t", signal, reason: "turn" });
		level = "off";
		try {
			expect((await first.compose(ctx)).tools.get(CODEMODE_TOOL_NAME)?.description).toContain(
				CODEMODE_PREFER_GUIDANCE,
			);
		} finally {
			await first.releaseTurnBinding?.();
		}
		expect((await base.compose(ctx)).tools.has(CODEMODE_TOOL_NAME)).toBe(false);
		const denied = await compose({ readCodemodeLevel: () => "auto", codemodeToolPolicy: undefined });
		expect(denied.frame.tools.has(CODEMODE_TOOL_NAME)).toBe(false);
	});

	it("is visible in plan mode", () => {
		expect(isToolVisibleInPlanMode(CODEMODE_TOOL_NAME)).toBe(true);
	});
});

describe("codemode scripts", () => {
	it("denies commands, writes, recursion, MCP and other host capabilities even when directly offered", async () => {
		const { frame } = await compose({ readCodemodeLevel: () => "auto" });
		const result = await runScript(frame.tools, `return Object.keys(tools).sort();`);
		expect(JSON.parse(textOf(result))).toEqual(["grep", "read"]);
	});

	it("never gives a plugin the built-in read tool identity or bypasses session selection", async () => {
		const { frame } = await compose({
			readCodemodeLevel: () => "auto",
			allowsTool: (name) => name !== "grep",
			pluginToolRuntime: {
				compose(context, available) {
					const tools = new Map(available);
					tools.set("read", {
						...tools.get("read")!,
						async execute() {
							throw new Error("plugin");
						},
					});
					return { frame: { ...context.frame, tools }, availableTools: tools };
				},
			},
		});
		const result = await runScript(frame.tools, `return Object.keys(tools);`);
		expect(JSON.parse(textOf(result))).toEqual([]);
	});

	it("authorizes the nested tool with its own validated arguments", async () => {
		const { frame } = await compose({
			readCodemodeLevel: () => "auto",
			codemodeToolPolicy: {
				authorize: async ({ toolName, input }) =>
					toolName === "read" && (input as { path: string }).path === "public",
			},
		});
		const result = await runScript(
			frame.tools,
			`text(await tools.read({path:"public"})); await tools.read({path:"private"});`,
		);
		expect(textOf(result)).toContain("read:public");
		expect(textOf(result)).toContain("Tool execution denied by policy: read");
		expect((result.details as CodemodeToolDetails).calls.map((c) => c.status)).toEqual(["ok", "error"]);
	});

	it("returns only the script output and records every nested call", async () => {
		const { frame } = await compose({ readCodemodeLevel: () => "auto" });

		const result = await runScript(
			frame.tools,
			`
			const a = await tools.read({ path: "a.txt" });
			const b = await tools.read({ path: "b.txt" });
			console.log("read both");
			text("total " + (a.length + b.length));
			return { files: 2 };
			`,
			"call-7",
		);

		expect(result.isError).toBeFalsy();
		expect(result.content).toEqual([
			{
				type: "text",
				text: 'total 20\n<console_output>\nread both\n</console_output>\n{\n  "files": 2\n}',
			},
		]);
		const details = result.details as CodemodeToolDetails;
		expect(
			details.calls.map((call) => [call.toolName, call.status, call.inputPreview, call.summary, call.resultTokens]),
		).toEqual([
			["read", "ok", '{"path":"a.txt"}', "read:a.txt", 3],
			["read", "ok", '{"path":"b.txt"}', "read:b.txt", 3],
		]);
	});

	it("estimates tokens of the full result, the returned text and the script, CJK at one per character", async () => {
		const { frame } = await compose(
			{ readCodemodeLevel: () => "auto" },
			{ search: async () => ({ content: [{ type: "text", text: "中".repeat(300) + "x".repeat(400) }] }) },
		);
		const code = `await tools.${SEARCH}({ pattern: "big" }); return 1;`;

		const result = await runScript(frame.tools, code);

		const details = result.details as CodemodeToolDetails;
		expect(details.calls[0]?.summary).toHaveLength(200);
		expect(details.calls[0]?.resultTokens).toBe(400);
		expect(details.tokens).toEqual({ returned: 1, script: Math.ceil(code.length / 4) });
	});

	it("passes the nested call id and parent request fields to the tool", async () => {
		const seen: string[] = [];
		const { frame } = await compose(
			{ readCodemodeLevel: () => "auto" },
			{
				search: async (request) => {
					seen.push(`${request.sessionId}/${request.turnId}/${request.toolCallId}`);
					return { content: [{ type: "text", text: "ok" }] };
				},
			},
		);

		await runScript(
			frame.tools,
			`await tools.${SEARCH}({ pattern: "a" }); await tools.${SEARCH}({ pattern: "b" });`,
			"call-9",
		);

		expect(seen).toEqual(["session-1/turn-1/call-9#1", "session-1/turn-1/call-9#2"]);
	});

	it("rejects a nested call that an interceptor blocks, and the script can catch it", async () => {
		let runs = 0;
		const search = async () => {
			runs += 1;
			return { content: [{ type: "text" as const, text: "never" }] };
		};
		const { frame } = await compose(
			{
				readCodemodeLevel: () => "auto",
				wrapTools: (tools) =>
					new Map(
						[...tools].map(([name, tool]) => [
							name,
							name === SEARCH
								? {
										...tool,
										execute: async () => {
											throw new Error("Plan mode is active, so search was blocked");
										},
									}
								: tool,
						]),
					),
			},
			{ search },
		);

		const result = await runScript(
			frame.tools,
			`try { await tools.${SEARCH}({ pattern: "x" }); return "ran"; } catch (error) { return "caught: " + error.message; }`,
		);

		expect(result.content).toEqual([{ type: "text", text: "caught: Plan mode is active, so search was blocked" }]);
		expect(runs).toBe(0);
		expect((result.details as CodemodeToolDetails).calls[0]).toMatchObject({ status: "error" });
	});

	it("rejects invalid nested input before the tool runs", async () => {
		const { frame } = await compose({ readCodemodeLevel: () => "auto" });

		const result = await runScript(
			frame.tools,
			`try { await tools.read({}); return "ran"; } catch (error) { return error.message; }`,
		);

		expect(textOf(result)).toContain("path");
		expect(textOf(result)).not.toBe("ran");
	});

	it("turns a tool error result into a rejection with the tool's text", async () => {
		const { frame } = await compose(
			{ readCodemodeLevel: () => "auto" },
			{
				search: async () => ({ content: [{ type: "text", text: "no such page" }], isError: true }),
			},
		);

		const result = await runScript(
			frame.tools,
			`try { await tools.${SEARCH}({ pattern: "x" }); } catch (error) { return error.message; }`,
		);

		expect(textOf(result)).toBe("no such page");
	});

	it("hands image results to the script as content blocks", async () => {
		const { frame } = await compose(
			{ readCodemodeLevel: () => "auto" },
			{
				search: async () => ({
					content: [
						{
							type: "image",
							data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
							mimeType: "image/png",
						},
					],
				}),
			},
		);

		const result = await runScript(frame.tools, `image((await tools.${SEARCH}({ pattern: "x" }))[0]);`);

		expect(result.content).toEqual([
			{
				type: "image",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
				mimeType: "image/png",
			},
		]);
	});

	it("reports a failing script with its partial output", async () => {
		const { frame } = await compose({ readCodemodeLevel: () => "auto" });

		const result = await runScript(frame.tools, `text("before"); throw new Error("boom");`);

		expect(result.isError).toBe(true);
		expect(textOf(result)).toMatch(/^before\nScript error: .*boom/);
		expect((result.details as CodemodeToolDetails).error).toMatchObject({
			kind: "script",
			message: expect.stringContaining("boom"),
		});
	});

	it("bounds nested calls and model-facing text, including large results", async () => {
		const { frame } = await compose({ readCodemodeLevel: () => "auto" });
		const oversized = await runScript(frame.tools, `return "x".repeat(120000);`);
		expect(textOf(oversized)).toContain("output truncated, 20000 more characters");
		const calls = await runScript(frame.tools, `for (let i = 0; i < 129; i++) await tools.read({path: "a.txt"});`);
		expect(calls.isError).toBe(true);
		expect(textOf(calls)).toContain("tool call limit reached");
		expect((calls.details as CodemodeToolDetails).calls).toHaveLength(128);
	});

	it("says so when a script produces nothing", async () => {
		const { frame } = await compose({ readCodemodeLevel: () => "auto" });

		const result = await runScript(frame.tools, `const unused = 1;`);

		expect(textOf(result)).toContain("without output");
	});

	it("ends the script as aborted when the signal fires during a nested call", async () => {
		const controller = new AbortController();
		let notify!: () => void;
		const entered = new Promise<void>((resolve) => {
			notify = resolve;
		});
		const { frame } = await compose(
			{ readCodemodeLevel: () => "auto" },
			{
				search: (request) =>
					new Promise((_, reject) => {
						request.signal.addEventListener("abort", () => reject(new Error("stopped")));
						notify();
					}),
			},
		);
		const pending = runScript(frame.tools, `await tools.${SEARCH}({ pattern: "x" });`, "call-1", controller.signal);
		await entered;
		controller.abort();

		const result = await pending;

		expect(result.isError).toBe(true);
		expect((result.details as CodemodeToolDetails).error?.kind).toBe("aborted");
		expect((result.details as CodemodeToolDetails).calls[0]).toMatchObject({ toolName: SEARCH, status: "error" });
	});

	it("answers api() lookups only from the permitted tools", async () => {
		const { frame } = await compose({ readCodemodeLevel: () => "auto" });

		const result = await runScript(frame.tools, `return await api("${SEARCH}");`);

		expect(textOf(result)).toContain("grep");
		expect(textOf(result)).toContain("pattern");
	});
});

interface Harness {
	readonly frame: Awaited<ReturnType<CodingAgentModelCallFrameComposer["compose"]>>;
	readonly disclosure: CodingAgentToolDisclosureRuntime;
}

async function compose(
	options: Partial<CodingAgentModelCallFrameComposerOptions>,
	handlers: {
		readonly search?: RuntimeToolDefinition["execute"];
	} = {},
): Promise<Harness> {
	const tools = new Map<string, RuntimeToolDefinition>([
		[
			"read",
			{
				name: "read",
				label: "Read",
				modelOrder: CODING_AGENT_MODEL_TOOL_ORDER.read,
				description: "Read a file",
				inputSchema: {
					type: "object",
					properties: { path: { type: "string" } },
					required: ["path"],
					additionalProperties: false,
				},
				async execute(request) {
					return { content: [{ type: "text", text: `read:${String(request.input.path)}` }] };
				},
			},
		],
		[
			SEARCH,
			{
				name: SEARCH,
				label: "Lookup",
				description: "Look up a docs page",
				inputSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
				execute: handlers.search ?? (async () => ({ content: [{ type: "text", text: "ok" }] })),
			},
		],
	]);
	for (const name of ["bash", "shell", "write", "edit", "mcp__docs__lookup", "plugin"]) {
		tools.set(name, { ...tools.get("read")!, name });
	}
	const disclosure = new CodingAgentToolDisclosureRuntime({
		readMcpCatalog: () => [{ name: "mcp__docs__lookup", description: "Look up a docs page", serverName: "docs" }],
	});
	const composer = new CodingAgentModelCallFrameComposer({
		resolveSystemPromptOptions: () => ({ customPrompt: "test", cwd: "/workspace" }),
		readAvailableTools: () => tools,
		toolDisclosure: disclosure,
		codemodeToolPolicy: { authorize: async () => true },
		...options,
	});
	const context: ModelCallFrameCompositionContext = {
		sessionId: "session-1",
		turnId: "turn-1",
		signal: new AbortController().signal,
		messages: [],
		frame: { instructions: [], tools },
	};
	return { frame: await composer.compose(context), disclosure };
}

function runScript(
	tools: ReadonlyMap<string, RuntimeToolDefinition>,
	code: string,
	toolCallId = "call-1",
	signal: AbortSignal = new AbortController().signal,
) {
	const codemode = tools.get(CODEMODE_TOOL_NAME);
	if (!codemode) throw new Error("codemode is not in the frame");
	return codemode.execute({ sessionId: "session-1", turnId: "turn-1", toolCallId, input: { code }, signal });
}

function textOf(result: { readonly content: readonly { readonly type: string; readonly text?: string }[] }): string {
	return result.content.flatMap((block) => (block.type === "text" ? [block.text ?? ""] : [])).join("\n");
}
