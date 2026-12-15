import { AsyncResource } from "node:async_hooks";
import * as readline from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { RpcFrameTransport } from "@tengen/coding-agent/rpc";

export class NodeRpcJsonlTransport implements RpcFrameTransport {
	private reader: readline.Interface | undefined;

	constructor(
		private readonly input: Readable,
		private readonly output: Writable,
	) {}

	write(frame: unknown): void {
		this.output.write(`${JSON.stringify(frame)}\n`);
	}

	start(onLine: (line: string) => void, onClose: () => void): void {
		if (this.reader) throw new Error("RPC JSONL transport already started");
		const reader = readline.createInterface({
			input: this.input,
			output: this.output,
			terminal: false,
		});
		this.reader = reader;
		// stdin 的异步资源可早于 Runtime 创建；不能让其上下文覆盖会话的传输策略。
		reader.on("line", AsyncResource.bind(onLine));
		reader.once("close", AsyncResource.bind(onClose));
	}

	close(): void {
		this.reader?.close();
	}
}
