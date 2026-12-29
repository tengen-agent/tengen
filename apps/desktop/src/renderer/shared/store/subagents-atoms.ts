import { atom } from "jotai";

/** Mirrors the validated Coding Agent subagent Session Extension snapshot. */
export interface SubagentTask {
	id: string;
	taskName: string;
	path: string;
	agentType: string;
	status: "queued" | "pending" | "running" | "completed" | "failed" | "interrupted";
	task: string;
	parentSessionId: string;
	originToolCallId?: string;
	sessionFile?: string;
	startedAt: number;
	endedAt?: number;
	finalText?: string;
	errorMessage?: string;
	errorCode?: string;
	generation: number;
	/** 仅自动重试退避期间存在，不代表已完成的重试次数。 */
	retryAttempt?: number;
	/** Workflow children mirror their todo progress (display only). */
	todoProgress?: { done: number; total: number };
	/** Human-readable one-line summary for UI display. */
	title?: string;
	/** 旧会话没有这些字段，不能从当前父会话推断。 */
	alias?: string;
	typeLabel?: string;
	modelKey?: string;
	thinkingLevel?: string;
	executionStartedAt?: number;
	resultCount?: number;
	queuedCount?: number;
	/** Aggregate child token/cache/cost usage. Missing on legacy replay events. */
	usage?: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		costTotal: number;
	};
}

/** Team 的面板会汇总多个 Runtime，不同父会话的子任务 ID 可能相同。 */
export function subagentKey(runtimeId: string, id: string): string {
	return JSON.stringify([runtimeId, id]);
}

export const selectedSubagentByWorkspaceAtom = atom<ReadonlyMap<string, string>>(new Map());

/** 仅记录用户查看过的失败代次。继续任务再次失败时仍要提醒。 */
export const viewedSubagentFailuresAtom = atom<ReadonlyMap<string, number>>(new Map());

/**
 * Subagent children for the root session.
 * Driven by Coding Agent extension snapshots, keyed by sessionId.
 */
export const subagentsBySessionAtom = atom<Map<string, SubagentTask[]>>(new Map());

export function getSubagentsForSession(
	map: Map<string, SubagentTask[]>,
	sessionId: string | null | undefined,
): SubagentTask[] {
	if (!sessionId) return [];
	return map.get(sessionId) ?? [];
}

export function isSubagentActive(status: SubagentTask["status"]): boolean {
	return status === "queued" || status === "pending" || status === "running";
}
