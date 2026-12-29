export type SubagentTypeId = string;

export type SubagentStatus = "queued" | "pending" | "running" | "completed" | "failed" | "interrupted";

export interface SubagentUsageSnapshot {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly costTotal: number;
}

export interface SubagentSnapshot {
	readonly id: string;
	readonly taskName: string;
	readonly path: string;
	readonly agentType: SubagentTypeId;
	readonly status: SubagentStatus;
	readonly task: string;
	readonly parentSessionId: string;
	/** Tool call in the parent conversation that created this child. */
	readonly originToolCallId?: string;
	readonly sessionFile?: string;
	readonly startedAt: number;
	readonly endedAt?: number;
	readonly finalText?: string;
	readonly errorMessage?: string;
	readonly errorCode?: string;
	/** 仅用于实时展示，不计入交付代次或持久化历史。 */
	readonly retryAttempt?: number;
	readonly usage: SubagentUsageSnapshot;
	readonly generation: number;
	readonly title?: string;
	/** 尚未开始的追加任务数，不计当前正在执行的任务。 */
	readonly queuedCount?: number;
	/** Automatic parent notification policy for this generation. */
	readonly deliveryMode?: "terminal" | "batch";
	/** Stable batch barrier identity when deliveryMode is batch. */
	readonly batchId?: string;
}

export interface SubagentSpawnRequest {
	/** 受理即分配的稳定身份；提供时工厂必须创建同一 ID 的会话。 */
	readonly reservedId?: string;
	readonly taskName: string;
	readonly originToolCallId?: string;
	readonly message: string;
	readonly agentType: SubagentTypeId;
	readonly title?: string;
	readonly deliveryMode?: "terminal" | "batch";
	readonly batchId?: string;
}

export interface SubagentTypeDefinition<TProfile = unknown> {
	readonly id: SubagentTypeId;
	readonly label: string;
	readonly description: string;
	readonly profile: TProfile;
}

export interface SubagentTypeRegistryLike<TProfile = unknown> {
	get(id: SubagentTypeId): SubagentTypeDefinition<TProfile> | undefined;
	list(): readonly SubagentTypeDefinition<TProfile>[];
	ids(): readonly SubagentTypeId[];
}

export type SubagentChildEvent =
	| { readonly type: "agent_start" | "agent_end" | "retry.end" }
	| { readonly type: "retry.start"; readonly attempt: number };

export type SubagentPromptOutcome =
	| { readonly status: "completed" | "queued" | "cancelled" }
	| { readonly status: "failed"; readonly error: unknown };

export interface SubagentChildHandle {
	readonly sessionId: string;
	readonly sessionFile?: string;
	/** 旧句柄可返回 void；有回执时以回执而非提前发出的生命周期事件裁决本轮。 */
	prompt(text: string): Promise<void> | Promise<SubagentPromptOutcome>;
	/** 复用已保存的输入，不追加新提示；旧句柄没有此能力时拒绝恢复。 */
	retry?(): Promise<SubagentPromptOutcome>;
	sendMessage(text: string): Promise<void>;
	/** 只有当前轮确实消费才返回 true；false 保证本轮不会再消费，由调度器排队。 */
	tryInject?(message: string): Promise<boolean>;
	followUp(text: string): Promise<void>;
	abort(): void | Promise<void>;
	waitForIdle(): Promise<void>;
	isStreaming(): boolean;
	getLastAssistantText(): string | undefined;
	readUsage?(): SubagentUsageSnapshot;
	dispose(): void | Promise<void>;
	subscribe(listener: (event: SubagentChildEvent) => void): () => void;
}

export interface SubagentChildFactory<TProfile = unknown> {
	create(
		request: SubagentSpawnRequest,
		type: SubagentTypeDefinition<TProfile>,
		signal?: AbortSignal,
	): Promise<SubagentChildHandle>;
	reopen?(
		snapshot: SubagentSnapshot,
		type: SubagentTypeDefinition<TProfile>,
		signal?: AbortSignal,
	): Promise<SubagentChildHandle>;
}

