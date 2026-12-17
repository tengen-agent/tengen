import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionExtensionFunctionRegistry } from "@tengen/runtime-core/session-extensions";
import { clearSessionGrants, listSessionGrants } from "@tengen/runtime-node/sandbox";
import { expect, it, onTestFinished } from "vitest";
import { readCodingAgentSubagentsObservation } from "../../src/composition/subagent/subagent-session-extension-contract.js";
import { CODING_AGENT_SANDBOX_AUTHORIZATION_FUNCTION } from "../../src/execution/sandbox/authorization-contract.js";
import { defaultSubagentSettings } from "../../src/runtime-contracts/subagent-catalog.js";
import { assistant, createBaselineSession, type ModelCall } from "./baseline-session.js";
import { gate } from "./parallel-tools.js";

it.each(["sandbox", "full-access"] as const)("子会话的能力不超过父会话且授权随关闭清除：%s", async (executionMode) => {
	const childId = `child-${executionMode}`;
	let sequence = 0;
	const functions = new SessionExtensionFunctionRegistry();
	onTestFinished(() => {
		functions.close();
		clearSessionGrants(childId);
	});
	const grants: string[] = [];
	functions.register(CODING_AGENT_SANDBOX_AUTHORIZATION_FUNCTION, async ({ sessionId }) => {
		grants.push(sessionId);
		return "allow_session";
	});
	let receipt: unknown;
	const done = gate();
	const respond = async ({ sessionId, context }: ModelCall) => {
		if (sessionId !== childId) {
			await done.ready;
			return "finished";
		}
		const last = context.messages.at(-1);
		if (last?.role === "toolResult" && last.toolCallId === "child-call") {
			receipt = last;
			return "done";
		}
		const name =
			executionMode === "sandbox" ? "read" : context.tools?.find((t) => ["bash", "shell"].includes(t.name))?.name;
		if (!name) throw new Error("Missing child command");
		return assistant(
			[
				{
					type: "toolCall",
					id: "child-call",
					name,
					arguments:
						name === "read"
							? { path: "../shared.txt" }
							: { command: "echo unexpected > started.txt", run_in_background: true },
				},
			],
			"toolUse",
		);
	};
	const run = await createBaselineSession({
		session: { executionMode, enableBackgroundTasks: false },
		composition: {
			sessionExtensionFunctions: functions,
			enableSubagents: true,
			readSubagentCatalog: () => ({ settings: defaultSubagentSettings(), plugins: [] }),
			createSubagentId: () => (++sequence === 1 ? childId : `${childId}-${sequence}`),
			activation: { mode: "explicit", toolNames: ["subagent_master", "read", "bash", "shell"] },
		},
		responses: [
			assistant(
				[
					{
						type: "toolCall",
						id: "dispatch",
						name: "subagent_master",
						arguments: {
							description: "child",
							action: "dispatch",
							tasks: [{ type: "implementer", summary: "check", prompt: "check" }],
						},
					},
				],
				"toolUse",
			),
			respond,
			respond,
			respond,
			"ok",
		],
	});
	let closed = false;
	onTestFinished(async () => {
		if (!closed) await run.close();
	});
	await writeFile(join(run.workspace, "..", "shared.txt"), "private");
	run.session.subscribe((event) => {
		const child = readCodingAgentSubagentsObservation(event)?.find((entry) => entry.id === childId);
		if (child && ["completed", "failed", "interrupted"].includes(child.status)) done.release();
	});
	await run.session.prompt("delegate");
	if (executionMode === "sandbox") {
		expect(grants).toEqual([childId]);
		expect(JSON.stringify(receipt)).toContain("private");
	} else {
		expect(receipt).toMatchObject({ role: "toolResult", isError: true });
		await expect(readFile(join(run.workspace, "started.txt"))).rejects.toMatchObject({ code: "ENOENT" });
	}
	closed = true;
	await run.close();
	expect(listSessionGrants(childId)).toEqual([]);
});
