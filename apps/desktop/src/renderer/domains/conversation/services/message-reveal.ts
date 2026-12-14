import type { ContentBlock } from "@shared/conversation";
import { boundRevealEnd, STREAMING_STALL_FLUSH_MS } from "@tengen-agent/theme-ui/markdown";

/**
 * 一条正在流式生成的回复的「显示节奏」：把数据层已经到达的 blocks 按帧匀速放出给界面。
 *
 * 数据层（协议适配 → Runtime 事件 → feed）只管内容是否到达；何时显示、显示到哪里由这里统一决定，
 * 与 Provider 协议无关。规则：
 *
 * - 正文与思考逐字放出，速度跟随最近的到达速率，再叠加按积压摊开的分量：积压越大放得越快，
 *   数据结束后加速收尾（最迟 1.5s 内全部显示）；突发的大块（Claude 的思考常常整段到达）因此被摊平。
 * - 思考拥有独立推进轨道，不阻塞后续块：思考仍在逐字放出时，新到达的工具调用会立即显示，
 *   新到达的正文也会立即开始同时逐字推进。
 * - 非思考块保持顺序：前一段正文没放完，其后的工具卡或下一段正文不提前显示；工具卡等不可逐字
 *   放出的 block 轮到时整块出现。
 * - 词边界、尾部半个词、未闭合的行内语法沿用 theme-ui 的 `boundRevealEnd`。
 *
 * 所有函数都是纯函数，时间由调用方传入。
 */

export interface RevealTarget {
	readonly blocks: readonly ContentBlock[];
	/** 数据仍在到达。 */
	readonly live: boolean;
	/** 思考是否逐字放出；不显示思考时它对用户不可见，不应拖住后面的内容。 */
	readonly paceThinking: boolean;
}

interface ArrivalSample {
	readonly at: number;
	readonly length: number;
}

interface PacedTrack {
	readonly shown: number;
	readonly shownText: string;
	readonly speed: number;
	readonly carry: number;
	readonly samples: readonly ArrivalSample[];
	readonly lastArrivalAt: number;
	readonly heldSince: number | null;
}

export interface MessageRevealState {
	/**
	 * 主流程游标：指向当前正在逐字放出的 text block，或已越过全部块时等于 `blocks.length`。
	 * 游标之前的非逐字块（如 tool_call）与已放完的 text 均已完整可见；游标越过的 thinking 块
	 * 在 `thinkingTracks` 中并行推进，不阻塞主流程。
	 */
	readonly cursor: number;
	/** `blocks[cursor]` 为 text 时的放字进度。 */
	readonly textTrack: PacedTrack;
	/** 已解锁的 thinking block 独立放字进度，按 block.id 索引。 */
	readonly thinkingTracks: Readonly<Record<string, PacedTrack>>;
	/** 数据结束的时刻；直播中为 null。 */
	readonly endedAt: number | null;
	readonly updatedAt: number;
}

/** 界面需要的部分：主流程进度、各思考块进度、当前仍在推进的思考 ID、是否还有待放出内容。 */
export interface RevealView {
	readonly cursor: number;
	readonly shown: number;
	readonly thinkingShown: Readonly<Record<string, number>>;
	readonly liveThinkingId: string | null;
	readonly pending: boolean;
}

/** 没有速率样本时的默认速度：约 60 字/秒。 */
const DEFAULT_SPEED = 0.06;
/** 速度下限，慢速流也保持可见的推进。 */
const MIN_SPEED = 0.03;
/** 放出速度略高于到达速度，积压不会累积。 */
const CATCH_UP_RATIO = 1.1;
const ARRIVAL_WINDOW_MS = 1500;
/** 直播中积压按这个时间尺度摊开放完。 */
const LIVE_MAX_LAG_MS = 1000;
/** 数据结束后剩余部分按这个时间摊开放完。 */
const FINAL_DRAIN_MS = 600;
/** 数据结束后最多再放这么久，超时直接显示全部。 */
const FINAL_DRAIN_DEADLINE_MS = 1500;
/** 速度变化的平滑时间常数：突发积压不会让速度一帧内跳变。 */
const SPEED_SMOOTHING_MS = 160;
/** 一帧最多按这么长的时间计算预算，掉帧后不会一次砸出一大段。 */
const MAX_FRAME_MS = 100;
/** 积压超过这么多字符（例如切回正在运行的会话）直接显示全部，不追。 */
export const SNAP_BACKLOG_CHARS = 4000;
/** 开始放出时已有内容超过这么多字符，视为已显示，只放之后到达的部分。 */
export const START_PACE_MAX_CHARS = 1500;
/** 每帧放字提交的最小间隔；长 block 降频，控制尾块 markdown 的解析次数。 */
const COMMIT_INTERVAL_MS = 33;
const LONG_BLOCK_COMMIT_INTERVAL_MS = 66;
const LONG_BLOCK_CHARS = 8000;

