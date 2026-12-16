import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { BackgroundCommandOutput, BackgroundCommandOutputStore } from "../shared/background-command-host.js";

/**
 * 以同步文件句柄写入的命令输出日志。
 *
 * 同步写保证 `close()` 返回时内容已经全部落盘：前台命令转为后台任务时要把临时日志搬进持久目录，
 * `task_output` 也要能立刻读到刚写入的输出。写入失败只告警一次，不中断仍在运行的进程。
 */
export function openNodeFileBackgroundCommandOutput(path: string, mode: "create" | "append"): BackgroundCommandOutput {
	mkdirSync(dirname(path), { recursive: true });
	let fd: number | undefined = openSync(path, mode === "create" ? "w" : "a");
	let writeFailed = false;
	return {
		path,
		append(text) {
			if (fd === undefined || !text) return;
			try {
				writeSync(fd, text);
			} catch (error) {
				if (writeFailed) return;
				writeFailed = true;
				console.warn(`Failed to write background command output to ${path}.`, error);
			}
		},
		read: (offset) => readFileSync(path).subarray(offset).toString("utf-8"),
		close() {
			if (fd === undefined) return;
			const current = fd;
			fd = undefined;
			try {
				closeSync(current);
			} catch (error) {
				console.warn(`Failed to close background command output ${path}.`, error);
			}
		},
	};
}

/** 系统临时目录里的命令输出：所有前台命令，以及没有持久任务存储时的后台任务。 */
export function createNodeTemporaryBackgroundCommandOutputStore(fileNamePrefix: string): BackgroundCommandOutputStore {
	return {
		create: (taskId) =>
			openNodeFileBackgroundCommandOutput(
				join(tmpdir(), `${fileNamePrefix}-${taskId}-${randomBytes(4).toString("hex")}.log`),
				"create",
			),
		open: (path) => openNodeFileBackgroundCommandOutput(path, "append"),
	};
}
