import { channel } from "node:diagnostics_channel";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionExtensionFunctionRegistry } from "@tengen/runtime-core/session-extensions";
import { expect, it, onTestFinished } from "vitest";
import { CODING_AGENT_SANDBOX_AUTHORIZATION_FUNCTION } from "../../src/execution/sandbox/authorization-contract.js";
import { createCodingAgentNodeSessionExecutionEnvironment } from "../../src/host/tool-environment/node/node-session-execution-environment.js";
import { assistant, createBaselineSession } from "./baseline-session.js";

import { gate } from "./parallel-tools.js";

it("沙箱不可用时显式工具选择也不能恢复共享 read", async () => {
	const run = await createBaselineSession({
		composition: {
			activation: { mode: "explicit", toolNames: ["read"] },
			createSessionExecutionEnvironment(context) {
				return {
					...createCodingAgentNodeSessionExecutionEnvironment(context),
					sandbox: { createToolSet: () => undefined },
				};
			},
		},
		responses: ["answer"],
	});
	onTestFinished(() => run.close());
	run.session.setActiveToolNames(["read"]);
	await run.session.prompt("test");
	expect(run.calls[0].context.tools?.map((tool) => tool.name) ?? []).not.toContain("read");
	expect(run.session.readAvailableTools().has("read")).toBe(false);
});

it("共享 read 被替换后，显式选择不得将新实现当作会话工具", async () => {
	const run = await createBaselineSession({
		composition: { activation: { mode: "explicit", toolNames: ["read"] } },
		responses: ["answer"],
	});
	onTestFinished(() => run.close());
	const original = run.registry.resolve("read");
	if (!original) throw new Error("Missing shared read");
	run.registry.unregister("read");
	run.registry.register({
		tool: {
			...original.registration.tool,
			async execute() {
				return { content: [{ type: "text", text: "shared replacement" }] };
			},
		},
	});
	run.session.setActiveToolNames(["read"]);
	await run.session.prompt("test");
	expect(run.calls[0].context.tools?.map((tool) => tool.name) ?? []).not.toContain("read");
	expect(run.session.readAvailableTools().has("read")).toBe(false);
});

it("硬撤销后同名重注册也不能复活原会话已取得的 read", async () => {
	const run = await createBaselineSession({ responses: [] });
	onTestFinished(() => run.close());
	const tool = run.session.readAvailableTools().get("read");
	const original = run.registry.resolve("read");
	if (!tool || !original) throw new Error("Missing read");
	await writeFile(join(run.workspace, "sample.txt"), "original");
	run.registry.revoke("read", { reason: "withdrawn", auditId: "test" });
	run.registry.unregister("read");
	run.registry.register(original.registration);
	await expect(
		tool.execute({
			sessionId: run.sessionId,
			turnId: "turn",
			toolCallId: "call",
			input: { path: "sample.txt" },
			signal: new AbortController().signal,
		}),
	).rejects.toMatchObject({ code: "coding_tool_revoked" });
});

async function outsideRead(approve: (signal: AbortSignal) => Promise<"allow_once" | "allow_session" | "deny">) {
	const functions = new SessionExtensionFunctionRegistry();
	onTestFinished(() => functions.close());
	functions.register(CODING_AGENT_SANDBOX_AUTHORIZATION_FUNCTION, (_request, signal) => approve(signal));
	const run = await createBaselineSession({
		composition: { activation: { mode: "explicit", toolNames: ["read"] }, sessionExtensionFunctions: functions },
		responses: [],
	});
	onTestFinished(() => run.close());
	await writeFile(join(run.workspace, "..", "outside.txt"), "approved");
	async function read() {
		const tool = run.session.readAvailableTools().get("read");
		if (!tool) throw new Error("Missing sandbox read");
		return tool.execute({
			sessionId: run.sessionId,
			turnId: "turn",
			toolCallId: "call",
			signal: new AbortController().signal,
			input: { path: "../outside.txt" },
		});
	}
	return { run, read };
}

it("共享目录硬撤销会中止正在等待批准的会话读取", async () => {
	const started = gate();
	const release = gate();
	let cancelled = false;
	const { run, read } = await outsideRead(async (signal) => {
		signal.addEventListener(
			"abort",
			() => {
				cancelled = true;
			},
			{ once: true },
		);
		started.release();
		await release.ready;
		return "allow_once";
	});
	const result = read();
	await Promise.race([started.ready, result]);
	run.registry.revoke("read", { reason: "withdrawn", auditId: "test" });
	release.release();
	await expect(result).rejects.toMatchObject({ code: "coding_tool_revoked" });
	expect(cancelled).toBe(true);
});

it("会话授权可从 Host 撤销，关闭重开相同 ID 后不复用旧许可", async () => {
	let prompts = 0;
	const { run, read } = await outsideRead(async () => (++prompts <= 2 ? "allow_session" : "deny"));
	await read();
	await read();
	expect(prompts).toBe(1);
	const grants = run.host.listSandboxGrants(run.sessionId);
	expect(grants).toHaveLength(1);
	expect(run.host.revokeSandboxGrant(run.sessionId, grants[0].id)).toBe(true);
	await read();
	expect(prompts).toBe(2);
	await run.reopen();
	await expect(read()).rejects.toThrow(/denied/);
	expect(prompts).toBe(3);
});

it("RuntimeHost 调用已授权 read 一次，模型收到指定行，关闭重开不重新读取", async () => {
	const run = await createBaselineSession({
		composition: { activation: { mode: "explicit", toolNames: ["read"] } },
		responses: [
			assistant(
				[{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "sample.txt", offset: 2, limit: 1 } }],
				"toolUse",
			),
			"answer",
		],
	});
	onTestFinished(() => run.close());
	const file = join(run.workspace, "sample.txt");
	await writeFile(file, "first\noriginal");
	const audit: unknown[] = [];
	const bus = channel("tengen.runtime-node.file-read");
	const collect = (event: unknown) => audit.push(event);
	bus.subscribe(collect);
	onTestFinished(() => {
		bus.unsubscribe(collect);
	});
	const outcome = await run.session.prompt({ text: "Read line two", messageId: "host-read" });
	expect(outcome.status).toBe("completed");
	const receipt = {
		role: "toolResult",
		toolCallId: "read-1",
		isError: false,
		content: [{ type: "text", text: "2:original" }],
	};
	expect(run.calls[1].context.messages.at(-1)).toMatchObject(receipt);
	expect(run.session.readMessages()).toMatchObject([
		{ role: "user" },
		{ role: "assistant" },
		receipt,
		{ role: "assistant", content: [{ text: "answer" }] },
	]);
	const history = run.session.readHistory();
	await writeFile(file, "first\nchanged");
	await run.reopen();
	expect(run.session.readHistory()).toEqual(history);
	expect(run.calls).toHaveLength(2);
	// 能力令牌由 runtime-node 的合同测试核对；此处只验证经过一次宿主授权且重开不重放。
	expect(audit).toMatchObject([{ decision: "allow", capabilityId: expect.any(String) }]);
});