function createTrack(now: number, shown = 0, shownText = "", initialLength = shown): PacedTrack {
	return {
		shown,
		shownText,
		speed: DEFAULT_SPEED,
		carry: 0,
		samples: [{ at: now, length: initialLength }],
		lastArrivalAt: now,
		heldSince: null,
	};
}

function pacedLength(block: ContentBlock | undefined, paceThinking: boolean): number | null {
	if (!block) return null;
	if (block.type === "text") return block.text.length;
	if (block.type === "thinking" && paceThinking) return block.text.length;
	return null;
}

function totalPacedLength(target: RevealTarget): number {
	let total = 0;
	for (const block of target.blocks) total += pacedLength(block, target.paceThinking) ?? 0;
	return total;
}

function remainingPacedLength(state: MessageRevealState, target: RevealTarget): number {
	let remaining = 0;
	const unlockedLimit = Math.min(state.cursor, target.blocks.length);
	for (let index = 0; index < unlockedLimit; index++) {
		const block = target.blocks[index];
		if (!block || block.type !== "thinking" || !target.paceThinking) continue;
		const track = state.thinkingTracks[block.id];
		if (track) remaining += Math.max(0, block.text.length - track.shown);
	}
	for (let index = state.cursor; index < target.blocks.length; index++) {
		const block = target.blocks[index];
		const length = pacedLength(block, target.paceThinking) ?? 0;
		if (index === state.cursor && block?.type === "text") {
			remaining += Math.max(0, length - state.textTrack.shown);
		} else {
			remaining += length;
		}
	}
	return remaining;
}

function estimateArrivalSpeed(samples: readonly ArrivalSample[], now: number): number {
	const first = samples.find((sample) => now - sample.at <= ARRIVAL_WINDOW_MS) ?? samples[0];
	const last = samples.at(-1);
	if (!first || !last || last.at - first.at < 50 || last.length <= first.length) return DEFAULT_SPEED;
	return (last.length - first.length) / (last.at - first.at);
}

/**
 * 推进主流程游标越过所有不阻塞后续块的项：thinking 注册独立轨道后立即越过，
 * 工具调用等非逐字块直接可见并越过；遇到 text 块或到达末尾时停下。
 */
function unlockMainCursor(
	cursor: number,
	thinkingTracks: Record<string, PacedTrack>,
	target: RevealTarget,
	now: number,
): number {
	let nextCursor = cursor;
	while (nextCursor < target.blocks.length) {
		const block = target.blocks[nextCursor];
		if (!block) break;
		if (block.type === "text") break;
		if (block.type === "thinking" && target.paceThinking && !(block.id in thinkingTracks)) {
			thinkingTracks[block.id] = createTrack(now);
		}
		nextCursor += 1;
	}
	return nextCursor;
}

function advanceTrack(
	previous: PacedTrack,
	text: string,
	options: {
		readonly now: number;
		readonly elapsed: number;
		readonly live: boolean;
		readonly complete: boolean;
		readonly trailingBacklog: number;
	},
): PacedTrack {
	const { now, elapsed, live, complete, trailingBacklog } = options;
	const length = text.length;
	const lastSample = previous.samples.at(-1);
	const arrived = !lastSample || lastSample.length !== length;
	const samples = arrived
		? [...previous.samples.filter((sample) => now - sample.at <= ARRIVAL_WINDOW_MS), { at: now, length }]
		: previous.samples;
	const lastArrivalAt = arrived ? now : previous.lastArrivalAt;
	const remaining = Math.max(0, length - previous.shown);
	const backlog = remaining + trailingBacklog;
	// 跟随到达速度，再叠加按积压摊开的分量：积压越大放得越快，追到尾部时仍保持跟随速度，不会越放越慢。
	const targetSpeed =
		Math.max(MIN_SPEED, estimateArrivalSpeed(samples, now) * CATCH_UP_RATIO) +
		backlog / (live ? LIVE_MAX_LAG_MS : FINAL_DRAIN_MS);
	const speed = previous.speed + (targetSpeed - previous.speed) * (1 - Math.exp(-elapsed / SPEED_SMOOTHING_MS));

	let shown = previous.shown;
	let heldSince = previous.heldSince;
	let budget = previous.carry + speed * elapsed;
	let waitingForData = false;

	if (shown < length) {
		if (budget >= 1) {
			const step = boundRevealEnd({
				text,
				revealed: shown,
				end: shown + Math.floor(budget),
				stalled: (complete && !arrived) || now - lastArrivalAt >= STREAMING_STALL_FLUSH_MS,
				heldMs: heldSince === null ? 0 : now - heldSince,
			});
			if (step) {
				heldSince = step.held ? (heldSince ?? now) : null;
				budget -= step.end - shown;
				shown = step.end;
			}
		}
	}

	if (shown >= length) {
		waitingForData = true;
		heldSince = null;
	}

	// 追平后等数据时不攒预算，否则下一批到达会被一次砸出；超前用掉的预算（对齐到词尾）按欠账慢慢还。
	const carry = waitingForData ? 0 : Math.min(Math.max(budget, -speed * 250), Math.max(speed * 400, 8));
	return {
		shown,
		shownText: text.slice(0, shown),
		speed,
		carry,
		samples,
		lastArrivalAt,
		heldSince,
	};
}

