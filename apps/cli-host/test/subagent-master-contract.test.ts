import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { defaultSubagentSettings } from "@tengen/coding-agent/session-extensions";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { readCliSubagentCatalog } from "../src/rpc/runtime-host/subagent-catalog.js";
import { acquireAgentRpcExecutable, createAgentRpcFixture, startAgentRpc } from "./support/agent-rpc-test-process.js";
import {
	startOpenAiResponsesTestServer,
	textResponseEvents,
	toolCallResponseEvents,
} from "./support/openai-responses-test-server.js";

const textResult = z.object({ content: z.array(z.object({ type: z.literal("text"), text: z.string() })) });

function toolNames(tools: unknown[] | undefined): string[] {
	return z
		.array(z.object({ name: z.string() }))
		.parse(tools ?? [])
		.map(({ name }) => name);
}

function roundGate() {
	let resolve!: () => void;
	const promise = new Promise<void>((release) => {
		resolve = release;
	});
	return { promise, resolve };
}

describe("CLI RPC ordinary subagents", () => {
	it("only uses defaults when the file is missing and never rewrites invalid settings", async () => {
		const fixture = await createAgentRpcFixture();
		try {
			const path = join(fixture.agentDir, "subagents.json");
			expect(readCliSubagentCatalog(fixture.agentDir)).toEqual({ settings: defaultSubagentSettings(), plugins: [] });
			await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
			for (const content of [
				"{",
				JSON.stringify({ ...defaultSubagentSettings(), schemaVersion: 2 }),
				JSON.stringify({ ...defaultSubagentSettings(), maxConcurrent: 0 }),
			]) {
				await writeFile(path, content, "utf8");
				expect(() => readCliSubagentCatalog(fixture.agentDir)).toThrow("Invalid subagents.json");
				expect(await readFile(path, "utf8")).toBe(content);
			}
		} finally {
			await fixture.dispose();
		}
	});

	it.each([[], ["--no-tools"], ["--tools", "read"]].map((extraArgs) => ({ extraArgs })))(
		"respects default disclosure and explicit tool opt-out $extraArgs",
		async ({ extraArgs }) => {
			const executable = await acquireAgentRpcExecutable();
			const server = await startOpenAiResponsesTestServer(() => ({
				kind: "events",
				events: textResponseEvents("done"),
			}));
			const fixture = await createAgentRpcFixture({ baseUrl: server.baseUrl, contextWindow: 128000 });
			const rpc = startAgentRpc(executable, fixture, { enableHostBridge: false, scenario: "cli", extraArgs });
			try {
				await rpc.request("simple", "prompt", { message: "A simple request" });
				await rpc.waitFor((frame) => frame.type === "agent_end");
				expect(server.requests).toHaveLength(1);
				const names = toolNames(server.requests[0].body.tools);
				expect(names).not.toContain("spawn_agent");
				expect(names).not.toContain("dispatch_workflows");
				expect(server.requests[0].rawBody.includes("subagent_master")).toBe(extraArgs.length === 0);
				expect(server.requests[0].rawBody.includes("Max concurrent: 3; max queued: 8; batch: 8")).toBe(
					extraArgs.length === 0,
				);
			} finally {
				await rpc.close();
				await fixture.dispose();
				await server.dispose();
				await executable.dispose();
			}
		},
		30000,
	);

	it("dispatches from the local catalog, resumes the same child, and reads only the requested result bodies", async () => {
		const executable = await acquireAgentRpcExecutable();
		const actions: Record<string, unknown>[] = [
			{ action: "capacity" },
			{ action: "list_types" },
			{
				action: "dispatch",
				tasks: [{ type: "reviewer", summary: "first review", prompt: "review one", name: "review" }],
			},
		];
		const childRequests: string[] = [];
		const gates = [roundGate(), roundGate()];
		let released = 0;
		const server = await startOpenAiResponsesTestServer(async ({ rawBody }, index) => {
			if (rawBody.includes("CLI_REVIEWER_MARKER")) {
				const round = childRequests.push(rawBody);
				await gates[round - 1].promise;
				return {
					kind: "events",
					events: textResponseEvents(`answer-${round}`, { responseId: `resp_child_${round}` }),
				};
			}
			const input = actions.shift();
			return {
				kind: "events",
				events: input
					? toolCallResponseEvents(
							"subagent_master",
							{ description: `Run ${input.action}`, ...input },
							{
								callId: `call_${index}`,
								itemId: `fc_${index}`,
								responseId: `resp_${index}`,
							},
						)
					: textResponseEvents("received", { responseId: `resp_${index}` }),
			};
		});
		const fixture = await createAgentRpcFixture({ baseUrl: server.baseUrl, contextWindow: 128000 });
		const path = join(fixture.agentDir, "subagents.json");
		const settings = defaultSubagentSettings();
		settings.maxConcurrent = 2;
		settings.maxQueued = 5;
		settings.overrides.explorer = { enabled: false };
		settings.overrides.reviewer = { instructions: "CLI_REVIEWER_MARKER" };
		await writeFile(path, JSON.stringify(settings), "utf8");
		const rpc = startAgentRpc(executable, fixture, {
			enableHostBridge: false,
			scenario: "cli",
			extraArgs: ["--all-tools"],
		});
		async function responses(mark: number) {
			await rpc.waitFor((frame) => frame.type === "agent_end" || frame.type === "error", mark);
			const frames = rpc.framesSince(mark);
			expect(frames.find((frame) => frame.type === "error")).toBeUndefined();
			return frames
				.filter((frame) => frame.type === "tool_execution_end" && frame.toolName === "subagent_master")
				.map((event) => {
					expect(event, JSON.stringify(event.result)).toMatchObject({ isError: false });
					return textResult.parse(event.result).content.map(({ text }) => text);
				});
		}
		async function completeRound(...requests: Record<string, unknown>[]) {
			// 先结束父轮再释放子模型，让终态通知唤醒父会话继续操作，不与在途 Turn 争抢准入。
			const mark = rpc.mark();
			actions.push(...requests);
			gates[released++].resolve();
			return responses(mark);
		}
		try {
			await expect(
				rpc.request("command-1", "prompt", { message: "Request list_types and dispatch" }),
			).resolves.toMatchObject({ success: true });
			const initial = await responses(0);
			expect(initial).toHaveLength(3);
			const [capacity, types, dispatched] = initial;
			expect(JSON.parse(capacity[0])).toMatchObject({
				max_concurrent: 2,
				max_queued: 5,
				available_slots: 2,
				queued_count: 0,
			});
			expect(server.requests[0].rawBody).toContain("Max concurrent: 2; max queued: 5; batch: 8");
			const tools = toolNames(server.requests[0].body.tools);
			expect(tools).toContain("subagent_master");
			expect(tools).not.toContain("spawn_agent");
			expect(tools).not.toContain("dispatch_workflows");
			expect(types.join("")).toContain("reviewer");
			expect(types.join("")).not.toContain("explorer");
			expect(types.join("")).not.toContain("CLI_REVIEWER_MARKER");
			const [{ id }] = z
				.array(z.object({ id: z.string().min(1), summary: z.literal("first review") }))
				.parse(JSON.parse(dispatched[0]));
			const [first, appended] = await completeRound(
				{ action: "result", id },
				{ action: "append", id, mode: "queue", prompt: "review two", summary: "second review" },
			);
			expect(first).toEqual(["answer-1"]);
			expect(JSON.parse(appended[0])).toMatchObject({ id });
			const [numbered, last, all, list] = await completeRound(
				{ action: "result", id, round: 1 },
				{ action: "result", id, round: "last" },
				{ action: "result", id, round: "all" },
				{ action: "list" },
			);
			expect(numbered).toEqual(["answer-1"]);
			expect(last).toEqual(["answer-2"]);
			expect(all).toEqual(["answer-1", "answer-2"]);
			expect(JSON.parse(list[0])).toEqual([
				expect.objectContaining({ id, status: "completed", summary: "second review", result_count: 2 }),
			]);
			expect(childRequests).toHaveLength(2);
			expect(childRequests[0]).toContain("review one");
			expect(childRequests[0]).not.toContain("Request list_types");
			expect(childRequests[1]).toContain("answer-1");
			expect(childRequests[1]).toContain("review two");
			for (const request of server.requests.filter((r) => r.rawBody.includes("CLI_REVIEWER_MARKER"))) {
				const childTools = toolNames(request.body.tools);
				expect(childTools).toContain("read");
				for (const forbidden of ["subagent_master", "spawn_agent", "dispatch_workflows", "write", "bash"])
					expect(childTools).not.toContain(forbidden);
			}
			expect(await readFile(path, "utf8")).toBe(JSON.stringify(settings));
		} finally {
			for (const gate of gates) gate.resolve();
			await rpc.close();
			await fixture.dispose();
			await server.dispose();
			await executable.dispose();
		}
	}, 30000);
});
