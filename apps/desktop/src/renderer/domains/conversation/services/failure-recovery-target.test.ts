import { createConversationAgentMessage, createConversationUserMessage } from "@shared/conversation";
import type { ContentBlock, ErrorBlock } from "@shared/store/atoms";
import { describe, expect, it } from "vitest";
import { resolveFailureRecoveryTarget, sameFailureRecoveryTarget } from "./failure-recovery-target";

const error = (id: string): ErrorBlock => ({ type: "error", id, text: "503 service unavailable", kind: "server" });
const user = (id: string, deliveryPhase: "pending" | "completed" | "failed" = "completed") =>
	createConversationUserMessage({ id, text: "do it", deliveryPhase });
const reply = (id: string, blocks: ContentBlock[]) => createConversationAgentMessage({ id, blocks, phase: "failed" });

describe("resolveFailureRecoveryTarget", () => {
	it("offers the failed-send mark on the prompt when the request failed before any reply", () => {
		expect(resolveFailureRecoveryTarget([user("u1"), reply("a1", [error("e1")])])).toEqual({
			kind: "user-message",
			id: "u1",
		});
	});

	it("offers resume on the error card when the reply did work before failing", () => {
		const items = [user("u1"), reply("a1", [{ type: "text", id: "t1", text: "Reading files" }, error("e1")])];
		expect(resolveFailureRecoveryTarget(items)).toEqual({ kind: "error-block", id: "e1" });
	});

	it("counts work in an earlier segment of the same reply", () => {
		const items = [
			user("u1"),
			reply("a1", [{ type: "text", id: "t1", text: "Step one" }]),
			reply("a2", [error("e2")]),
		];
		expect(resolveFailureRecoveryTarget(items)).toEqual({ kind: "error-block", id: "e2" });
	});

	it("offers only the last of several error cards", () => {
		const items = [user("u1"), reply("a1", [{ type: "text", id: "t1", text: "x" }, error("e1"), error("e2")])];
		expect(resolveFailureRecoveryTarget(items)).toEqual({ kind: "error-block", id: "e2" });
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

	it("compares targets by kind and id", () => {
		expect(sameFailureRecoveryTarget({ kind: "error-block", id: "e1" }, { kind: "error-block", id: "e1" })).toBe(
			true,
		);
		expect(sameFailureRecoveryTarget({ kind: "error-block", id: "u1" }, { kind: "user-message", id: "u1" })).toBe(
			false,
		);
		expect(sameFailureRecoveryTarget(null, null)).toBe(true);
	});
});
