import type { ContentBlock } from "@shared/conversation";
import { describe, expect, it } from "vitest";
import {
	isRevealPending,
	type MessageRevealState,
	type RevealTarget,
	resumeReveal,
	SNAP_BACKLOG_CHARS,
	START_PACE_MAX_CHARS,
	selectRevealedBlocks,
	startReveal,
	stepReveal,
	toRevealView,
} from "./message-reveal";

const FRAME_MS = 33;
const THINKING = "思考".repeat(150);
const ANSWER = "The answer explains every step in plain words for the reader. ".repeat(4);

function thinking(text: string, id = "th-1"): ContentBlock {
	return { type: "thinking", id, text };
}

function text(value: string, id = "tx-1"): ContentBlock {
	return { type: "text", id, text: value };
}

function tool(id = "tc-1"): ContentBlock {
	return { type: "tool_call", toolCallId: id, toolName: "read", args: {}, status: "pending" };
}

function target(blocks: readonly ContentBlock[], live = true, paceThinking = true): RevealTarget {
	return { blocks, live, paceThinking };
}

/** 逐帧推进，返回每帧界面看到的 blocks。 */
function run(
	state: MessageRevealState,
	input: RevealTarget,
	from: number,
	frames: number,
): { state: MessageRevealState; now: number; seen: (readonly ContentBlock[])[] } {
	let current = state;
	let now = from;
	const seen: (readonly ContentBlock[])[] = [];
	for (let frame = 0; frame < frames; frame++) {
		now += FRAME_MS;
		current = stepReveal(current, input, now);
		seen.push(selectRevealedBlocks(input.blocks, toRevealView(current, input), input.paceThinking));
	}
	return { state: current, now, seen };
}

function shownLength(blocks: readonly ContentBlock[]): number {
	return blocks.reduce(
		(total, block) => total + (block.type === "text" || block.type === "thinking" ? block.text.length : 0),
		0,
	);
}

