import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { bindIdentity } from "./identity.js";

type Bound = ReturnType<typeof bindIdentity>;
export interface OperationOutcome {
	status: "succeeded" | "failed" | "cancelled" | "running" | "unknown";
	/** 仅限宿主允许持久化的短文本或制品引用，不接收凭证和原始日志。 */
	output?: string;
}

export type OperationResult = {
	operationId: string;
	status: OperationOutcome["status"] | "not_found";
	output?: string;
};

const maxBytes = 16 * 1024;

export function outcome(value: unknown): OperationOutcome {
	if (typeof value === "object" && value !== null && "status" in value) {
		const { status } = value;
		if (status === "running") return { status };
		if (status === "succeeded" || status === "failed" || status === "cancelled") {
			const output = "output" in value ? value.output : undefined;
			if (output === undefined) return { status };
			if (typeof output === "string" && Buffer.byteLength(output) <= maxBytes) return { status, output };
		}
	}
	return { status: "unknown" };
}

function fileIdentity(path: string) {
	const stat = lstatSync(path, { bigint: true });
	if (!stat.isFile() || stat.nlink !== 1n) throw new Error("operation_store_alias");
	return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

/** 只存物理操作归属与结果，不记录输入、对话、调度或重试。宿主必须固定私有目录，不能因恢复失败换库。 */
export function openReceipts(directory: string, provision: boolean) {
	if (!directory.trim()) throw new Error("invalid_operation_directory");
	const root = resolve(directory);
	if (provision) mkdirSync(root, { recursive: true, mode: 0o700 });
	if (realpathSync.native(root) !== root) throw new Error("operation_store_alias");
	const folder = join(root, "physical-operations");
	const marker = join(root, "physical-operations.identity");
	const path = join(folder, "receipts.sqlite");
	// 仅受信首次创建可预留目录。独占标记留在上一级，子目录丢失或初始化中断也不重建。
	if (provision) {
		if (existsSync(marker)) throw new Error("operation_store_already_provisioned");
		mkdirSync(folder, { mode: 0o700 });
		writeFileSync(path, "", { flag: "wx", mode: 0o600 });
	}
	if (realpathSync.native(folder) !== folder) throw new Error("operation_store_alias");
	const file = fileIdentity(path);
	const nonce = provision ? randomUUID() : undefined;
	if (nonce) writeFileSync(marker, `${nonce}:${file}`, { flag: "wx", mode: 0o600, flush: true });
	const markerId = fileIdentity(marker);
	const db = new DatabaseSync(path, { timeout: 1000 });
	try {
		db.exec("PRAGMA synchronous = FULL");
		if (nonce) {
			db.exec(`BEGIN IMMEDIATE;
				CREATE TABLE store_identity (nonce TEXT PRIMARY KEY) STRICT;
				CREATE TABLE operations (
					key TEXT PRIMARY KEY, call TEXT NOT NULL UNIQUE, binding TEXT NOT NULL,
					cancel_requested INTEGER NOT NULL DEFAULT 0, terminal TEXT
				) STRICT;
				PRAGMA user_version = 1;`);
			db.prepare("INSERT INTO store_identity (nonce) VALUES (?)").run(nonce);
			db.exec("COMMIT");
		}
		if (db.prepare("PRAGMA user_version").get()?.user_version !== 1) throw new Error("operation_store_incompatible");
		const saved = db.prepare("SELECT nonce FROM store_identity").get()?.nonce;
		if (typeof saved !== "string" || readFileSync(marker, "utf8") !== `${saved}:${file}`) {
			throw new Error("operation_store_changed");
		}
		const insert = db.prepare("INSERT INTO operations (key, call, binding) VALUES (?, ?, ?) ON CONFLICT DO NOTHING");
		const find = db.prepare("SELECT key, binding, terminal FROM operations WHERE key = ? OR call = ?");
		const complete = db.prepare(
			"UPDATE operations SET terminal = ? WHERE key = ? AND binding = ? AND terminal IS NULL",
		);
		const dispatch = db.prepare("SELECT cancel_requested, terminal FROM operations WHERE key = ? AND binding = ?");
		const request = db.prepare(
			"UPDATE operations SET cancel_requested = ? WHERE key = ? AND binding = ? AND cancel_requested < ? AND terminal IS NULL",
		);
		function checkFile() {
			if (fileIdentity(path) !== file || fileIdentity(marker) !== markerId)
				throw new Error("operation_store_changed");
		}
		function read({ key, call, binding }: Bound): OperationOutcome | undefined {
			checkFile();
			const row = find.get(key, call);
			if (!row) return undefined;
			if (row.key !== key || row.binding !== binding) throw new Error("operation_identity_conflict");
			if (row.terminal === null) return { status: "unknown" };
			if (typeof row.terminal === "string") {
				const saved = outcome(JSON.parse(row.terminal));
				if (saved.status !== "unknown" && saved.status !== "running") return saved;
			}
			throw new Error("invalid_operation_receipt");
		}
		return {
			file,
			read,
			admit({ key, call, binding }: Bound) {
				checkFile();
				// 独立提交成功才允许调用外部能力。无终态的记录即使在重启后也不能再准入。
				return insert.run(key, call, binding).changes === 1;
			},
			canDispatch({ key, binding }: Bound) {
				checkFile();
				const row = dispatch.get(key, binding);
				if (!row) throw new Error("operation_receipt_missing");
				return row.cancel_requested === 0 && row.terminal === null;
			},
			requestCancel({ key, binding }: Bound, canStop: boolean) {
				checkFile();
				// 1 只记录意图；2 表示实际停止请求已认领，丢回执也不重发。
				const level = canStop ? 2 : 1;
				return request.run(level, key, binding, level).changes === 1;
			},
			settle(bound: Bound, result: OperationOutcome) {
				checkFile();
				if (result.status !== "unknown" && result.status !== "running") {
					complete.run(JSON.stringify(result), bound.key, bound.binding);
				}
				// 查询和原执行者可能乱序到达，只交付最先持久化的终态。
				const saved = read(bound);
				if (!saved) throw new Error("operation_receipt_missing");
				return saved.status === "unknown" ? result : saved;
			},
			close: () => db.close(),
		};
	} catch (error) {
		db.close();
		throw error;
	}
}
