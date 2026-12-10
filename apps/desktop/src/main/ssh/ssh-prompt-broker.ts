import { randomUUID } from "node:crypto";
import { BrowserWindow, ipcMain, type WebContents } from "electron";
import {
	SSH_PROMPT_CHANNELS,
	type SshPromptRequestEvent,
	type SshPromptResponse,
} from "../../shared/ssh-prompt-ipc.js";
import type { SshPromptUserAnswer, SshPromptUserRequest } from "./ssh-prompt-service.js";

/** 一次提示最多等多久。超过就当用户没在看，让 ssh 放弃本次认证而不是无限挂着。 */
const PROMPT_TIMEOUT_MS = 3 * 60 * 1000;

interface PendingPrompt {
	resolve: (answer: SshPromptUserAnswer) => void;
	owners: readonly WebContents[];
}

const pending = new Map<string, PendingPrompt>();
let registered = false;

/**
 * 把提示送到渲染进程并等用户回答。
 *
 * 超时和窗口全关都按「拒绝」处理：确认类提示绝不能因为没人应答就变成默认同意。
 */
export function askSshPromptInRenderer(
	request: SshPromptUserRequest,
	scope?: { owner: WebContents; signal: AbortSignal },
): Promise<SshPromptUserAnswer> {
	ensureRegistered();
	const owners = (
		scope
			? [scope.owner]
			: BrowserWindow.getAllWindows()
					.filter((window) => !window.isDestroyed())
					.map((window) => window.webContents)
	).filter((owner) => !owner.isDestroyed());
	if (owners.length === 0 || scope?.signal.aborted) return Promise.resolve({ ok: false });

	const id = randomUUID();
	const event: SshPromptRequestEvent = { id, ...request };
	return new Promise<SshPromptUserAnswer>((resolve) => {
		const cancel = (): void => settle({ ok: false });
		const settle = (answer: SshPromptUserAnswer): void => {
			if (!pending.delete(id)) return;
			clearTimeout(timer);
			scope?.signal.removeEventListener("abort", cancel);
			scope?.owner.removeListener("destroyed", cancel);
			for (const owner of owners) {
				if (!owner.isDestroyed()) owner.send(SSH_PROMPT_CHANNELS.CANCEL, id);
			}
			resolve(answer);
		};
		const timer = setTimeout(cancel, PROMPT_TIMEOUT_MS);
		timer.unref?.();
		pending.set(id, { resolve: settle, owners });
		scope?.signal.addEventListener("abort", cancel, { once: true });
		scope?.owner.once("destroyed", cancel);
		for (const owner of owners) owner.send(SSH_PROMPT_CHANNELS.REQUEST, event);
	});
}

function ensureRegistered(): void {
	if (registered) return;
	registered = true;
	ipcMain.on(SSH_PROMPT_CHANNELS.RESPOND, (event, payload: unknown) => {
		const response = payload as Partial<SshPromptResponse> | undefined;
		if (!response || typeof response.id !== "string") return;
		const entry = pending.get(response.id);
		if (!entry?.owners.includes(event.sender) || event.senderFrame !== event.sender.mainFrame) return;
		entry.resolve({
			ok: response.ok === true,
			...(typeof response.value === "string" ? { value: response.value } : {}),
			...(response.remember === true ? { remember: true } : {}),
		});
	});
}
