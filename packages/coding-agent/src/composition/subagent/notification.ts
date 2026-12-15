import { clipFinalText } from "@tengen/runtime-subagents";
import type { CodingAgentSubagentSnapshot } from "../../runtime-contracts/index.js";

export interface SubagentNotificationPayload {
	readonly agents: readonly CodingAgentSubagentSnapshot[];
	readonly text: string;
}

export function buildSubagentNotification(
	agents: readonly CodingAgentSubagentSnapshot[],
	managed = false,
): SubagentNotificationPayload {
	const lines = ["<subagent_notification>"];
	for (const agent of agents) {
		lines.push(`id: ${agent.id}`);
		lines.push(`path: ${agent.path}`);
		lines.push(`type: ${agent.agentType}`);
		lines.push(`task_name: ${agent.taskName}`);
		if (agent.title) lines.push(`title: ${agent.title}`);
		lines.push(`status: ${agent.status}`);
		if (managed) {
			const count = agent.resultCount ?? (agent.status === "completed" && agent.finalText?.trim() ? 1 : 0);
			lines.push(`result_count: ${count}`);
			if (agent.status === "completed" && !agent.finalText?.trim()) lines.push("This run produced no reply text.");
			if (count) lines.push("Use subagent_master action=result to read successful replies, including earlier ones.");
			if (agent.sessionFile) lines.push("Use action=append to continue this task if needed.");
			if (agent.errorCode) lines.push(`error_code: ${agent.errorCode}`);
		} else if (agent.status === "interrupted") {
			lines.push(
				"hint: resumable — use followup_task to continue this child with its context and todo progress intact; do NOT re-dispatch it as a new workflow",
			);
		}
		if (agent.errorMessage) lines.push(`error: ${agent.errorMessage}`);
		const finalText = clipFinalText(agent.finalText);
		if (finalText && (!managed || agent.status === "completed")) lines.push("summary:", finalText);
		if (!managed && agent.sessionFile) lines.push(`session_file: ${agent.sessionFile}`);
		lines.push("---");
	}
	lines.push("</subagent_notification>");
	return { agents: [...agents], text: lines.join("\n") };
}
