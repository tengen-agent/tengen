import type { DesktopMcpAppAttachment } from "@preload/api";
import type { RuntimeFailureDetails } from "@tengen/runtime-core";
import type { CardDescriptor } from "@tengen-agent/plugin-sdk";
import type { CodemodeUiDetails } from "./codemode-details";
import type { ToolSearchUiDetails } from "./tool-search-details";

export type ChatErrorKind =
	| "rate_limit"
	| "quota"
	| "network"
	| "auth"
	| "server"
	| "gateway"
	| "gateway_timeout"
	| "upstream"
	| "timeout"
	| "protocol"
	| "unknown";

export interface TextBlock {
	type: "text";
	id: string;
	text: string;
}

export interface ThinkingBlock {
	type: "thinking";
	id: string;
	text: string;
}

export interface ToolPhaseInfo {
	label: string;
	atMs: number;
}

export interface ToolImagePreview {
	data: string;
	mimeType: string;
	originalPath?: string;
	originalMimeType?: string;
	originalSizeBytes?: number;
	originalWidth?: number;
	originalHeight?: number;
	processedSizeBytes?: number;
	processedWidth?: number;
	processedHeight?: number;
	wasResized?: boolean;
}

export interface ToolAudioPreview {
	data: string;
	mimeType: string;
}

export interface ToolCallDiffStats {
	readonly additions: number;
	readonly deletions: number;
}

export interface ToolCallUiDetails {
	diff?: string;
	diffStats?: ToolCallDiffStats;
	firstChangedLine?: number;
	askUserQuestion?: AskUserQuestionResolution;
	planReview?: PlanReviewResolution;
	knowledge?: KnowledgeToolUiDetails;
	toolSearch?: ToolSearchUiDetails;
	subagentResult?:
		| { status: "queued" | "pending" | "running" | "completed" | "interrupted" }
		| { status: "failed"; errorCode?: string; errorMessage?: string };
	/** 命令输出带 ANSI SGR 样式的展示文本，仅供桌面卡片渲染终端高亮。 */
	ansiOutput?: string;
	codemode?: CodemodeUiDetails;
}

/** exit_plan_mode 的审批结论；`plan` 是用户批准的定稿（可能与模型提交的不同）。 */
export interface PlanReviewResolution {
	decision: "approve" | "revise" | "cancelled";
	plan?: string;
}

export type KnowledgeToolUiDetails =
	| {
			kind: "filter";
			count: number;
			pages: Array<{ id: string; absolutePath: string; title: string; summary: string; tags: string[] }>;
	  }
	| { kind: "tags"; tags: Array<{ tag: string; count: number }> }
	| { kind: "write"; action: string; id: string; absolutePath: string; movedFrom?: string };

export interface QuestionOption {
	readonly label: string;
	readonly description: string;
	readonly badges?: readonly string[];
}

export interface QuestionItem {
	readonly question: string;
	readonly header: string;
	readonly options: readonly QuestionOption[];
	readonly multiSelect?: boolean;
}

export interface QuestionAnswer {
	question: string;
	answers: string[];
}

export interface AskUserQuestionResolution {
	cancelled: boolean;
	answers: QuestionAnswer[];
}

export interface PendingQuestion {
	readonly requestId: string;
	readonly sessionId: string;
	readonly questions: readonly QuestionItem[];
}

export interface ToolCallBlock {
	type: "tool_call";
	toolCallId: string;
	toolName: string;
	args: Record<string, unknown>;
	status: "pending" | "success" | "error" | "cancelled";
	result?: string;
	/** 运行中由 `tool.update` 推送的实时增量输出，仅存在于运行期内存，与终态 `result` 严格隔离。 */
	streamingOutput?: string;
	/** 运行中由 `tool.update` 推送的带 ANSI 样式实时输出，仅存在于运行期内存。 */
	streamingAnsiOutput?: string;
	imagePreview?: ToolImagePreview;
	imagePreviews?: ToolImagePreview[];
	audioPreviews?: ToolAudioPreview[];
	mcpApp?: DesktopMcpAppAttachment;
	uiDetails?: ToolCallUiDetails;
	cards?: CardDescriptor[];
	isError?: boolean;
	/** 同一工具的参数流和实际执行使用不同时间基准。 */
	generationStartedAt?: number;
	generationEndedAt?: number;
	/** 仅在接收参数时存在，兼容首个分片还没有调用 ID 的 Provider。 */
	argumentStreamIndex?: number;
	startedAt?: number;
	durationMs?: number;
	phases?: ToolPhaseInfo[];
	currentPhase?: string;
}

export interface ToolResultBlock {
	type: "tool_result";
	toolCallId: string;
	toolName: string;
	content: string;
	isError: boolean;
}

export interface ErrorBlock {
	type: "error";
	id: string;
	turnId?: string;
	text: string;
	kind: ChatErrorKind;
	/** 本地操作不能触发 Runtime 重试；未投递的输入只能按原消息身份重发。 */
	localFailure?: "operation" | { readonly failedPromptId: string };
	attempts?: number;
	repeated?: number;
	details?: ChatErrorDetails;
}

/** Automatic context compaction, shown as a step of the reply whose Turn triggered it. */
export interface CompactionBlock {
	type: "compaction";
	id: string;
	status: "running" | "success" | "error";
	summary?: string;
	tokensBefore?: number;
	errorMessage?: string;
}

export interface ChatErrorDetails {
	code?: string;
	origin?: "runtime" | "provider" | "tool" | "extension";
	retryable?: boolean;
	statusCode?: number;
	provider?: string;
	modelId?: string;
	requestId?: string;
	providerCode?: string;
	faultLocation?: RuntimeFailureDetails["faultLocation"];
	transport?: RuntimeFailureDetails["transport"];
	api?: string;
	durationMs?: number;
	firstEventMs?: number;
	retryAttempts?: number;
	retryStopReason?: RuntimeFailureDetails["retryStopReason"];
	phase?: "resolve" | "request" | "response" | "stream" | "decode";
	retryAfterMs?: number;
}

export type ContentBlock = TextBlock | ThinkingBlock | ToolCallBlock | ToolResultBlock | ErrorBlock | CompactionBlock;
