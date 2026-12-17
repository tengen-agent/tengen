import { expect, it } from "vitest";
import { ReadCapacity } from "../../../src/coding/tools/read/read-capacity.js";

function gate() {
	let release!: () => void;
	const ready = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { ready, release };
}

it("全局与会话均有上限，取消排队项不占容量，其他会话可前进，失败后释放", async () => {
	const capacity = new ReadCapacity({ active: 2, queued: 2, perSession: 1, queuedPerSession: 1 });
	const a = capacity.session();
	const b = capacity.session();
	const c = capacity.session();
	const d = capacity.session();
	const log: string[] = [];
	const abort = new AbortController();
	const signal = new AbortController().signal;
	const first = gate();
	const other = gate();
	const started = gate();
	const blocked = { details: { code: "read_busy", retryable: true } };
	const one = a(signal, async () => {
		log.push("A");
		await first.ready;
	});
	const cancelled = a(abort.signal, async () => {
		log.push("cancelled");
	});
	await expect(a(signal, async () => {})).rejects.toMatchObject(blocked);
	const two = b(signal, async () => {
		log.push("B");
		started.release();
		await other.ready;
	});
	await started.ready;
	const third = c(signal, async () => {
		log.push("C");
		throw new Error("provider failure");
	});
	await expect(d(signal, async () => {})).rejects.toMatchObject(blocked);
	abort.abort();
	await expect(cancelled).rejects.toThrow("Operation aborted");
	const fourth = d(signal, async () => {
		log.push("D");
	});
	expect(log).toEqual(["A", "B"]);
	first.release();
	await expect(third).rejects.toThrow("provider failure");
	await fourth;
	expect(log).toEqual(["A", "B", "C", "D"]);
	other.release();
	await Promise.all([one, two]);
	await a(signal, async () => {
		log.push("again");
	});
	expect(log.at(-1)).toBe("again");
});
