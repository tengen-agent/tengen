import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { type ApplicationCacheNamespace, getApplicationCacheService } from "../cache/application-cache-service.js";

const MAX_BYTES = 1024 * 1024;

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

/** 只保存可重建摘要；内部版本、会话文件身份和摘要格式由原生目录读取器验证。 */
export class DesktopSessionSummaryCache {
	private readonly namespace: ApplicationCacheNamespace;

	constructor(cache = getApplicationCacheService()) {
		this.namespace = cache.namespace("conversation-summaries");
	}

	// 同一文件只保留最近一个 fallback cwd 的结果，删除时不需要知道 cwd 或扫描其他会话。
	private file(path: string): string {
		return this.namespace.path(`${digest(resolve(path))}.json`);
	}

	async read(path: string, cwd: string): Promise<unknown> {
		try {
			if (!(await lstat(this.namespace.rootDir)).isDirectory()) return;
			const file = this.file(path);
			const info = await lstat(file);
			if (!info.isFile() || info.size > MAX_BYTES) return;
			const entry: unknown = JSON.parse(await readFile(file, "utf8"));
			if (entry && typeof entry === "object" && "key" in entry && entry.key === digest(cwd) && "value" in entry) {
				return entry.value;
			}
		} catch {
			// 不存在、损坏、只读或被并发清理均视作未命中，不记录含会话正文和路径的异常。
			return undefined;
		}
	}

	async write(path: string, cwd: string, value: unknown): Promise<void> {
		try {
			const text = JSON.stringify({ key: digest(cwd), value });
			if (Buffer.byteLength(text) > MAX_BYTES) return;
			await mkdir(this.namespace.rootDir, { recursive: true, mode: 0o700 });
			if (!(await lstat(this.namespace.rootDir)).isDirectory()) return;
			const file = this.file(path);
			// 摘要可能含消息预览，临时文件同样只允许当前用户读写；缓存无需逐条 fsync。
			const temporary = `${file}.${randomUUID()}.tmp`;
			try {
				await writeFile(temporary, text, { flag: "wx", mode: 0o600 });
				await rename(temporary, file);
			} catch {
				await rm(temporary, { force: true });
			}
		} catch {
			// 磁盘空间不足或目录不可写不影响已计算出的列表结果。
			return;
		}
	}

	async remove(path: string): Promise<void> {
		try {
			if ((await lstat(this.namespace.rootDir)).isDirectory()) await rm(this.file(path), { force: true });
		} catch {
			// 会话已删除，派生缓存不可用不能打断后续的批注、标记与工作目录清理。
			return;
		}
	}
}
