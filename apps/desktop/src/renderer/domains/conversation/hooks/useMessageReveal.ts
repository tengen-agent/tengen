import { type ContentBlock, conversationItemRenderKey } from "@shared/conversation";
import type { ChatAgentMessageViewModel } from "@shared/store/atoms";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
	isRevealPending,
	isSameRevealView,
	type MessageRevealState,
	type RevealTarget,
	type RevealView,
	resumeReveal,
	revealAll,
	revealCommitInterval,
	selectRevealedBlocks,
	startReveal,
	stepReveal,
	toRevealView,
	truncateBlock,
} from "../services/message-reveal";

export interface MessageRevealInput {
	readonly message: ChatAgentMessageViewModel;
	/** 数据仍在到达（与消息模型的「流式中」同一判定）。 */
	readonly streaming: boolean;
	/** 平滑放出开启：用户偏好打开、非导出、系统未要求减少动态效果。 */
	readonly enabled: boolean;
	/** 思考对用户可见时才逐字放出。 */
	readonly paceThinking: boolean;
}

export interface MessageReveal {
	/** 按显示进度截过 blocks 的消息；没有在放字时就是原消息。 */
	readonly message: ChatAgentMessageViewModel;
	/** 还有已到达但没显示出来的内容：界面应继续保持「进行中」形态（不折叠、不显示页脚）。 */
	readonly revealing: boolean;
	/** 当前仍在逐字推进中的思考 block id（即便后面已有工具调用或正文，仍保持实时推进态）。 */
	readonly liveThinkingId: string | null;
}

/**
 * 放字进度外置：消息列表跑在 Virtuoso 上，滚出视窗的条目会卸载再挂回；切换会话也会重建整个列表。
 * 重新挂载时以它为凭据判断「这条回复之前在放字」，由 resumeReveal 对齐到最新内容，
 * 不会把离开期间到达的过程重放一遍。只保留未完成的条目。
 */
const revealStore = new Map<string, MessageRevealState>();
const REVEAL_STORE_LIMIT = 32;

function remember(key: string, state: MessageRevealState | null): void {
	revealStore.delete(key);
	if (!state) return;
	revealStore.set(key, state);
	if (revealStore.size > REVEAL_STORE_LIMIT) {
		const oldest = revealStore.keys().next().value;
		if (oldest !== undefined) revealStore.delete(oldest);
	}
}

/** 测试用：清空外置进度。 */
export function resetMessageRevealStore(): void {
	revealStore.clear();
}

function isActivePhase(message: ChatAgentMessageViewModel): boolean {
	return message.phase === "pending" || message.phase === "streaming";
}

function isEndedAbruptly(message: ChatAgentMessageViewModel): boolean {
	return message.phase === "aborted" || message.phase === "failed";
}

function isDocumentHidden(): boolean {
	return typeof document !== "undefined" && document.visibilityState === "hidden";
}

/** 数据已结束且全部放完时返回 null，回到直接显示原消息。 */
function settle(state: MessageRevealState, target: RevealTarget): MessageRevealState | null {
	return !target.live && !isRevealPending(state, target) ? null : state;
}

/** 挂载时的起点：有旧进度或正在生成时对齐到最新内容（见 resumeReveal），历史消息不放字。 */
function mountEngine(
	stored: MessageRevealState | null,
	target: RevealTarget,
	canStart: boolean,
	now: number,
): MessageRevealState | null {
	if (!stored && !(canStart && target.live)) return null;
	return settle(resumeReveal(stored, target, now), target);
}

/** 推进一帧；数据已结束且全部放完时返回 null，回到直接显示原消息。 */
function advance(state: MessageRevealState, target: RevealTarget, now: number): MessageRevealState | null {
	const next = isDocumentHidden() ? revealAll(target, now, state) : stepReveal(state, target, now);
	return settle(next, target);
}

/**
 * 一条回复的显示节奏：数据层已到达的内容按帧匀速放出（规则见 services/message-reveal），
 * 并告诉上层「画面是否还在放」，让折叠、页脚、收起思考等完成态等画面放完再出现。
 *
 * 只为本次挂载期间处于生成中的回复工作；历史消息、导出与关闭平滑时原样返回。
 * 中止或失败时立即显示全部。
 */