describe("message reveal pacing", () => {
	it("给正在生成的回复从零开始放字：大块思考不会整段出现，而是逐帧增长并在有界时间内追平", () => {
		const input = target([thinking(THINKING)]);
		const start = startReveal(input, 0);
		expect(selectRevealedBlocks(input.blocks, toRevealView(start, input), true)).toEqual([]);

		const { state, seen } = run(start, input, 0, 75);
		const lengths = seen.map(shownLength);
		expect(lengths[0]).toBeLessThan(20);
		for (let index = 1; index < lengths.length; index++) {
			expect(lengths[index]).toBeGreaterThanOrEqual(lengths[index - 1] as number);
			// 每帧只多出一小段，不会一次砸出大块。
			expect((lengths[index] as number) - (lengths[index - 1] as number)).toBeLessThan(40);
		}
		expect(shownLength(seen.at(-1) ?? [])).toBe(THINKING.length);
		expect(isRevealPending(state, input)).toBe(false);
	});

	it("思考放出过程中出现正文时，思考与正文同时逐帧推进，两者放完后才结束 pending", () => {
		const input = target([thinking(THINKING), text(ANSWER)]);
		const start = startReveal(input, 0);
		const { state, seen } = run(start, input, 0, 80);

		const bothAdvancing = seen.some((blocks) => {
			const th = blocks[0];
			const tx = blocks[1];
			return (
				th?.type === "thinking" &&
				th.text.length > 0 &&
				th.text.length < THINKING.length &&
				tx?.type === "text" &&
				tx.text.length > 0 &&
				tx.text.length < ANSWER.length
			);
		});
		expect(bothAdvancing).toBe(true);
		expect(seen.at(-1)).toBe(input.blocks);
		expect(isRevealPending(state, input)).toBe(false);
	});

	it("思考放出过程中出现工具调用时，工具调用立即显示，同时思考继续逐帧推进并在放完前保持 liveThinkingId", () => {
		const initial = target([thinking(THINKING)]);
		const partway = run(startReveal(initial, 0), initial, 0, 5);
		const beforeTool = partway.seen.at(-1) ?? [];
		expect(beforeTool[0]?.type).toBe("thinking");
		expect(shownLength(beforeTool)).toBeLessThan(THINKING.length);

		const withTool = target([thinking(THINKING), tool("tc-edit")]);
		const firstStep = stepReveal(partway.state, withTool, partway.now + FRAME_MS);
		const firstView = toRevealView(firstStep, withTool);
		const firstVisible = selectRevealedBlocks(withTool.blocks, firstView, true);
		expect(firstVisible.map((block) => block.type)).toEqual(["thinking", "tool_call"]);
		expect(firstVisible[0]?.type === "thinking" ? firstVisible[0].text.length : 0).toBeLessThan(THINKING.length);
		expect(firstView.liveThinkingId).toBe("th-1");

		const finished = run(firstStep, withTool, partway.now + FRAME_MS, 80);
		expect(finished.seen.at(-1)).toBe(withTool.blocks);
		expect(toRevealView(finished.state, withTool).liveThinkingId).toBeNull();
		expect(isRevealPending(finished.state, withTool)).toBe(false);
	});

	it("思考过程中同时出现工具调用与正文输出时，三者同时显示推进", () => {
		const initial = target([thinking(THINKING)]);
		const partway = run(startReveal(initial, 0), initial, 0, 5);
		const combined = target([thinking(THINKING), tool("tc-edit"), text(ANSWER)]);
		const { state, seen } = run(partway.state, combined, partway.now, 80);

		const allThreeVisible = seen.some((blocks) => {
			const th = blocks[0];
			const tc = blocks[1];
			const tx = blocks[2];
			return (
				th?.type === "thinking" &&
				th.text.length > 0 &&
				th.text.length < THINKING.length &&
				tc?.type === "tool_call" &&
				tc.toolCallId === "tc-edit" &&
				tx?.type === "text" &&
				tx.text.length > 0 &&
				tx.text.length < ANSWER.length
			);
		});
		expect(allThreeVisible).toBe(true);
		expect(seen.at(-1)).toBe(combined.blocks);
		expect(isRevealPending(state, combined)).toBe(false);
	});

	it("思考后面已有工具调用时，若交错追加新思考内容，该思考块继续平滑放出而不重置工具调用", () => {
		const first = target([thinking("先检查文件。"), tool("tc-edit")]);
		const caughtUp = run(startReveal(first, 0), first, 0, 40);
		expect(caughtUp.seen.at(-1)).toBe(first.blocks);

		const appended = target([thinking(`先检查文件。${THINKING}`), tool("tc-edit")]);
		const next = stepReveal(caughtUp.state, appended, caughtUp.now + FRAME_MS);
		const view = toRevealView(next, appended);
		const visible = selectRevealedBlocks(appended.blocks, view, true);
		expect(visible.map((block) => block.type)).toEqual(["thinking", "tool_call"]);
		expect(visible[0]?.type === "thinking" ? visible[0].text.length : 0).toBeLessThan(
			"先检查文件。".length + THINKING.length,
		);
		expect(view.liveThinkingId).toBe("th-1");
	});

	it("数据结束后剩余内容加速放完，最迟在截止时间内全部显示", () => {
		const live = target([text(ANSWER)]);
		const start = run(startReveal(live, 0), live, 0, 3);
		expect(shownLength(start.seen.at(-1) ?? [])).toBeLessThan(ANSWER.length);

		const ended = target(live.blocks, false);
		const { state, seen } = run(start.state, ended, start.now, Math.ceil(1500 / FRAME_MS) + 2);
		expect(shownLength(seen.at(-1) ?? [])).toBe(ANSWER.length);
		expect(isRevealPending(state, ended)).toBe(false);
		// 不是结束瞬间一次放完。
		expect(shownLength(seen[0] ?? [])).toBeLessThan(ANSWER.length);
	});

	it("追平后等待新数据时不攒预算，下一批到达仍按节奏放出", () => {
		const first = target([text("Hello there. ")]);
		const caughtUp = run(startReveal(first, 0), first, 0, 40);
		expect(shownLength(caughtUp.seen.at(-1) ?? [])).toBe("Hello there. ".length);

		const idle = run(caughtUp.state, first, caughtUp.now, 60);
		const more = target([text(`Hello there. ${ANSWER}`)]);
		const next = stepReveal(idle.state, more, idle.now + FRAME_MS);
		const visible = selectRevealedBlocks(more.blocks, toRevealView(next, more), true);
		expect(shownLength(visible)).toBeLessThan("Hello there. ".length + 30);
	});

	it("工具卡等不能逐字放出的 block 轮到时整块出现，已显示的 block 保持原对象", () => {
		const answer = text("Let me read the file.");
		const call = tool();
		const input = target([answer, call]);
		const { seen } = run(startReveal(input, 0), input, 0, 60);
		const last = seen.at(-1) ?? [];
		expect(last).toBe(input.blocks);
		expect(seen.some((blocks) => blocks.length === 1 && blocks[0]?.type === "text")).toBe(true);
	});

	it("不显示思考时思考不占用放字时间，后面的正文立即开始放", () => {
		const input = target([thinking(THINKING), text(ANSWER)], true, false);
		const { seen } = run(startReveal(input, 0), input, 0, 3);
		const visible = seen.at(-1) ?? [];
		expect(visible[0]).toBe(input.blocks[0]);
		expect(visible[1]?.type).toBe("text");
	});

	it("切回正在运行的会话（已有大量内容）或积压过大时直接对齐，不重放", () => {
		const long = target([text("x ".repeat(START_PACE_MAX_CHARS))]);
		const resumed = startReveal(long, 0);
		expect(selectRevealedBlocks(long.blocks, toRevealView(resumed, long), true)).toBe(long.blocks);

		const small = target([text("start ")]);
		const begun = run(startReveal(small, 0), small, 0, 1).state;
		const burst = target([text(`start ${"y ".repeat(SNAP_BACKLOG_CHARS)}`)]);
		const snapped = stepReveal(begun, burst, 100);
		expect(selectRevealedBlocks(burst.blocks, toRevealView(snapped, burst), true)).toBe(burst.blocks);
	});

	it("重新挂载时对齐到离开期间到达的全部内容：工具与短思考不按停留时间逐段重放，之后到达的仍按节奏放出", () => {
		const before = target([thinking(THINKING)]);
		const partway = run(startReveal(before, 0), before, 0, 5);
		const arrived = [
			thinking(THINKING),
			tool("tc-1"),
			thinking("再看一个文件。", "th-2"),
			tool("tc-2"),
			thinking("确认结论。", "th-3"),
			text(ANSWER),
		];
		const away = target(arrived);
		const back = partway.now + 60_000;

		const resumed = resumeReveal(partway.state, away, back);
		expect(selectRevealedBlocks(away.blocks, toRevealView(resumed, away), true)).toBe(away.blocks);
		expect(isRevealPending(resumed, away)).toBe(false);

		const later = target([...arrived.slice(0, -1), text(`${ANSWER}${ANSWER}`)]);
		const next = stepReveal(resumed, later, back + FRAME_MS);
		const visible = selectRevealedBlocks(later.blocks, toRevealView(next, later), true);
		expect(shownLength(visible)).toBeGreaterThanOrEqual(shownLength(away.blocks));
		expect(shownLength(visible)).toBeLessThan(shownLength(later.blocks));
	});

	it("没有旧进度时：已有多个 block 直接对齐，刚开始生成的单个 block 仍从头放", () => {
		const resumed = target([thinking("先确认问题。"), text(ANSWER)]);
		const aligned = resumeReveal(null, resumed, 0);
		expect(selectRevealedBlocks(resumed.blocks, toRevealView(aligned, resumed), true)).toBe(resumed.blocks);

		const fresh = target([thinking(THINKING)]);
		const started = resumeReveal(null, fresh, 0);
		expect(selectRevealedBlocks(fresh.blocks, toRevealView(started, fresh), true)).toEqual([]);
	});

	it("已显示的内容被改写（不是追加）时直接对齐到新内容", () => {
		const original = target([text(ANSWER)]);
		const partway = run(startReveal(original, 0), original, 0, 10);
		const rewritten = target([text("A completely different answer.")]);
		const next = stepReveal(partway.state, rewritten, partway.now + FRAME_MS);
		expect(selectRevealedBlocks(rewritten.blocks, toRevealView(next, rewritten), true)).toBe(rewritten.blocks);
	});
});