export interface SubagentStartLifecycleInput {
	readonly id: string;
	readonly agentType: string;
	readonly message: string;
}

export interface SubagentStartLifecycleResult {
	readonly message?: string;
	readonly blockedReason?: string;
}

export interface SubagentStopLifecycleInput {
	readonly id: string;
	readonly agentType: string;
	readonly generation: number;
	readonly stopHookActive: boolean;
	readonly lastAssistantText?: string;
	readonly sessionFile?: string;
	readonly interrupted: boolean;
}

export interface SubagentStopLifecycleResult {
	readonly continuation?: string;
}

export interface SubagentLifecycle {
	beforeStart?(input: SubagentStartLifecycleInput): Promise<SubagentStartLifecycleResult | undefined>;
	beforeStop?(input: SubagentStopLifecycleInput): Promise<SubagentStopLifecycleResult | undefined>;
}

export interface SubagentDeliveryMarker {
	readonly id: string;
	readonly generation: number;
}

export interface SubagentRecoveryState {
	readonly agents: readonly SubagentSnapshot[];
	readonly delivered: readonly SubagentDeliveryMarker[];
}

export interface SubagentCoordinatorOptions<TProfile = unknown> {
	readonly factory: SubagentChildFactory<TProfile>;
	readonly typeRegistry: SubagentTypeRegistryLike<TProfile>;
	readonly parentSessionId: string;
	readonly maxConcurrent?: number;
	readonly lifecycle?: SubagentLifecycle;
	readonly onNotify?: (agents: readonly SubagentSnapshot[]) => void;
	readonly onUpdate?: (agents: readonly SubagentSnapshot[]) => void;
	readonly onDeliveryClaimed?: (marker: SubagentDeliveryMarker) => void;
	readonly onError?: (error: unknown, operation: string) => void;
	readonly formatInitialMessage?: (snapshot: SubagentSnapshot, message: string) => string;
	readonly clock?: { now(): number };
	readonly idGenerator?: { next(): string };
	readonly notificationDelayMs?: number;
}

export interface SubagentWaitOptions {
	readonly targets?: readonly string[];
	readonly timeoutMs?: number;
}

export interface SubagentWaitResult {
	readonly timedOut: boolean;
	readonly agents: readonly SubagentSnapshot[];
}

/** Product tools depend on this control contract, never on a concrete coordinator. */
export interface SubagentCoordinatorPort {
	list(): readonly SubagentSnapshot[];
	get(target: string): SubagentSnapshot | undefined;
	clearFinished(): number;
	registeredTypeIds(): readonly SubagentTypeId[];
	spawn(request: SubagentSpawnRequest): Promise<SubagentSnapshot>;
	spawnMany(requests: readonly SubagentSpawnRequest[]): readonly SubagentSnapshot[];
	sendMessage(target: string, message: string): Promise<SubagentSnapshot>;
	followUp(target: string, message: string): Promise<SubagentSnapshot>;
	interrupt(target: string): SubagentSnapshot;
	interruptAll(): readonly SubagentSnapshot[];
	wait(options?: SubagentWaitOptions): Promise<SubagentWaitResult>;
	dispose(): Promise<void>;
}

export const TASK_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;
export const SUBAGENT_FINAL_TEXT_LIMIT = 16 * 1024;

export function isValidTaskName(name: string): boolean {
	return name.length > 0 && name !== "root" && TASK_NAME_PATTERN.test(name);
}

export function taskPath(taskName: string): string {
	return `/root/${taskName}`;
}

export function emptyUsage(): SubagentUsageSnapshot {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costTotal: 0 };
}

export function clipFinalText(text: string | undefined, limit = SUBAGENT_FINAL_TEXT_LIMIT): string | undefined {
	if (text === undefined || text.length <= limit) return text;
	return `${text.slice(0, limit)}\n…[truncated ${text.length - limit} chars; see child transcript]`;
}