function baseState(target: RevealTarget, now: number): MessageRevealState {
	const thinkingTracks: Record<string, PacedTrack> = {};
	const cursor = unlockMainCursor(0, thinkingTracks, target, now);
	return {
		cursor,
		textTrack: createTrack(now),
		thinkingTracks,
		endedAt: target.live ? null : now,
		updatedAt: now,
	};
}

/** 把当前已到达的内容全部视为已显示。 */
export function revealAll(target: RevealTarget, now: number, previous?: MessageRevealState): MessageRevealState {
	const thinkingTracks: Record<string, PacedTrack> = {};
	for (const block of target.blocks) {
		if (block.type === "thinking" && target.paceThinking) {
			thinkingTracks[block.id] = createTrack(now, block.text.length, block.text, block.text.length);
		}
	}
	const last = target.blocks.at(-1);
	const tailIsText = last?.type === "text";
	const cursor = tailIsText ? target.blocks.length - 1 : target.blocks.length;
	const textTrack = tailIsText ? createTrack(now, last.text.length, last.text, last.text.length) : createTrack(now);
	return {
		cursor,
		textTrack,
		thinkingTracks,
		endedAt: target.live ? null : (previous?.endedAt ?? now),
		updatedAt: now,
	};
}

/**
 * 开始为一条回复放字。已有内容很少（刚开始生成）就从头放，避免第一段整块出现；
 * 已有大量内容（切回正在运行的会话）则视为已显示，只放之后到达的部分。
 */
export function startReveal(target: RevealTarget, now: number): MessageRevealState {
	if (totalPacedLength(target) > START_PACE_MAX_CHARS) return revealAll(target, now);
	return baseState(target, now);
}

/**
 * 回复所在的组件挂载（或重新挂载）时的起点：切回正在运行的会话、滚回视野时，
 * 离开期间到达的内容一律视为已显示，只放之后到达的部分。
 *
 * 没有旧进度时，只有刚开始生成（至多一个 block）才从头放，避免首段整块出现。
 */
export function resumeReveal(
	previous: MessageRevealState | null,
	target: RevealTarget,
	now: number,
): MessageRevealState {
	if (previous || target.blocks.length > 1) return revealAll(target, now, previous ?? undefined);
	return startReveal(target, now);
}

/** 还有没显示出来的内容（正文或仍在推进的思考）。 */
export function isRevealPending(state: MessageRevealState, target: RevealTarget): boolean {
	if (state.cursor < target.blocks.length) {
		if (state.cursor < target.blocks.length - 1) return true;
		const block = target.blocks[state.cursor];
		if (!block) return false;
		if (block.type === "text") {
			if (state.textTrack.shown < block.text.length) return true;
		} else {
			return true;
		}
	}
	if (!target.paceThinking) return false;
	const unlockedLimit = Math.min(state.cursor, target.blocks.length);
	for (let index = 0; index < unlockedLimit; index++) {
		const block = target.blocks[index];
		if (!block || block.type !== "thinking") continue;
		const track = state.thinkingTracks[block.id];
		if (track && track.shown < block.text.length) return true;
	}
	return false;
}

