import { describe, expect, it } from "vitest";
import { matchesClaudeHook } from "../src/claude-code/hooks/matcher.js";
import { mapToolToClaude } from "../src/claude-code/hooks/tool-mapper.js";
import { matchesLatestCodexHook } from "../src/codex/hooks/latest/matcher.js";
import { mapToolToLatestCodex } from "../src/codex/hooks/latest/tool-mapper.js";
import { type EcosystemHookEvent, EcosystemHookRuntime, emptyHookDispatchOutcome } from "../src/hooks/runtime.js";

function harness() {
	const events: EcosystemHookEvent[] = [];
	const runtime = new EcosystemHookRuntime({
		host: {
			cwd: "/workspace",
			getSessionId: () => "s",
			getTranscriptPath: () => null,
			getModelId: () => "model",
			recordAdditionalContexts() {},
			abortCurrentRun() {},
		},
		initialSessionStartSource: "startup",
		loadAdapters: async () => [
			{
				id: "capture",
				supports: () => true,
				async dispatch(event) {
					events.push(event);
					return emptyHookDispatchOutcome();
				},
			},
		],
	});
	return { runtime, events };
}

describe("subagent_master hook routing", () => {
	it.each(["dispatch", "list_types", "list", "stop", "append", "result", "unknown"])(
		"keeps %s distinct for Agent and exact-name matchers",
		async (action) => {
			const { runtime, events } = harness();
			const name = "subagent_master";
			const input = { action };
			const dispatch = action === "dispatch";
			await runtime.runPreToolUse("id", name, input);
			await runtime.runPermissionRequest("permission", { hostName: name, kind: "function" }, input);
			await runtime.runPostToolUse("id", name, input, {});
			await runtime.runPostToolUseFailure("id", { hostName: name, kind: "agent" }, input, "failed");
			expect(events.map(({ eventName }) => eventName)).toEqual([
				"PreToolUse",
				"PermissionRequest",
				"PostToolUse",
				"PostToolUseFailure",
			]);
			for (const event of events) {
				if (!("tool" in event)) throw new Error("Expected a tool hook");
				const claude = { ...event, tool: mapToolToClaude(event.tool) };
				const codex = { ...event, tool: mapToolToLatestCodex(event.tool) };
				expect(claude.tool.name).toBe(dispatch ? "Agent" : name);
				expect(codex.tool.name).toBe(dispatch ? "spawn_agent" : name);
				expect(matchesClaudeHook(claude, name)).toBe(true);
				expect(matchesLatestCodexHook(codex, name)).toBe(true);
				expect(matchesClaudeHook(claude, "Task")).toBe(dispatch);
				for (const matcher of ["Agent", "spawn_agent", "dispatch_workflows"]) {
					expect(matchesClaudeHook(claude, matcher)).toBe(dispatch);
					expect(matchesLatestCodexHook(codex, matcher)).toBe(dispatch);
				}
			}
		},
	);
});
