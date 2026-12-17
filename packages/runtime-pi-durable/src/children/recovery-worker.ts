import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createAssistantMessageEventStream } from "@tengen/ai";
import { fixture, input, item, reply } from "./fixture.js";

const [directory, stage] = process.argv.slice(2);
if (!process.send || !directory.startsWith(join(import.meta.dirname, ".host-")))
	throw new Error("Expected isolated child fixture");
let release!: () => void;
const submitted = new Promise<void>((resolve) => {
	release = resolve;
});
let requests = 0,
	credentials = 0;
const { open } = fixture(
	directory,
	(_, context, options) => {
		if (options?.sessionId === "parent")
			return ++requests === 1
				? reply({ action: "dispatch", tasks: [item, { ...item, prompt: "second" }] })
				: reply("accepted");
		appendFileSync(join(directory, "calls"), `${JSON.stringify(context.messages.at(-1)?.content)}\n`, {
			flush: true,
		});
		const stream = createAssistantMessageEventStream();
		void submitted.then(async () => {
			if (stage === "request") process.exit(77);
			for await (const event of reply("finished")) stream.push(event);
		});
		return stream;
	},
	{
		onNotify(notices) {
			if (stage !== "claimed") throw new Error("Unexpected publication");
			writeFileSync(join(directory, "notice"), JSON.stringify(notices), { flush: true });
			process.exit(77);
		},
	},
	async () => {
		if (++credentials === 3 && stage === "binding") process.exit(77);
		return "isolated";
	},
);
const session = await open();
writeFileSync(join(directory, "path"), session.sessionPath!, { flush: true });
const outcome = await session.prompt(input);
if (outcome.status !== "completed") throw new Error("Unexpected parent outcome");
release();
