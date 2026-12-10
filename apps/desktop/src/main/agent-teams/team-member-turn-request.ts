import type { TeamMemberTurnAttemptMode, TeamWorkItemModelOverride } from "@tengen/agent-team";
import type { PromptAttachmentRef } from "@tengen/runtime-core";
import type { SessionContextRecord } from "@tengen/runtime-core/kernel";

export interface TeamMemberTurnRequest {
	readonly teamSessionId: string;
	readonly memberId: string;
	readonly promptText: string;
	readonly requestId: string;
	readonly sourceTurnId: string;
	readonly createdByParticipantId: string;
	readonly signal?: AbortSignal;
	readonly attachments?: readonly PromptAttachmentRef[];
	/** 主控在委派/重试/提问时显式指定的任务级模型覆盖，优先级高于成员固定偏好与会话默认。 */
	readonly taskModelOverride?: TeamWorkItemModelOverride;
	readonly modelKey?: string;
	readonly reasoning?: string;
	readonly streamingBehavior?: "steer" | "followUp";
	readonly mode?: TeamMemberTurnAttemptMode;
	readonly waitingMemberId?: string;
	readonly expectedWorkItemRevision?: number;
	/** Public entries represented directly by this prompt and therefore not imported twice. */
	readonly directContextEntryIds?: readonly string[];
	readonly workItemKind?: "task" | "question";
	/** Model-visible notifications that wake this attempt instead of a prompt or plain continue. */
	readonly notificationIds?: readonly string[];
	readonly continuationContext?: readonly SessionContextRecord[];
}
