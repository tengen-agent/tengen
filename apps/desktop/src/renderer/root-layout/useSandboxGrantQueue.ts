import { sandboxPermissionDrawerAtom } from "@shared/store/atoms";
import type {
	CodingAgentSandboxAuthorizationDecision,
	CodingAgentSandboxAuthorizationFunctionRequest,
} from "@tengen/coding-agent/function-extensions";
import { useSetAtom } from "jotai";
import { useEffect } from "react";

export function useSandboxGrantQueue(): void {
	const setDrawer = useSetAtom(sandboxPermissionDrawerAtom);
	useEffect(() => {
		const { session } = window.tengen;
		const queue: CodingAgentSandboxAuthorizationFunctionRequest[] = [];
		function showCurrent() {
			const request = queue[0];
			if (!request) {
				setDrawer(null);
				return;
			}
			const respond = (decision: CodingAgentSandboxAuthorizationDecision) => {
				// 已失效抽屉的回调不能提交旧答复，也不能移除新队首。
				if (queue[0] !== request) return;
				queue.shift();
				void session.respondToSandboxGrant(request.requestId, decision);
				showCurrent();
			};
			setDrawer({
				requestId: request.requestId,
				runtimeId: request.sessionId,
				title: request.title,
				message: request.message,
				sensitive: request.sensitive,
				onConfirm: () => respond("allow_once"),
				onCancel: () => respond("deny"),
				onAllowSession: request.sensitive ? undefined : () => respond("allow_session"),
			});
		}
		const offRequest = session.onSandboxGrantRequest((request) => {
			queue.push(request);
			if (queue.length === 1) showCurrent();
		});
		const offResolved = session.onSandboxGrantResolved(({ requestId }) => {
			const index = queue.findIndex((request) => request.requestId === requestId);
			if (index < 0) return;
			queue.splice(index, 1);
			if (index === 0) showCurrent();
		});
		return () => {
			offRequest();
			offResolved();
			queue.length = 0;
			setDrawer(null);
		};
	}, [setDrawer]);
}
