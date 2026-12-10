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
 * - 按顺序放出：前一个 block 没放完，后一个不显示。工具卡等不可逐字放出的 block 放到它时整块出现。
 * - 思考放完后停留片刻再交给下一个 block，让用户看到思考的结尾，再收起。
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

export interface MessageRevealState {
	/** 正在放出的 block 下标；它之前的 block 已经完整显示。 */
	readonly cursor: number;
	/** `blocks[cursor]` 已显示的字符数（只对逐字放出的 block 有意义）。 */
	readonly shown: number;
	/** 已显示的前缀，用来发现宿主改写了内容（不是追加）。 */
	readonly shownText: string;
	/** 当前放出速度（字符/毫秒），平滑变化。 */
	readonly speed: number;
	/** 上一帧没用完（或超前用掉）的字符预算。 */
	readonly carry: number;
	readonly samples: readonly ArrivalSample[];
	readonly lastArrivalAt: number;
	readonly heldSince: number | null;
	/** 思考放完后的停留截止时间。 */
	readonly dwellUntil: number | null;
	/** 数据结束的时刻；直播中为 null。 */
	readonly endedAt: number | null;
	readonly updatedAt: number;
}

/** 界面需要的部分：显示到哪里、是否还有没放出的内容。 */
export interface RevealView {
	readonly cursor: number;
	readonly shown: number;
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
/** 思考放完后的停留时间。 */
export const THINKING_DWELL_MS = 360;
/** 每帧放字提交的最小间隔；长 block 降频，控制尾块 markdown 的解析次数。 */
const COMMIT_INTERVAL_MS = 33;
const LONG_BLOCK_COMMIT_INTERVAL_MS = 66;
const LONG_BLOCK_CHARS = 8000;

function pacedLength(block: ContentBlock | undefined, paceThinking: boolean): number | null {
	if (!block) return null;
	if (block.type === "text") return block.text.length;
	if (block.type === "thinking" && paceThinking) return block.text.length;
	return null;
}

function pacedText(block: ContentBlock): string {
	return block.type === "text" || block.type === "thinking" ? block.text : "";
}

function totalPacedLength(target: RevealTarget): number {
	let total = 0;
	for (const block of target.blocks) total += pacedLength(block, target.paceThinking) ?? 0;
	return total;
}

function remainingPacedLength(state: MessageRevealState, target: RevealTarget): number {
	let remaining = 0;
	for (let index = state.cursor; index < target.blocks.length; index++) {
		const length = pacedLength(target.blocks[index], target.paceThinking) ?? 0;
		remaining += index === state.cursor ? Math.max(0, length - state.shown) : length;
	}
	return remaining;
}

function estimateArrivalSpeed(samples: readonly ArrivalSample[], now: number): number {
	const first = samples.find((sample) => now - sample.at <= ARRIVAL_WINDOW_MS) ?? samples[0];
	const last = samples.at(-1);
	if (!first || !last || last.at - first.at < 50 || last.length <= first.length) return DEFAULT_SPEED;
	return (last.length - first.length) / (last.at - first.at);
}

function baseState(target: RevealTarget, now: number): MessageRevealState {
	return {
		cursor: 0,
		shown: 0,
		shownText: "",
		speed: DEFAULT_SPEED,
		carry: 0,
		samples: [{ at: now, length: 0 }],
		lastArrivalAt: now,
		heldSince: null,
		dwellUntil: null,
		endedAt: target.live ? null : now,
		updatedAt: now,
	};
}

/** 把当前已到达的内容全部视为已显示。 */
export function revealAll(target: RevealTarget, now: number, previous?: MessageRevealState): MessageRevealState {
	const cursor = Math.max(0, target.blocks.length - 1);
	const block = target.blocks[cursor];
	const length = pacedLength(block, target.paceThinking) ?? 0;
	return {
		...(previous ?? baseState(target, now)),
		cursor,
		shown: length,
		shownText: block && length > 0 ? pacedText(block) : "",
		carry: 0,
		samples: [{ at: now, length: totalPacedLength(target) }],
		lastArrivalAt: now,
		heldSince: null,
		dwellUntil: null,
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
 * 不能沿用离开时的旧进度接着放：工具调用不计放字长度，积压的字数达不到直接对齐的门槛，
 * 一串「工具 + 短思考」会按思考的停留时间逐段重放一遍。没有旧进度时，只有刚开始生成
 * （至多一个 block）才从头放，避免首段整块出现。
 */
export function resumeReveal(
	previous: MessageRevealState | null,
	target: RevealTarget,
	now: number,
): MessageRevealState {
	if (previous || target.blocks.length > 1) return revealAll(target, now, previous ?? undefined);
	return startReveal(target, now);
}

/** 还有没显示出来的内容（或思考仍在停留）。 */
export function isRevealPending(state: MessageRevealState, target: RevealTarget): boolean {
	if (state.cursor < target.blocks.length - 1) return true;
	const length = pacedLength(target.blocks[state.cursor], target.paceThinking);
	return length !== null && state.shown < length;
}

/** 宿主改写了已显示的内容（不是追加）：不再按节奏放，直接对齐。 */
function isConsistent(state: MessageRevealState, target: RevealTarget): boolean {
	if (target.blocks.length === 0) return state.cursor === 0 && state.shown === 0;
	if (state.cursor >= target.blocks.length) return false;
	const block = target.blocks[state.cursor];
	if (!block) return false;
	const length = pacedLength(block, target.paceThinking);
	if (length === null) return state.shown === 0 || state.shownText === "";
	return length >= state.shown && pacedText(block).startsWith(state.shownText);
}

/** 推进一帧：记录到达、更新速度、按预算放字，必要时跨到下一个 block。 */
export function stepReveal(previous: MessageRevealState, target: RevealTarget, now: number): MessageRevealState {
	if (!isConsistent(previous, target)) return revealAll(target, now, previous);

	const total = totalPacedLength(target);
	const lastSample = previous.samples.at(-1);
	const arrived = !lastSample || lastSample.length !== total;
	const samples = arrived
		? [...previous.samples.filter((sample) => now - sample.at <= ARRIVAL_WINDOW_MS), { at: now, length: total }]
		: previous.samples;
	const lastArrivalAt = arrived ? now : previous.lastArrivalAt;
	const endedAt = target.live ? null : (previous.endedAt ?? now);
	const state: MessageRevealState = { ...previous, samples, lastArrivalAt, endedAt };

	const backlog = remainingPacedLength(state, target);
	if (backlog > SNAP_BACKLOG_CHARS || (endedAt !== null && now - endedAt > FINAL_DRAIN_DEADLINE_MS)) {
		return revealAll(target, now, state);
	}

	const elapsed = Math.min(MAX_FRAME_MS, Math.max(0, now - previous.updatedAt));
	// 跟随到达速度，再叠加按积压摊开的分量：积压越大放得越快，追到尾部时仍保持跟随速度，不会越放越慢。
	const targetSpeed =
		Math.max(MIN_SPEED, estimateArrivalSpeed(samples, now) * CATCH_UP_RATIO) +
		backlog / (target.live ? LIVE_MAX_LAG_MS : FINAL_DRAIN_MS);
	const speed = previous.speed + (targetSpeed - previous.speed) * (1 - Math.exp(-elapsed / SPEED_SMOOTHING_MS));

	let { cursor, shown, heldSince, dwellUntil } = state;
	let budget = previous.carry + speed * elapsed;
	let waitingForData = false;
	const last = target.blocks.length - 1;

	for (let guard = 0; guard <= target.blocks.length; guard++) {
		const block = target.blocks[cursor];
		if (!block) {
			waitingForData = true;
			break;
		}
		const length = pacedLength(block, target.paceThinking);
		if (length !== null && shown < length) {
			if (budget < 1) break;
			const complete = cursor < last || !target.live;
			const step = boundRevealEnd({
				text: pacedText(block),
				revealed: shown,
				end: shown + Math.floor(budget),
				stalled: complete || now - lastArrivalAt >= STREAMING_STALL_FLUSH_MS,
				heldMs: heldSince === null ? 0 : now - heldSince,
			});
			if (!step) break;
			heldSince = step.held ? (heldSince ?? now) : null;
			budget -= step.end - shown;
			shown = step.end;
			if (shown < length) break;
		}
		// 当前 block 已完整显示。
		if (cursor >= last) {
			waitingForData = true;
			break;
		}
		if (block.type === "thinking" && length !== null) {
			dwellUntil ??= now + THINKING_DWELL_MS;
			if (now < dwellUntil) break;
		}
		cursor += 1;
		shown = 0;
		heldSince = null;
		dwellUntil = null;
	}

	const block = target.blocks[cursor];
	const pacedBlock = pacedLength(block, target.paceThinking) !== null;
	// 追平后等数据时不攒预算，否则下一批到达会被一次砸出；超前用掉的预算（对齐到词尾）按欠账慢慢还。
	const carry = waitingForData ? 0 : Math.min(Math.max(budget, -speed * 250), Math.max(speed * 400, 8));
	return {
		...state,
		cursor,
		shown,
		shownText: block && pacedBlock ? pacedText(block).slice(0, shown) : "",
		speed,
		carry,
		heldSince,
		dwellUntil,
		updatedAt: now,
	};
}

export function toRevealView(state: MessageRevealState, target: RevealTarget): RevealView {
	return { cursor: state.cursor, shown: state.shown, pending: isRevealPending(state, target) };
}

export function isSameRevealView(left: RevealView | null, right: RevealView | null): boolean {
	if (left === right) return true;
	if (!left || !right) return false;
	return left.cursor === right.cursor && left.shown === right.shown && left.pending === right.pending;
}

/** 下一次提交放字前至少等多久。 */
export function revealCommitInterval(state: MessageRevealState, target: RevealTarget): number {
	const length = pacedLength(target.blocks[state.cursor], target.paceThinking) ?? 0;
	return length > LONG_BLOCK_CHARS ? LONG_BLOCK_COMMIT_INTERVAL_MS : COMMIT_INTERVAL_MS;
}

/**
 * 按显示进度截出界面该看到的 blocks：游标之前的原样保留（工具状态等后续更新照常生效），
 * 游标处的正文/思考截到已显示的长度（还没显示任何字就不出现），之后的都不显示。
 * 全部显示时返回原数组。`reusePartial` 让同一进度复用同一个截断对象，保持下游 memo 有效。
 */
export function selectRevealedBlocks(
	blocks: readonly ContentBlock[],
	view: RevealView,
	paceThinking: boolean,
	reusePartial?: (block: ContentBlock, shown: number) => ContentBlock,
): readonly ContentBlock[] {
	if (blocks.length === 0) return blocks;
	const cursor = Math.min(view.cursor, blocks.length - 1);
	const block = blocks[cursor];
	if (!block) return blocks;
	const length = pacedLength(block, paceThinking);
	const fullyShown = length === null || view.shown >= length;
	if (cursor === blocks.length - 1 && fullyShown) return blocks;
	const visible = blocks.slice(0, cursor);
	if (fullyShown) visible.push(block);
	else if (view.shown > 0) {
		visible.push(reusePartial ? reusePartial(block, view.shown) : truncateBlock(block, view.shown));
	}
	return visible;
}

export function truncateBlock(block: ContentBlock, shown: number): ContentBlock {
	if (block.type !== "text" && block.type !== "thinking") return block;
	return { ...block, text: block.text.slice(0, shown) };
}