export function useMessageReveal({ message, streaming, enabled, paceThinking }: MessageRevealInput): MessageReveal {
	const key = conversationItemRenderKey(message);
	const target = useMemo<RevealTarget>(
		() => ({ blocks: message.blocks, live: streaming, paceThinking }),
		[message.blocks, streaming, paceThinking],
	);
	const targetRef = useRef(target);
	targetRef.current = target;
	const active = enabled && !isEndedAbruptly(message);
	const canStart = isActivePhase(message);

	const engineRef = useRef<MessageRevealState | null | undefined>(undefined);
	// 在首次渲染里就定好起点：先按旧进度渲染再在布局效果里对齐，会让子树按过时的截断内容挂载一次。
	if (engineRef.current === undefined) {
		engineRef.current = active ? mountEngine(revealStore.get(key) ?? null, target, canStart, Date.now()) : null;
	}
	const [view, setView] = useState<RevealView | null>(() =>
		engineRef.current ? toRevealView(engineRef.current, target) : null,
	);

	const commit = useCallback(
		(next: MessageRevealState | null) => {
			engineRef.current = next;
			remember(key, next);
			const nextView = next ? toRevealView(next, targetRef.current) : null;
			setView((current) => (isSameRevealView(current, nextView) ? current : nextView));
		},
		[key],
	);

	// 新数据到达（或消息结束）时同步推进一步，与那次 feed 更新落在同一帧。
	useLayoutEffect(() => {
		const engine = engineRef.current ?? null;
		const now = Date.now();
		let next: MessageRevealState | null;
		if (!active) next = null;
		else if (!engine) next = canStart && target.live ? startReveal(target, now) : null;
		else next = advance(engine, target, now);
		// 挂载时已对齐到全部内容（engine 为 null）的条目也要清掉外置的旧进度。
		if (next !== engine || revealStore.get(key) !== (next ?? undefined)) commit(next);
	}, [target, active, canStart, commit, key]);

	// 有没放出的内容就逐帧推进；提交按间隔节流，追平后停止，新数据到达使 pending 再次为真时重新开始。
	const pending = view?.pending ?? false;
	useEffect(() => {
		if (!pending) return;
		let frame = 0;
		const tick = () => {
			const current = engineRef.current;
			if (!current) return;
			const latest = targetRef.current;
			const now = Date.now();
			if (now - current.updatedAt >= revealCommitInterval(current, latest)) {
				const next = advance(current, latest, now);
				commit(next);
				if (!next || !isRevealPending(next, latest)) return;
			}
			frame = requestAnimationFrame(tick);
		};
		frame = requestAnimationFrame(tick);
		return () => cancelAnimationFrame(frame);
	}, [pending, commit]);

	const partialRef = useRef<Map<string, { source: ContentBlock; shown: number; value: ContentBlock }>>(new Map());
	const reusePartial = useCallback((block: ContentBlock, shown: number): ContentBlock => {
		const id = blockId(block);
		const cached = partialRef.current.get(id);
		if (cached && cached.shown === shown && cached.source.type === block.type) {
			return cached.value;
		}
		const value = truncateBlock(block, shown);
		partialRef.current.set(id, { source: block, shown, value });
		return value;
	}, []);

	const displayMessage = useMemo(() => {
		if (!view) {
			partialRef.current.clear();
			return message;
		}
		const blocks = selectRevealedBlocks(message.blocks, view, paceThinking, reusePartial);
		if (blocks === message.blocks) return message;
		const text = blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
		return { ...message, blocks: [...blocks], text };
	}, [message, view, paceThinking, reusePartial]);

	return { message: displayMessage, revealing: view?.pending ?? false, liveThinkingId: view?.liveThinkingId ?? null };
}

function blockId(block: ContentBlock): string {
	return block.type === "tool_call" || block.type === "tool_result" ? block.toolCallId : block.id;
}
