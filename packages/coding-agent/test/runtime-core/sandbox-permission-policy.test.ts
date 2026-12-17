import type { SandboxPermissionRequest } from "@tengen/runtime-core/sandbox";
import { describe, expect, it, vi } from "vitest";
import type { CodingAgentSandboxAuthorizationPort } from "../../src/execution/sandbox/authorization-contract.js";
import {
	type CodingAgentSandboxPermissionContext,
	confirmSandboxPermission,
} from "../../src/execution/sandbox/permission-policy.js";

function pendingApproval() {
	let resolve!: (decision: "allow_session" | "allow_once") => void;
	const promise = new Promise<"allow_session" | "allow_once">((accept) => {
		resolve = accept;
	});
	return { promise, resolve };
}

const REQUEST: SandboxPermissionRequest = {
	capability: "file.write",
	toolName: "write",
	target: "../outside.txt",
	resolvedTarget: "/outside.txt",
	grantRoot: "/",
	reason: "outside workspace",
};

describe("Coding Agent sandbox permission policy", () => {
	it("marks sensitive paths before delegating to product authorization", async () => {
		const request = vi.fn(async () => "allow_once" as const);
		const context: CodingAgentSandboxPermissionContext = {
			authorization: createAuthorization(request),
		};
		const signal = new AbortController().signal;

		await expect(confirmSandboxPermission(context, "session-1", REQUEST, () => true, signal)).resolves.toBe(
			"allow_once",
		);
		expect(request).toHaveBeenCalledWith("session-1", REQUEST, true, expect.any(AbortSignal));
	});

	it("调用方取消时终止宿主等待并保留原取消原因", async () => {
		const caller = new AbortController();
		const late = pendingApproval();
		const context = { authorization: createAuthorization(() => late.promise) };
		const pending = confirmSandboxPermission(context, "s", REQUEST, () => false, caller.signal);
		caller.abort();
		late.resolve("allow_once");
		await expect(pending).rejects.toBe(caller.signal.reason);
	});

	it("休眠后计时器尚未触发也拒绝迟到的批准", async () => {
		vi.useFakeTimers();
		try {
			const late = pendingApproval();
			const context = { authorization: createAuthorization(() => late.promise) };
			const pending = confirmSandboxPermission(context, "s", REQUEST, () => false, new AbortController().signal);
			vi.setSystemTime(Date.now() + 120_001);
			late.resolve("allow_once");
			await expect(pending).resolves.toBe("deny");
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(["hook", "host"])("%s 审批过期失效，不接受迟到批准或再触发后续授权", async (stage) => {
		vi.useFakeTimers();
		const late = pendingApproval();
		const parent = new AbortController();
		let waiting: AbortSignal | undefined;
		const prompts: string[] = [];
		const request: CodingAgentSandboxAuthorizationPort["request"] = (id, _request, _sensitive, signal) => {
			prompts.push(id);
			waiting = signal;
			return late.promise;
		};
		try {
			const context: CodingAgentSandboxPermissionContext = { authorization: createAuthorization(request) };
			if (stage === "hook") {
				context.requestEcosystemPermission = async ({ signal }) => {
					waiting = signal;
					await late.promise;
					return undefined;
				};
			}
			const pending = confirmSandboxPermission(context, "session-1", REQUEST, () => false, parent.signal);
			await vi.advanceTimersByTimeAsync(120_000);
			expect(waiting?.aborted).toBe(true);
			expect(parent.signal.aborted).toBe(false);
			expect(await Promise.race([pending, Promise.resolve("pending")])).toBe("deny");
			late.resolve("allow_session");
			await vi.advanceTimersByTimeAsync(0);
			expect(prompts).toEqual(stage === "hook" ? [] : ["session-1"]);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			late.resolve("allow_session");
			vi.useRealTimers();
		}
	});

	it("honors ecosystem allow and deny decisions before invoking product authorization", async () => {
		const request = vi.fn(async () => "deny" as const);
		const allowContext: CodingAgentSandboxPermissionContext = {
			authorization: createAuthorization(request),
			requestEcosystemPermission: async () => ({ decision: "allow" }),
		};
		const denyContext: CodingAgentSandboxPermissionContext = {
			...allowContext,
			requestEcosystemPermission: async () => ({ decision: "deny", message: "blocked" }),
		};
		const signal = new AbortController().signal;

		await expect(confirmSandboxPermission(allowContext, "session-1", REQUEST, () => false, signal)).resolves.toBe(
			"allow_once",
		);
		await expect(confirmSandboxPermission(denyContext, "session-1", REQUEST, () => false, signal)).resolves.toBe(
			"deny",
		);
		expect(request).not.toHaveBeenCalled();
	});
});

function createAuthorization(
	request: CodingAgentSandboxAuthorizationPort["request"],
): CodingAgentSandboxAuthorizationPort {
	return { isAvailable: () => true, request };
}