/** 宿主改写了已显示的内容（不是追加）：不再按节奏放，直接对齐。 */
function isConsistent(state: MessageRevealState, target: RevealTarget): boolean {
	if (target.blocks.length === 0) {
		return state.cursor === 0 && state.textTrack.shown === 0 && Object.keys(state.thinkingTracks).length === 0;
	}
	if (state.cursor > target.blocks.length) return false;
	if (state.cursor < target.blocks.length) {
		const block = target.blocks[state.cursor];
		if (!block) return false;
		if (block.type === "text") {
			if (block.text.length < state.textTrack.shown || !block.text.startsWith(state.textTrack.shownText)) {
				return false;
			}
		} else if (state.textTrack.shown !== 0 || state.textTrack.shownText !== "") {
			return false;
		}
	}
	const unlockedLimit = Math.min(state.cursor, target.blocks.length);
	for (let index = 0; index < unlockedLimit; index++) {
		const block = target.blocks[index];
		if (!block || block.type !== "thinking") continue;
		const track = state.thinkingTracks[block.id];
		if (!track) continue;
		if (block.text.length < track.shown || !block.text.startsWith(track.shownText)) return false;
	}
	return true;
}

/** 推进一帧：解锁不阻塞主流程的块，并并行推进主流程正文与各思考轨道。 */
export function stepReveal(previous: MessageRevealState, target: RevealTarget, now: number): MessageRevealState {
	if (!isConsistent(previous, target)) return revealAll(target, now, previous);

	const endedAt = target.live ? null : (previous.endedAt ?? now);
	const stateWithEnd: MessageRevealState = { ...previous, endedAt };
	const backlog = remainingPacedLength(stateWithEnd, target);
	if (backlog > SNAP_BACKLOG_CHARS || (endedAt !== null && now - endedAt > FINAL_DRAIN_DEADLINE_MS)) {
		return revealAll(target, now, stateWithEnd);
	}

	const elapsed = Math.min(MAX_FRAME_MS, Math.max(0, now - previous.updatedAt));
	const thinkingTracks: Record<string, PacedTrack> = { ...previous.thinkingTracks };
	let cursor = unlockMainCursor(previous.cursor, thinkingTracks, target, now);
	let textTrack = cursor === previous.cursor ? previous.textTrack : createTrack(now);
	const last = target.blocks.length - 1;

	// 推进主流程（text 块顺序放出；放完后立即解锁后面的非逐字块与 thinking 块）。
	for (let guard = 0; guard <= target.blocks.length; guard++) {
		const block = target.blocks[cursor];
		if (!block) break;
		if (block.type !== "text") {
			cursor = unlockMainCursor(cursor, thinkingTracks, target, now);
			textTrack = createTrack(now);
			continue;
		}
		let trailingTextBacklog = 0;
		for (let index = cursor + 1; index < target.blocks.length; index++) {
			const later = target.blocks[index];
			if (later?.type === "text") trailingTextBacklog += later.text.length;
		}
		textTrack = advanceTrack(textTrack, block.text, {
			now,
			elapsed,
			live: target.live,
			complete: cursor < last || !target.live,
			trailingBacklog: trailingTextBacklog,
		});
		if (textTrack.shown < block.text.length) break;
		if (cursor >= last) break;
		cursor = unlockMainCursor(cursor + 1, thinkingTracks, target, now);
		textTrack = createTrack(now);
	}

	// 并行推进所有已解锁的 thinking 轨道。
	if (target.paceThinking) {
		const unlockedLimit = Math.min(cursor, target.blocks.length);
		for (let index = 0; index < unlockedLimit; index++) {
			const block = target.blocks[index];
			if (!block || block.type !== "thinking") continue;
			const existing = thinkingTracks[block.id];
			if (!existing) continue;
			thinkingTracks[block.id] = advanceTrack(existing, block.text, {
				now,
				elapsed,
				live: target.live,
				complete: index < last || !target.live,
				trailingBacklog: 0,
			});
		}
	}

	return {
		cursor,
		textTrack,
		thinkingTracks,
		endedAt,
		updatedAt: now,
	};
}

function selectRevealingThinkingId(state: MessageRevealState, target: RevealTarget): string | null {
	if (!target.paceThinking) return null;
	const unlockedLimit = Math.min(state.cursor, target.blocks.length);
	for (let index = unlockedLimit - 1; index >= 0; index--) {
		const block = target.blocks[index];
		if (!block || block.type !== "thinking") continue;
		const track = state.thinkingTracks[block.id];
		if (track && track.shown > 0 && track.shown < block.text.length) return block.id;
	}
	return null;
}

