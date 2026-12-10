import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { expect, it, vi } from "vitest";
import type { SshPromptRequestEvent } from "../../shared/ssh-prompt-ipc.js";
import { SSH_PROMPT_CHANNELS } from "../../shared/ssh-prompt-ipc.js";
import { askSshPromptInRenderer } from "./ssh-prompt-broker.js";

const adapter = vi.hoisted(() => ({ ipc: new Map<string, (...args: unknown[]) => void>() }));
vi.mock("electron", () => ({
	BrowserWindow: { getAllWindows: () => [] },
	ipcMain: { on: (name: string, listener: (...args: unknown[]) => void) => adapter.ipc.set(name, listener) },
}));

function windowFixture() {
	const owner = Object.assign(new EventEmitter(), {
		mainFrame: {},
		isDestroyed: () => false,
		send: (channel: string, event: unknown) => events.push({ channel, event }),
	});
	const events: { channel: string; event: unknown }[] = [];
	return { owner: owner as unknown as WebContents, events };
}

it("routes prompts to the owning window, ignores its iframes and other windows, and cancels with the operation", async () => {
	const { owner, events } = windowFixture();
	const other = windowFixture();
	const controller = new AbortController();
	const request = {
		hostId: "git.example",
		hostLabel: "git.example",
		kind: "passphrase" as const,
		gitOperation: "fetch" as const,
		prompt: "Enter passphrase for key 'fixture': ",
		rememberable: true,
	};
	const first = askSshPromptInRenderer(request, { owner, signal: controller.signal });
	const event = events[0].event as SshPromptRequestEvent;
	expect(events[0]).toMatchObject({ channel: SSH_PROMPT_CHANNELS.REQUEST, event: request });
	expect(other.events).toEqual([]);
	const answer = adapter.ipc.get(SSH_PROMPT_CHANNELS.RESPOND);
	answer?.(
		{ sender: other.owner, senderFrame: other.owner.mainFrame },
		{ id: event.id, ok: true, value: "wrong window" },
	);
	answer?.({ sender: owner, senderFrame: {} }, { id: event.id, ok: true, value: "wrong frame" });
	answer?.({ sender: owner, senderFrame: owner.mainFrame }, { id: event.id, ok: true, value: "right window" });
	await expect(first).resolves.toEqual({ ok: true, value: "right window" });

	const second = askSshPromptInRenderer(request, { owner, signal: controller.signal });
	const active = events.at(-1)?.event as SshPromptRequestEvent;
	controller.abort();
	await expect(second).resolves.toEqual({ ok: false });
	expect(events.at(-1)).toEqual({ channel: SSH_PROMPT_CHANNELS.CANCEL, event: active.id });
});
