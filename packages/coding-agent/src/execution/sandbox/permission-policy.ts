import type { SandboxPermissionDecision, SandboxPermissionRequest } from "@tengen/runtime-core/sandbox";
import type { EcosystemPermissionHookRequest, EcosystemPermissionHookResult } from "../../extensions/ui-contracts.js";
import type { CodingAgentSandboxAuthorizationPort } from "./authorization-contract.js";

export interface CodingAgentSandboxPermissionContext {
	readonly authorization: CodingAgentSandboxAuthorizationPort;
	requestEcosystemPermission?(
		request: EcosystemPermissionHookRequest,
	): Promise<EcosystemPermissionHookResult | undefined>;
}

export function isSensitiveSandboxRequest(
	request: SandboxPermissionRequest,
	isDeniedPath: (targetPath: string) => boolean,
): boolean {
	if (isDeniedPath(request.resolvedTarget)) return true;
	return request.grantRoot ? isDeniedPath(request.grantRoot) : false;
}

// 与 Desktop 操作确认采用相同的两分钟窗口。Hook 与宿主共享期限，不能逐段续期。
export const APPROVAL_TIMEOUT_MS = 2 * 60 * 1000;

export async function confirmSandboxPermission(
	context: CodingAgentSandboxPermissionContext,
	sessionId: string,
	request: SandboxPermissionRequest,
	isDeniedPath: (targetPath: string) => boolean,
	signal: AbortSignal,
	deadline = Date.now() + APPROVAL_TIMEOUT_MS,
): Promise<SandboxPermissionDecision> {
	signal.throwIfAborted();
	const remaining = deadline - Date.now();
	if (remaining <= 0) return "deny";
	const expiry = new AbortController();
	const active = AbortSignal.any([signal, expiry.signal]);
	const timer = setTimeout(() => expiry.abort(), remaining);
	let retire!: () => void;
	const cancelled = new Promise<"deny">((resolve) => {
		retire = () => resolve("deny");
	});
	active.addEventListener("abort", retire, { once: true });
	try {
		const decision = await Promise.race([
			requestDecision(context, sessionId, request, isDeniedPath, active, deadline),
			cancelled,
		]);
		signal.throwIfAborted();
		// 主线程阻塞或休眠时，已过期的响应可能先于计时器回调到达。
		if (active.aborted || Date.now() >= deadline) return "deny";
		return decision === "allow_once" || decision === "allow_session" ? decision : "deny";
	} finally {
		clearTimeout(timer);
		active.removeEventListener("abort", retire);
	}
}

async function requestDecision(
	context: CodingAgentSandboxPermissionContext,
	sessionId: string,
	request: SandboxPermissionRequest,
	isDeniedPath: (targetPath: string) => boolean,
	signal: AbortSignal,
	deadline: number,
): Promise<SandboxPermissionDecision> {
	if (typeof context.requestEcosystemPermission === "function") {
		try {
			const hookDecision = await context.requestEcosystemPermission({
				toolName: request.toolName,
				toolInput: {
					capability: request.capability,
					target: request.target,
					resolvedTarget: request.resolvedTarget,
					grantRoot: request.grantRoot,
					command: request.command,
					reason: request.reason,
				},
				runIdSuffix: `${request.capability}:${request.resolvedTarget}`,
				signal,
			});
			if (hookDecision?.decision === "deny") return "deny";
			if (hookDecision?.decision === "allow") return "allow_once";
		} catch {
			// Hook failure falls through to the host authorization function, which remains fail-closed.
		}
	}

	if (signal.aborted || Date.now() >= deadline) return "deny";
	const sensitive = isSensitiveSandboxRequest(request, isDeniedPath);
	return context.authorization.request(sessionId, request, sensitive, signal);
}
