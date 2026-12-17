import type { ChildProcess } from "node:child_process";
import { Value } from "@sinclair/typebox/value";
import { type DurableJson, envelope, type Frame } from "./contract.js";

const maxBytes = 128 * 1024;

export interface DurableTransport {
	send(data: string): void;
	listen(receive: (data: unknown) => void, disconnect: () => void): () => void;
	close(): void;
}

// 禁止 JSON.stringify 悄悄删字段、执行 toJSON、把非有限数编码成 null 或丢失二进制类型。
function isJson(value: unknown, depth = 0): value is DurableJson {
	if (depth > 32) return false;
	if (value === null || typeof value === "string" || typeof value === "boolean") return true;
	if (typeof value !== "object") return typeof value === "number" && Number.isFinite(value);
	if (Array.isArray(value)) {
		if (Object.getPrototypeOf(value) !== Array.prototype || Reflect.ownKeys(value).length !== value.length + 1)
			return false;
		for (let i = 0; i < value.length; i++) {
			const field = Object.getOwnPropertyDescriptor(value, i);
			if (!field || !("value" in field) || !isJson(field.value, depth + 1)) return false;
		}
		return true;
	}
	if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return false;
	return Reflect.ownKeys(value).every((key) => {
		const field = Object.getOwnPropertyDescriptor(value, key);
		return (
			typeof key === "string" &&
			key !== "__proto__" &&
			field?.enumerable &&
			"value" in field &&
			isJson(field.value, depth + 1)
		);
	});
}

export function encode(value: unknown): string {
	if (!isJson(value)) throw new Error("Invalid protocol data");
	const wire = JSON.stringify(value);
	if (Buffer.byteLength(wire) > maxBytes) throw new Error("Frame too large");
	return wire;
}

export function decode(data: unknown): Frame {
	if (typeof data !== "string" || Buffer.byteLength(data) > maxBytes) throw new Error("Invalid frame");
	const frame: unknown = JSON.parse(data);
	if (!isJson(frame) || !Value.Check(envelope, frame)) throw new Error("Invalid envelope");
	return frame;
}

export function createDurableLoopback(): [DurableTransport, DurableTransport] {
	const channels = [new AbortController(), new AbortController()];
	const receivers = new Map<number, (wire: string) => void>();
	function endpoint(index: number): DurableTransport {
		return {
			send(data) {
				if (channels[index].signal.aborted || !receivers.has(1 - index)) throw new Error("Peer disconnected");
				queueMicrotask(() => receivers.get(1 - index)?.(data));
			},
			listen(receive, disconnect) {
				if (channels[index].signal.aborted || receivers.has(index)) throw new Error("Channel unavailable");
				receivers.set(index, receive);
				channels[index].signal.addEventListener("abort", disconnect, { once: true });
				return () => {
					channels[index].signal.removeEventListener("abort", disconnect);
					receivers.delete(index);
				};
			},
			close() {
				for (const channel of channels) channel.abort();
			},
		};
	}
	return [endpoint(0), endpoint(1)];
}

/** 调用者必须交付独占的 fork IPC；协议只接收字符串，不监听日志或共享调试端点。 */
export function createDurableIpc(channel: ChildProcess | NodeJS.Process): DurableTransport {
	let disconnected: (() => void) | undefined;
	return {
		send(data) {
			if (!channel.connected || !channel.send) throw new Error("IPC unavailable");
			const done = (error: Error | null) => {
				if (error) disconnected?.();
			};
			channel.send(data, undefined, {}, done);
		},
		listen(receive, disconnect) {
			if (!channel.connected || disconnected) throw new Error("IPC unavailable");
			disconnected = disconnect;
			channel.on("message", receive);
			channel.once("disconnect", disconnect);
			channel.once("error", disconnect);
			return () => {
				disconnected = undefined;
				channel.off("message", receive);
				channel.off("disconnect", disconnect);
				channel.off("error", disconnect);
			};
		},
		close() {
			if (channel.connected) channel.disconnect();
		},
	};
}
