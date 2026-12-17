import { type ChildProcess, spawn } from "node:child_process";
import { join } from "node:path";
import {
	probeProcessGroup,
	signalGroup,
	TERMINATION_CONFIRM_MS,
	terminationUnconfirmed,
} from "./detached-process-group.js";

/** 只等待辅助程序的回执；即使 taskkill 先于命令退出，也不能据此宣告命令已结束。 */
function killWindowsTree(pid: number): Promise<boolean> {
	return new Promise((resolve) => {
		const root = process.env.SystemRoot ?? process.env.SYSTEMROOT;
		if (!root) return resolve(false);
		try {
			const killer = spawn(join(root, "System32", "taskkill.exe"), ["/F", "/T", "/PID", String(pid)], {
				stdio: "ignore",
				windowsHide: true,
				timeout: 5_000,
			});
			killer.once("error", () => resolve(false));
			killer.once("close", (code) => resolve(code === 0));
		} catch {
			// 启动失败和异步 error 一样交由调用者处理，不能把失败当成已清理。
			resolve(false);
		}
	});
}

async function signalCommandTree(child: ChildProcess): Promise<boolean> {
	const pid = child.pid;
	if (!pid || pid <= 1) return false;
	const exited = () => child.exitCode !== null || child.signalCode !== null;
	if (process.platform === "win32") {
		// shell 已退出时不能再用可复用的 PID 定位 Windows 进程树。
		if (exited()) return false;
		if (await killWindowsTree(pid)) return true;
	} else if (signalGroup(pid, "SIGKILL") || probeProcessGroup(pid) === "gone") {
		return true;
	}
	// 只能对仍持有的原始句柄兜底；即使 shell 随后退出也不能推断后代已清理。
	if (!exited() && !child.killed) {
		try {
			child.kill("SIGKILL");
		} catch {
			return false;
		}
	}
	return false;
}

/** 终止回执和 shell 退出可能乱序；包括不可回收的进程组在内，收尾只占用一个有界窗口。 */
export function stopCommandTree(child: ChildProcess, shellExit: Promise<number | null>): Promise<number | null> {
	return new Promise((resolve, reject) => {
		let finished = false;
		let poll: NodeJS.Timeout | undefined;
		const fail = () => {
			finished = true;
			clearTimeout(deadline);
			clearTimeout(poll);
			child.unref?.();
			reject(terminationUnconfirmed());
		};
		const deadline = setTimeout(fail, TERMINATION_CONFIRM_MS);
		void Promise.all([signalCommandTree(child), shellExit]).then(([signalled, code]) => {
			if (finished) return;
			if (!signalled) return fail();
			let interval = 20;
			const check = () => {
				const state = process.platform === "win32" ? "gone" : probeProcessGroup(child.pid ?? 0);
				if (state === "unknown") return fail();
				if (state === "gone") {
					clearTimeout(deadline);
					resolve(code);
					return;
				}
				poll = setTimeout(check, interval);
				interval = Math.min(1_000, interval * 2);
			};
			check();
		}, fail);
	});
}

/** 兼容仅传入 PID 的调用者；需确认终态的命令宿主使用 stopCommandTree。 */
export function killNodeProcessTree(pid: number): void {
	if (!Number.isSafeInteger(pid) || pid <= 1) return;
	if (process.platform === "win32") {
		void killWindowsTree(pid).then((ok) => {
			if (!ok) console.warn("Command process tree termination could not be confirmed.");
		});
		return;
	}
	if (signalGroup(pid, "SIGKILL")) return;
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// The process may already have exited.
	}
}
