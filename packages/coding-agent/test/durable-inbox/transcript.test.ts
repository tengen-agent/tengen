import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { ConversationTranscript, type ConversationView, type Cursor, type EntryId } from "@earendil-works/pi-durable";
import { expect, it } from "vitest";
import { gate, memorySession } from "./memory-session.js";

it("watch 只取末 50 条；重连超出窗口后分页补齐中间缺口和开头，结果与全量游标读取一致", async () => {
	const { root, faux } = await memorySession([]);
	const committed: EntryId[] = [];
	async function append(count: number) {
		for (let n = 0; n < count; n++) {
			const write = await root.submit(
				{ type: "write", entry: { kind: "tengen.note", data: committed.length } },
				context,
			);
			const record = await write.wait(context);
			if (record.type !== "write" || record.status !== "done") throw new Error("Expected a committed note");
			committed.push(record.entry);
		}
	}
	const transcript = new ConversationTranscript((query, limit, ctx) => root.entries(query, limit, undefined, ctx), {
		pageSize: 11,
	});
	await append(67);
	const first = await root.watch(context);
	try {
		expect(first.value.entries.map(({ id }) => id)).toEqual(committed.slice(-50));
		expect(first.value.before).toBe(committed[16]);
		expect(transcript.merge(first.value).items[0]).toEqual({ kind: "earlier" });
		const advanced = gate<ConversationView>();
		first.start(async (call) => {
			if (call.kind === "value") advanced.release(call.value);
		});
		await append(1);
		transcript.merge(await advanced.reached);
		expect(transcript.newest).toBe(committed[67]);
	} finally {
		await first.stop();
	}
	await append(114);
	const reconnect = await root.watch(context, transcript.resume);
	try {
		expect(reconnect.value.entries.map(({ id }) => id)).toEqual(committed.slice(-50));
		let view = transcript.merge(reconnect.value);
		expect(view.items.filter((item) => item.kind === "gap")).toEqual([
			{ kind: "gap", after: committed[67], upTo: committed[132] },
		]);
		// 起始缺 17 条，中间缺 64 条；按页读取并限制迭代，避免接口退化后无限请求。
		for (let page = 0; page < 6; page++) {
			const gap = view.items.find((item) => item.kind === "gap");
			if (!gap) throw new Error("Gap disappeared before all pages were loaded");
			view = await transcript.fillGap(gap, context);
		}
		for (let page = 0; page < 2; page++) view = await transcript.loadEarlier(context);
		const ids: EntryId[] = [];
		let cursor: Cursor | undefined;
		do {
			const page = await root.entries({ order: "ascending" }, 23, cursor, context);
			ids.push(...page.items.map(({ id }) => id));
			cursor = page.next;
		} while (cursor !== undefined && ids.length < committed.length);
		expect(cursor).toBeUndefined();
		expect(ids).toEqual(committed);
		expect(view.items.map((item) => (item.kind === "entry" ? [item.entry.id, item.entry.data] : item.kind))).toEqual(
			ids.map((id, n) => [id, n]),
		);
		expect(faux.state.callCount).toBe(0);
	} finally {
		await reconnect.stop();
	}
});
