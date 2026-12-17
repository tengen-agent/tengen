import { RuntimeToolExecutionError } from "@tengen/runtime-core/kernel";
import { DEFAULT_MAX_BYTES } from "../../shared/truncation.js";
import { detectSupportedImageMimeTypeFromBuffer, IMAGE_SNIFF_BYTES } from "./image-mime.js";
import { hasPdfMagic } from "./pdf-read.js";

export const MAX_WHOLE_FILE_BYTES = 32 * 1024 * 1024;

export function fileTooLarge() {
	return new RuntimeToolExecutionError("This file requires a complete read and exceeds the 32 MiB limit.", {
		code: "read_file_too_large",
		retryable: false,
	});
}

export interface TextRange {
	readonly offset?: number;
	readonly limit?: number;
}

export interface TextWindow {
	readonly bytes: Buffer;
	readonly totalLines: number;
	readonly selectedBytes: number;
	readonly firstLineBytes: number;
}

export function countControlBytes(bytes: Uint8Array): number {
	let count = 0;
	for (const b of bytes) {
		if (b === 0) return Infinity;
		if (b < 9 || (b > 13 && b < 32) || b === 127) count++;
	}
	return count;
}

/** 先解码再按行截取，保证续读行号和字节统计与整文件解码一致。 */
class LineWindow {
	private readonly start: number;
	private readonly end: number;
	private readonly decoder: TextDecoder;
	private prefix = "";
	private line = 1;
	private selectedBytes = 0;
	private firstLineBytes = 0;

	constructor(range: TextRange, encoding: "utf-8" | "gb18030") {
		this.start = Math.max(1, Math.trunc(range.offset || 1));
		this.end = this.start + Math.max(0, Math.trunc(range.limit ?? Infinity));
		this.decoder = new TextDecoder(encoding, { fatal: encoding === "utf-8", ignoreBOM: true });
	}

	push(chunk?: Uint8Array) {
		const text = this.decoder.decode(chunk, { stream: chunk !== undefined });
		let from = 0;
		while (from < text.length) {
			const lf = text.indexOf("\n", from);
			const end = lf === -1 ? text.length : lf;
			if (this.line >= this.start && this.line < this.end) {
				const newline = lf !== -1 && this.line + 1 < this.end;
				const size = Buffer.byteLength(text.slice(from, end));
				this.selectedBytes += size + Number(newline);
				if (this.line === this.start) this.firstLineBytes += size;
				// 多留一个字符供 truncateHead 区分恰好够用与确实截断。
				const room = DEFAULT_MAX_BYTES + 1 - this.prefix.length;
				if (room > 0) this.prefix += text.slice(from, Math.min(end + Number(newline), from + room));
			}
			if (lf === -1) break;
			this.line++;
			from = lf + 1;
		}
	}

	finish(): TextWindow {
		return {
			bytes: Buffer.from(this.prefix),
			totalLines: this.line,
			selectedBytes: this.selectedBytes,
			firstLineBytes: this.firstLineBytes,
		};
	}
}

/** 普通文本超出输出预算就分段扫描。媒体与二进制仍需保留原字节并遵守整份预算。 */
export class ReadWindow {
	private readonly chunks: Buffer[] = [];
	private size = 0;
	private controls = 0;
	private utf8?: LineWindow;
	private fallback?: LineWindow;
	private head?: Buffer;

	constructor(private readonly range?: TextRange) {}

	push = (bytes: Uint8Array): void => {
		if (!bytes.length) return;
		const chunk = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
		this.size += chunk.length;
		this.chunks.push(chunk);
		if (!this.range) {
			if (this.size > MAX_WHOLE_FILE_BYTES) throw fileTooLarge();
			return;
		}
		if (this.size <= DEFAULT_MAX_BYTES) return;
		if (!this.fallback) {
			this.head = Buffer.concat(this.chunks, IMAGE_SNIFF_BYTES);
			this.utf8 = new LineWindow(this.range, "utf-8");
			this.fallback = new LineWindow(this.range, "gb18030");
			for (const part of this.chunks) this.scan(part);
		} else this.scan(chunk);
		if (this.size > MAX_WHOLE_FILE_BYTES) this.chunks.length = 0;
	};

	private scan(chunk?: Buffer) {
		if (chunk) {
			this.controls += countControlBytes(chunk);
			if (this.controls === Infinity) {
				if (this.size > MAX_WHOLE_FILE_BYTES) throw fileTooLarge();
				return;
			}
		}
		this.fallback?.push(chunk);
		try {
			this.utf8?.push(chunk);
		} catch (error) {
			if (!(error instanceof TypeError)) throw error;
			this.utf8 = undefined;
		}
	}

	async finish(): Promise<Buffer | TextWindow> {
		if (!this.fallback) return Buffer.concat(this.chunks, this.size);
		if (
			this.controls > this.size * 0.3 ||
			(this.head && (hasPdfMagic(this.head) || (await detectSupportedImageMimeTypeFromBuffer(this.head))))
		) {
			if (this.size > MAX_WHOLE_FILE_BYTES) throw fileTooLarge();
			return Buffer.concat(this.chunks, this.size);
		}
		this.scan();
		return (this.utf8 ?? this.fallback).finish();
	}
}
