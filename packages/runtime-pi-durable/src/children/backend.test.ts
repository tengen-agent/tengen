import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { type Context, createAssistantMessageEventStream } from "@tengen/ai";
import type { SessionEvent } from "@tengen/runtime-core";
import { expect, it, onTestFinished } from "vitest";
import { readDurableHistory } from "../index.js";
import type { ChildNotice } from "./contracts.js";
import { fixture, input, item, reply } from "./fixture.js";

async function workspace() {
	const directory = await mkdtemp(join(import.meta.dirname, ".host-"));
	onTestFinished(() => rm(directory, { recursive: true, force: true }));
	return directory;
}
it("RuntimeHost 父轮完结后子模型仍可交付，根历史不串线，重开不重发任务或通知", async () => {
	const directory = await workspace();
	const requests: Context[] = [];
	const events: SessionEvent[] = [];
	const notifications: ChildNotice[] = [];
	const child = createAssistantMessageEventStream();
	function create() {
		const run = fixture(
			directory,
			(_, context, options) => {
				requests.push(context);
				if (options?.sessionId !== "parent") return child;
				return requests.length === 1 ? reply({ action: "dispatch", tasks: [item] }) : reply("parent received");
			},
			{ onNotify: (batch) => notifications.push(...batch) },
		);
		onTestFinished(() => run.host.close());
		return run;
	}
	const first = create();
	const session = await first.open();
	const path = session.sessionPath!;
	session.subscribe((event) => events.push(event));
	const receipt = await session.prompt(input);
	expect(receipt.status).toBe("completed");
	await expect.poll(() => requests.length).toBe(3);
	const nested = requests.find((req) => req.systemPrompt?.includes("Bound child"));
	expect(nested?.tools).toEqual([]);
	expect(requests.find((req) => req.messages.at(-1)?.role === "toolResult")?.messages.at(-1)).toMatchObject({
		role: "toolResult",
		toolCallId: "delegate",
		isError: false,
	});
	expect(notifications).toEqual([]);
	for await (const event of reply("child reply")) child.push(event);
	await expect
		.poll(() => notifications)
		.toMatchObject([{ status: "completed", result_count: 1, finalText: "child reply" }]);
	expect(events.filter((event) => event.type === "conversation.turn.started")).toHaveLength(1);
	expect(events.filter((event) => event.type === "conversation.turn.completed")).toHaveLength(1);
	expect(events.filter((event) => event.type === "model.request.started")).toHaveLength(2);
	expect(session.readMessages().map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
	const history = session.readHistory();
	expect(JSON.stringify(history)).not.toContain("child reply");
	await first.host.close();
	expect(await readDurableHistory(directory, "parent", path)).toEqual(history);
	const next = await create().open(path);
	expect(next.readHistory()).toEqual(history);
	expect(await next.prompt(input)).toEqual(receipt);
	expect(requests).toHaveLength(3);
	expect(notifications).toHaveLength(1);
});

it("重开认领两批通知，首批宿主异常不影响后续批次和独立正文查询", async () => {
	const directory = await workspace();
	let children = 0;
	let action: Record<string, unknown> = { action: "dispatch", tasks: [item] };
	let observed = "";
	const respond = (context: Context) => {
		const last = context.messages.at(-1);
		if (last?.role === "user") return reply(action);
		if (last?.role === "toolResult" && last.content[0].type === "text") observed = last.content[0].text;
		return reply("read");
	};
	const first = fixture(directory, (_, context, options) =>
		options?.sessionId === "parent" ? respond(context) : reply(`child ${++children}`),
	);
	onTestFinished(() => first.host.close());
	const session = await first.open();
	const path = session.sessionPath!;
	const ids: string[] = [];
	for (const n of [1, 2]) {
		action = { action: "dispatch", tasks: [item] };
		await session.prompt({ text: `dispatch ${n}` });
		const id: string = JSON.parse(observed)[0].id;
		ids.push(id);
		action = { action: "result", id };
		await expect
			.poll(async () => {
				await session.prompt({ text: "read result" });
				return observed;
			})
			.toBe(`child ${n}`);
	}
	await first.host.close();
	const delivered: string[] = [];
	const failures: string[] = [];
	const next = fixture(directory, (_, context) => respond(context), {
		onNotify(batch) {
			if (batch[0].id === ids[0]) throw new Error("unavailable");
			delivered.push(batch[0].id);
		},
		onNotifyError(batch) {
			failures.push(batch[0].id);
		},
	});
	onTestFinished(() => next.host.close());
	const reopened = await next.open(path);
	expect(failures).toEqual([ids[0]]);
	expect(delivered).toEqual([ids[1]]);
	action = { action: "result", id: ids[0] };
	await reopened.prompt({ text: "read earlier result" });
	expect(observed).toBe("child 1");
});

it("父切模并开始下一轮，排队子模型仍使用原代，独立通知按批次顺序交付", async () => {
	const directory = await workspace();
	const first = createAssistantMessageEventStream();
	const parents: string[] = [];
	const children: { model: string; prompt: string | undefined; session?: string }[] = [];
	const notices: (readonly ChildNotice[])[] = [];
	const { host, open } = fixture(
		directory,
		(model, context, options) => {
			if (options?.sessionId === "parent") {
				parents.push(model.id);
				return parents.length === 1
					? reply({
							action: "dispatch",
							tasks: [
								{ ...item, model: "local/other", thinking_level: "off", todos: ["check"] },
								{ ...item, prompt: "queued" },
							],
						})
					: reply("received", model);
			}
			children.push({ model: model.id, prompt: context.systemPrompt, session: options?.sessionId });
			return children.length === 1 ? first : reply("second", model);
		},
		{
			roles: [
				{
					type: "reviewer",
					tools: [],
					instructions: "review",
					todo: true,
					models: ["local/other", "parent"].map((model) => ({ model, levels: ["off"], default_level: "off" })),
				},
			],
			onNotify: (batch) => notices.push(batch),
		},
	);
	onTestFinished(() => host.close());
	const session = await open();
	await session.prompt(input);
	await expect.poll(() => children.length).toBe(1);
	await host.selectSessionModel("parent", "local/other", "if-changed");
	await session.prompt({ text: "follow up" });
	expect(notices).toEqual([]);
	for await (const event of reply("first")) first.push(event);
	await expect.poll(() => notices).toMatchObject([[{ finalText: "first" }, { finalText: "second" }]]);
	expect(children.map((child) => child.model)).toEqual(["other", "test"]);
	expect(children[0].prompt).toContain("check");
	expect(children.map((c) => c.session)).toEqual(notices[0].map((n) => n.id));
	expect(parents).toEqual(["test", "test", "other"]);
});

it("子绑定等待中撤权不阻塞父级，不让迟到凭证发出模型请求", async () => {
	const directory = await workspace();
	const revoked = new AbortController();
	let requests = 0,
		credentials = 0;
	let release!: () => void;
	const waiting = new Promise<void>((resolve) => {
		release = resolve;
	});
	const notices: ChildNotice[] = [];
	const { host, open } = fixture(
		directory,
		() => (++requests === 1 ? reply({ action: "dispatch", tasks: [item] }) : reply("done")),
		{ revoked: revoked.signal, onNotify: (batch) => notices.push(...batch) },
		async () => {
			if (++credentials === 2) await waiting;
			return "isolated";
		},
	);
	onTestFinished(() => host.close());
	const session = await open();
	try {
		expect((await session.prompt(input)).status).toBe("completed");
		await expect.poll(() => credentials).toBe(2);
		revoked.abort();
		await expect.poll(() => notices).toMatchObject([{ status: "failed", result_count: 0 }]);
	} finally {
		release();
	}
	await host.close();
	expect(requests).toBe(2);
});

it.each(["binding", "request", "claimed"])(
	"真实子进程强退：%s，重开只接管有回执的原子任务",
	async (stage) => {
		const directory = await workspace();
		const child = fork(join(import.meta.dirname, "recovery-worker.ts"), [directory, stage], {
			execArgv: ["--import", "tsx"],
			env: { SystemRoot: process.env.SystemRoot },
			silent: true,
			timeout: 9000,
			killSignal: "SIGKILL",
		});
		let stderr = "";
		child.stderr?.on("data", (chunk) => {
			stderr += chunk;
		});
		const [code] = await once(child, "close");
		expect(code, stderr).toBe(77);
		const path = await readFile(join(directory, "path"), "utf8");
		const calls = await readFile(join(directory, "calls"), "utf8");
		const notices: (readonly ChildNotice[])[] = [];
		const resumed: string[] = [];
		const { host, open } = fixture(
			directory,
			(_, context) => {
				resumed.push(JSON.stringify(context.messages.at(-1)?.content));
				return reply("recovered");
			},
			{ onNotify: (batch) => notices.push(batch) },
		);
		onTestFinished(() => host.close());
		if (stage === "request") {
			await expect(open(path)).rejects.toThrow(/child/);
			expect(resumed).toEqual([]);
			expect(notices).toEqual([]);
			return;
		}
		const reopened = await open(path);
		expect((await reopened.prompt(input)).status).toBe("completed");
		if (stage === "binding") {
			expect(calls).toContain("inspect");
			expect(calls).not.toContain("second");
			await expect.poll(() => notices).toMatchObject([[{ finalText: "finished" }, { finalText: "recovered" }]]);
			expect(resumed).toHaveLength(1);
			expect(resumed[0]).toContain("second");
		} else {
			expect(JSON.parse(await readFile(join(directory, "notice"), "utf8"))).toHaveLength(2);
			expect(resumed).toEqual([]);
			expect(notices).toEqual([]);
		}
	},
	15000,
);
