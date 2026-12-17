import { createConversationAgentMessage, createConversationUserMessage } from "@shared/conversation";
import type { ContentBlock, ErrorBlock } from "@shared/store/atoms";
import { describe, expect, it } from "vitest";
import { resolveFailureRecoveryTarget, sameFailureRecoveryTarget } from "./failure-recovery-target";

const error = (id: string): ErrorBlock => ({ type: "error", id, text: "503 service unavailable", kind: "server" });
const user = (id: string, deliveryPhase: "pending" | "completed" | "failed" = "completed") =>
	createConversationUserMessage({ id, text: "do it", deliveryPhase });
const reply = (id: string, blocks: ContentBlock[]) => createConversationAgentMessage({ id, blocks, phase: "failed" });

describe("resolveFailureRecoveryTarget", () => {
	it.each([
		"server",
		"network",
		"rate_limit",
		"auth",
		"quota",
		"gateway",
		"gateway_timeout",
		"upstream",
		"timeout",
		"protocol",
		"unknown",
	] as const)("首个响应前 %s 错误同时提供卡片与消息入口，不以自动重试资格为限", (kind) => {
		const failure = { ...error("e1"), kind, details: { retryable: false } };
		expect(resolveFailureRecoveryTarget([user("u1"), reply("a1", [failure])])).toEqual({
			errorBlockId: "e1",
			promptId: "u1",
			showPromptMark: true,
			action: "resume",
		});
	});

	it("offers resume on the error card when the reply did work before failing", () => {
		const items = [user("u1"), reply("a1", [{ type: "text", id: "t1", text: "Reading files" }, error("e1")])];
		expect(resolveFailureRecoveryTarget(items)).toMatchObject({ errorBlockId: "e1", showPromptMark: false });
	});

	it("counts work in an earlier segment of the same reply", () => {
		const items = [
			user("u1"),
			reply("a1", [{ type: "text", id: "t1", text: "Step one" }]),
			reply("a2", [error("e2")]),
		];
		expect(resolveFailureRecoveryTarget(items)).toMatchObject({ errorBlockId: "e2", showPromptMark: false });
	});

	it("offers only the last of several error cards", () => {
		const items = [user("u1"), reply("a1", [{ type: "text", id: "t1", text: "x" }, error("e1"), error("e2")])];
		expect(resolveFailureRecoveryTarget(items)).toMatchObject({ errorBlockId: "e2", showPromptMark: false });
	});

	it("offers nothing once the conversation moved on or the reply was stopped", () => {
		expect(resolveFailureRecoveryTarget([user("u1"), reply("a1", [error("e1")]), user("u2")])).toBeNull();
		expect(
			resolveFailureRecoveryTarget([user("u1"), reply("a1", [error("e1"), { type: "text", id: "t", text: "ok" }])]),
		).toBeNull();
		expect(
			resolveFailureRecoveryTarget([
				user("u1"),
				createConversationAgentMessage({
					id: "a1",
					blocks: [{ type: "text", id: "t", text: "partial" }],
					phase: "aborted",
				}),
			]),
		).toBeNull();
	});

	it("offers nothing when the prompt never reached the Runtime", () => {
		expect(resolveFailureRecoveryTarget([user("u1", "failed"), reply("a1", [error("e1")])])).toBeNull();
		expect(resolveFailureRecoveryTarget([user("u1", "pending"), reply("a1", [error("e1")])])).toBeNull();
		expect(resolveFailureRecoveryTarget([reply("a1", [error("e1")])])).toBeNull();
	});

	it("未投递的输入只能重发与错误关联的原消息，不可恢复上一轮", () => {
		const failure = { ...error("e1"), localFailure: { failedPromptId: "u1" } };
		const failed = reply("a1", [failure]);
		expect(resolveFailureRecoveryTarget([user("u1", "failed"), failed])).toMatchObject({
			promptId: "u1",
			errorBlockId: "e1",
			action: "resend",
			showPromptMark: false,
		});
		expect(resolveFailureRecoveryTarget([user("u2", "failed"), failed])).toBeNull();
		expect(resolveFailureRecoveryTarget([user("u1"), failed])).toBeNull();
	});

	it("比较恢复目标时区分不同消息和同一消息上的不同失败", () => {
		const target = resolveFailureRecoveryTarget([user("u1"), reply("a1", [error("e1")])]);
		if (!target) throw new Error("missing target");
		expect(sameFailureRecoveryTarget(target, { ...target })).toBe(true);
		expect(sameFailureRecoveryTarget(target, { ...target, errorBlockId: "e2" })).toBe(false);
		expect(sameFailureRecoveryTarget(target, { ...target, promptId: "u2" })).toBe(false);
		expect(sameFailureRecoveryTarget(null, null)).toBe(true);
	});
});
