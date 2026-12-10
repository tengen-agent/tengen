import type { IpcRenderer } from "electron";
import { expect, it, vi } from "vitest";
import { createSshApi } from "../../preload/apis/ssh.js";
import { SSH_PROMPT_CHANNELS } from "../../shared/ssh-prompt-ipc.js";
import { registerSshIpc } from "./ssh.js";

const fixture = vi.hoisted(() => ({
	handlers: new Map<string, (...input: unknown[]) => unknown>(),
	refs: new Map([
		["git-ssh", { namespace: "git-ssh", ownerId: "key", name: "passphrase" }],
		["ssh", { namespace: "ssh", ownerId: "host", name: "password" }],
	]),
}));
vi.mock("electron", () => ({
	app: {},
	ipcMain: {
		handle: (name: string, handler: (...input: unknown[]) => unknown) => fixture.handlers.set(name, handler),
		removeHandler: (name: string) => fixture.handlers.delete(name),
	},
}));
vi.mock("../credentials/desktop-credential-vault.js", () => ({
	getDesktopCredentialVault: () => ({
		listRefs: (namespace: string) => [...fixture.refs.values()].filter((ref) => ref.namespace === namespace),
		remove: (ref: { namespace: string }) => fixture.refs.delete(ref.namespace),
	}),
}));

it("clears only Git credentials via the main-frame preload route and removes the handler on teardown", async () => {
	const teardown = registerSshIpc();
	try {
		const mainFrame = {};
		const sender = { mainFrame };
		const invoke = fixture.handlers.get(SSH_PROMPT_CHANNELS.FORGET_GIT_PASSPHRASES);
		expect(() => invoke?.({ sender, senderFrame: {} })).toThrow("Untrusted SSH settings caller");
		expect([...fixture.refs.keys()]).toEqual(["git-ssh", "ssh"]);
		const renderer = {
			invoke: async (name: string) => fixture.handlers.get(name)?.({ sender, senderFrame: mainFrame }),
		} as unknown as IpcRenderer;
		await createSshApi(renderer).ssh.forgetGitPassphrases();
		expect([...fixture.refs.keys()]).toEqual(["ssh"]);
	} finally {
		teardown();
	}
	expect(fixture.handlers.has(SSH_PROMPT_CHANNELS.FORGET_GIT_PASSPHRASES)).toBe(false);
});
