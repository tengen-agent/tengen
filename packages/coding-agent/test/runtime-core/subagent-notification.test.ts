import type { SubagentSnapshot } from "@tengen/runtime-subagents";
import { describe, expect, it } from "vitest";
import { buildSubagentNotification } from "../../src/composition/subagent/notification.js";

describe("subagent notification projection", () => {
	it("受管通知区分空正文和续做失败，不引导读取不存在的结果", () => {
		const agent = {
			id: "child-1",
			taskName: "inspect",
			path: "/root/inspect",
			agentType: "explorer",
			task: "inspect",
			parentSessionId: "parent",
			startedAt: 1,
			generation: 1,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costTotal: 0 },
			status: "completed" as const,
			resultCount: 0,
		};
		const empty = buildSubagentNotification([agent], true).text;
		expect(empty).not.toContain("action=result");
		expect(empty).toContain("no reply text");
		const failed = buildSubagentNotification(
			[
				{
					...agent,
					status: "failed",
					generation: 2,
					resultCount: 1,
					errorMessage: "Session busy",
					errorCode: "SESSION_BUSY",
				},
			],
			true,
		).text;
		expect(failed).toContain("result_count: 1");
		expect(failed).toContain("SESSION_BUSY");
		expect(failed).toContain("action=result");
	});

	it("preserves the model-visible protocol outside the scheduling runtime", () => {
		const agent: SubagentSnapshot = {
			id: "child-1",
			taskName: "inspect",
			path: "/root/inspect",
			agentType: "explorer",
			status: "interrupted",
			task: "inspect the repository",
			parentSessionId: "parent-1",
			sessionFile: ".subagents/child-1.conversation.jsonl",
			startedAt: 1,
			endedAt: 2,
			finalText: "partial result",
			usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, costTotal: 5 },
			generation: 1,
			title: "Inspect repository",
		};

		expect(buildSubagentNotification([agent])).toEqual({
			agents: [agent],
			text: [
				"<subagent_notification>",
				"id: child-1",
				"path: /root/inspect",
				"type: explorer",
				"task_name: inspect",
				"title: Inspect repository",
				"status: interrupted",
				"hint: resumable — use followup_task to continue this child with its context and todo progress intact; do NOT re-dispatch it as a new workflow",
				"summary:",
				"partial result",
				"session_file: .subagents/child-1.conversation.jsonl",
				"---",
				"</subagent_notification>",
			].join("\n"),
		});
	});
});
