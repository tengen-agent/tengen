import { clipboard } from "electron";
import { getAppLogger } from "../logger.js";

let current: { key: string; timer: ReturnType<typeof setTimeout> } | undefined;
let pending = Promise.resolve();
let shuttingDown = false;

// 系统剪贴板只有一份。旧读取未完成时不能穿插新的密钥写入，即使两次复制的是相同内容。
export function copyApiKey(key: string): Promise<void> {
	if (shuttingDown) return Promise.reject(new Error("Clipboard is shutting down"));
	const write = pending.then(async () => {
		await clipboard.writeText(key);
		if (current) clearTimeout(current.timer);
		const timer = setTimeout(() => void clearCopiedApiKey(timer), 30_000);
		current = { key, timer };
	});
	// 原始异常由 IPC 传给调用方，队列本身仍需接受下一次复制。
	pending = write.catch(() => getAppLogger("clipboard").warn("Failed to copy provider key"));
	return write;
}

export function clearCopiedApiKey(expectedTimer?: ReturnType<typeof setTimeout>): Promise<void> {
	pending = pending.then(async () => {
		if (!current || (expectedTimer && current.timer !== expectedTimer)) return;
		clearTimeout(current.timer);
		try {
			if ((await clipboard.readText()) === current.key) clipboard.clear();
		} catch {
			// 不记录可能包含凭据或剪贴板内容的系统错误。
			getAppLogger("clipboard").warn("Failed to clear copied provider key");
		} finally {
			current = undefined;
		}
	});
	return pending;
}

export function shutdownApiKeyClipboard(): Promise<void> {
	shuttingDown = true;
	return clearCopiedApiKey();
}
