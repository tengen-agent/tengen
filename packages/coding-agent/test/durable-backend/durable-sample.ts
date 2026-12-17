import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { type AssistantMessage, createAssistantMessageEventStream } from "@tengen/ai";
import { isolatedHost, model } from "./isolated-host.js";

const turns = 10;
const text = "A".repeat(1024);

/** 单个冷进程的 S0 对照样本。离线计时包括静止副本及一致备份，重开使用新 Host。 */
export async function sampleDurableSession() {
	let calls = 0;
	const run = await isolatedHost((_, _context, options) => {
		calls++;
		assert.ok(calls <= turns + 1, "Unexpected model replay");
		const stream = createAssistantMessageEventStream();
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: { ...model.cost, input: 32, output: 256, totalTokens: 288, cost: { ...model.cost, total: 0 } },
			stopReason: "stop",
			timestamp: 1_700_000_000_000 + calls,
		};
		stream.push({ type: "start", partial: { ...message, content: [] } });
		stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
		if (calls <= turns) {
			stream.push({ type: "done", reason: "stop", message });
		} else {
			assert.ok(options?.signal);
			options.signal.addEventListener(
				"abort",
				() => stream.push({ type: "error", reason: "aborted", error: { ...message, stopReason: "aborted" } }),
				{ once: true },
			);
		}
		return stream;
	});
	try {
		const { sessionId } = run;
		const { host, sessionPath } = await run.open();
		const readyMs = performance.now();
		const initialBytes = (await stat(sessionPath)).size;
		let firstDeltaMs: number | undefined;
		let markReady!: () => void;
		const cancelReady = new Promise<void>((resolve) => {
			markReady = resolve;
		});
		const start = performance.now();
		host.subscribe(sessionId, (event) => {
			if (event.channel !== "assistant" || event.type !== "text_delta" || !event.delta) return;
			firstDeltaMs ??= performance.now() - start;
			if (calls === turns + 1) markReady();
		});
		for (let n = 0; n < turns; n++) {
			assert.equal((await host.prompt(sessionId, { text: `question-${n}` })).status, "completed");
		}
		assert.ok(firstDeltaMs !== undefined);
		const partial = host.prompt(sessionId, { text: "cancel" });
		let timeout: NodeJS.Timeout | undefined;
		try {
			await Promise.race([
				cancelReady,
				partial.then(() => assert.fail("Expected an active stream")),
				new Promise<never>((_, reject) => {
					timeout = setTimeout(() => reject(new Error("Missing partial output")), 5000);
				}),
			]);
		} finally {
			clearTimeout(timeout);
		}
		const cancelStart = performance.now();
		await host.abort(sessionId);
		assert.equal((await partial).status, "cancelled");
		const cancelMs = performance.now() - cancelStart;
		await run.close();
		// 同 S0 比较初始化和关闭后的主文件大小；不是峰值 WAL 或整个目录的占用。
		const growthBytes = (await stat(sessionPath)).size - initialBytes;
		const readStart = performance.now();
		const history = await run.readOffline(sessionPath);
		const historyMs = performance.now() - readStart;
		const recoveryStart = performance.now();
		const resumed = await run.open({ sessionPath });
		const view = resumed.host.attach(sessionId, () => undefined);
		const recoveryMs = performance.now() - recoveryStart;
		view.unsubscribe();
		assert.equal(
			history.filter((entry) => entry.type === "message" && entry.message.role === "user").length,
			turns + 1,
		);
		assert.deepEqual(view.history, history);
		assert.equal(calls, turns + 1);
		return {
			readyMs,
			firstDeltaMs,
			cancelMs,
			historyMs,
			recoveryMs,
			peakKiB: process.resourceUsage().maxRSS,
			growthBytes,
			calls,
		};
	} finally {
		await run.dispose();
	}
}