export function toRevealView(state: MessageRevealState, target: RevealTarget): RevealView {
	const thinkingShown: Record<string, number> = {};
	if (target.paceThinking) {
		const unlockedLimit = Math.min(state.cursor, target.blocks.length);
		for (let index = 0; index < unlockedLimit; index++) {
			const block = target.blocks[index];
			if (!block || block.type !== "thinking") continue;
			const track = state.thinkingTracks[block.id];
			if (track) thinkingShown[block.id] = track.shown;
		}
	}
	return {
		cursor: state.cursor,
		shown: state.textTrack.shown,
		thinkingShown,
		liveThinkingId: selectRevealingThinkingId(state, target),
		pending: isRevealPending(state, target),
	};
}

export function isSameRevealView(left: RevealView | null, right: RevealView | null): boolean {
	if (left === right) return true;
	if (!left || !right) return false;
	if (
		left.cursor !== right.cursor ||
		left.shown !== right.shown ||
		left.liveThinkingId !== right.liveThinkingId ||
		left.pending !== right.pending
	) {
		return false;
	}
	const leftKeys = Object.keys(left.thinkingShown);
	const rightKeys = Object.keys(right.thinkingShown);
	if (leftKeys.length !== rightKeys.length) return false;
	for (const key of leftKeys) {
		if (left.thinkingShown[key] !== right.thinkingShown[key]) return false;
	}
	return true;
}

/** 下一次提交放字前至少等多久。 */
export function revealCommitInterval(state: MessageRevealState, target: RevealTarget): number {
	let maxLength = 0;
	const current = target.blocks[state.cursor];
	if (current?.type === "text" && state.textTrack.shown < current.text.length) {
		maxLength = Math.max(maxLength, current.text.length);
	}
	if (target.paceThinking) {
		const unlockedLimit = Math.min(state.cursor, target.blocks.length);
		for (let index = 0; index < unlockedLimit; index++) {
			const block = target.blocks[index];
			if (!block || block.type !== "thinking") continue;
			const track = state.thinkingTracks[block.id];
			if (track && track.shown < block.text.length) {
				maxLength = Math.max(maxLength, block.text.length);
			}
		}
	}
	return maxLength > LONG_BLOCK_CHARS ? LONG_BLOCK_COMMIT_INTERVAL_MS : COMMIT_INTERVAL_MS;
}

/**
 * 按显示进度截出界面该看到的 blocks：
 * - 游标之前：工具调用等原样保留，thinking 块按各自的 `thinkingShown` 截断（未放出任何字时不出现）；
 * - 游标处：正在放出的 text 块截到 `view.shown`（未放出任何字时不出现）；
 * - 游标之后：尚未轮到，不显示。
 * 全部完整显示时直接返回原数组。`reusePartial` 让同一进度复用同一个截断对象，保持下游 memo 有效。
 */
export function selectRevealedBlocks(
	blocks: readonly ContentBlock[],
	view: RevealView,
	paceThinking: boolean,
	reusePartial?: (block: ContentBlock, shown: number) => ContentBlock,
): readonly ContentBlock[] {
	if (blocks.length === 0) return blocks;
	const limit = Math.min(view.cursor, blocks.length);
	const visible: ContentBlock[] = [];
	let allUnchanged = true;

	for (let index = 0; index < limit; index++) {
		const block = blocks[index];
		if (!block) continue;
		if (block.type === "thinking" && paceThinking && block.id in view.thinkingShown) {
			const shown = view.thinkingShown[block.id] ?? 0;
			if (shown >= block.text.length) {
				visible.push(block);
			} else {
				allUnchanged = false;
				if (shown > 0) {
					visible.push(reusePartial ? reusePartial(block, shown) : truncateBlock(block, shown));
				}
			}
			continue;
		}
		visible.push(block);
	}

	if (view.cursor < blocks.length) {
		const current = blocks[view.cursor];
		if (current?.type === "text") {
			if (view.shown >= current.text.length) {
				visible.push(current);
			} else {
				allUnchanged = false;
				if (view.shown > 0) {
					visible.push(reusePartial ? reusePartial(current, view.shown) : truncateBlock(current, view.shown));
				}
			}
		} else if (current) {
			visible.push(current);
		}
	}

	if (allUnchanged && visible.length === blocks.length) return blocks;
	return visible;
}

export function truncateBlock(block: ContentBlock, shown: number): ContentBlock {
	if (block.type !== "text" && block.type !== "thinking") return block;
	return { ...block, text: block.text.slice(0, shown) };
}
