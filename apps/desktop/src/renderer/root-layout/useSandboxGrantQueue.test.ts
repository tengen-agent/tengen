// @vitest-environment jsdom

import { EventEmitter } from "node:events";
import { useInputBarInteractionSource } from "@domains/conversation/components/input-bar/useInputBarSources";
import type { CodingAgentSandboxAuthorizationFunctionRequest } from "@tengen/coding-agent/function-extensions";
import { act, renderHook } from "@testing-library/react";
import type { IpcRenderer } from "electron";
import { createStore, Provider } from "jotai";
import { createElement, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { createSessionApi } from "../../preload/apis/session";
import { useSandboxGrantQueue } from "./useSandboxGrantQueue";

afterEach(() => {
	vi.unstubAllGlobals();
});

function fixture() {
	const responses: unknown[][] = [];
	const ipc = Object.assign(new EventEmitter(), {
		async invoke(...args: unknown[]) {
			responses.push(args);
		},
	});
	vi.stubGlobal("tengen", createSessionApi(ipc as unknown as IpcRenderer));
	const store = createStore();
	const { result, unmount } = renderHook(
		() => {
			useSandboxGrantQueue();
			return useInputBarInteractionSource().sandboxPermission;
		},
		{ wrapper: ({ children }: { children: ReactNode }) => createElement(Provider, { store }, children) },
	);
	function request(requestId: string, sessionId: string, sensitive = false) {
		const grant: CodingAgentSandboxAuthorizationFunctionRequest = {
			requestId,
			sessionId,
			title: "确认",
			message: "仅本次允许",
			toolName: "read",
			capability: "file.read",
			target: "sample",
			resolvedTarget: "/sample",
			sensitive,
		};
		act(() => {
			ipc.emit("tengen:session:sandbox-grant-request", {}, grant);
		});
	}
	function resolve(requestId: string, sessionId: string) {
		act(() => {
			ipc.emit("tengen:session:sandbox-grant-resolved", {}, { requestId, sessionId });
		});
	}
	return { request, resolve, result, responses, unmount, ipc };
}

it("当前审批取消后显示下一会话，已失效的排队项跳过，旧事件和迟到点击不推进队列", () => {
	const { request, resolve, result, responses } = fixture();
	request("a", "one");
	const stale = result.current;
	expect(stale?.requestId).toBe("a");
	request("b", "one");
	request("c", "two", true);
	request("d", "two");
	resolve("b", "one");
	expect(result.current?.requestId).toBe("a");
	resolve("a", "one");
	expect(result.current).toMatchObject({ requestId: "c", runtimeId: "two" });
	expect(result.current?.onAllowSession).toBeUndefined();
	resolve("a", "one");
	act(() => stale?.onConfirm());
	expect(result.current?.requestId).toBe("c");
	expect(responses).toEqual([]);
	act(() => result.current?.onConfirm());
	resolve("c", "two");
	expect(result.current?.requestId).toBe("d");
	act(() => result.current?.onAllowSession?.());
	expect(result.current).toBeNull();
	expect(responses).toEqual([
		["tengen:session:sandbox-grant-response", "c", "allow_once"],
		["tengen:session:sandbox-grant-response", "d", "allow_session"],
	]);
});

it("唯一审批失效时关闭提示，新审批仍可手动拒绝，卸载后取消两个订阅", () => {
	const { request, resolve, result, responses, unmount, ipc } = fixture();
	request("expired", "one");
	resolve("expired", "one");
	expect(result.current).toBeNull();
	request("new", "one");
	act(() => result.current?.onCancel());
	expect(responses).toEqual([["tengen:session:sandbox-grant-response", "new", "deny"]]);
	expect(result.current).toBeNull();
	unmount();
	expect(ipc.eventNames()).toEqual([]);
});
