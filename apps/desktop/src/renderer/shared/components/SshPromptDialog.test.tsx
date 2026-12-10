// @vitest-environment jsdom
import type { SshPromptRequestEvent, SshPromptResponse } from "@/shared/ssh-prompt-ipc";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { SshPromptDialog } from "./SshPromptDialog";

vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(() => {
	cleanup();
	vi.unstubAllGlobals();
});

it("does not overwrite a typed passphrase when a second request arrives; sends only explicit remember and cancel choices", async () => {
	let requestListener: ((event: SshPromptRequestEvent) => void) | undefined;
	let cancelListener: ((id: string) => void) | undefined;
	const replies: SshPromptResponse[] = [];
	vi.stubGlobal("tengen", { ssh: {
		onPromptRequest: (listener: typeof requestListener) => { requestListener = listener; return () => undefined; },
		onPromptCancelled: (listener: typeof cancelListener) => { cancelListener = listener; return () => undefined; },
		respondToPrompt: (response: SshPromptResponse) => replies.push(response),
	} });
	const user = userEvent.setup();
	render(<SshPromptDialog />);
	const request: SshPromptRequestEvent = {
		id: "first", hostId: "host", hostLabel: "host", gitOperation: "fetch", kind: "passphrase",
		prompt: "Enter passphrase for key 'first': ", rememberable: true,
	};
	act(() => requestListener?.(request));
	const input = screen.getByLabelText<HTMLInputElement>("gitSsh.passphrase");
	expect(input.type).toBe("password");
	await user.type(input, "typed secret");
	act(() => requestListener?.({ ...request, id: "second", prompt: "Second key", rememberable: false }));
	expect(input.value).toBe("typed secret");
	await user.click(screen.getByRole("checkbox", { name: "gitSsh.remember" }));
	await user.click(screen.getByRole("button", { name: "sshPromptSubmit" }));
	expect(replies).toEqual([{ id: "first", ok: true, value: "typed secret", remember: true }]);
	expect(screen.getByLabelText<HTMLInputElement>("gitSsh.passphrase").value).toBe("");
	expect(screen.queryByRole("checkbox")).toBeNull();
	expect(screen.getByText("gitSsh.oneTime")).toBeDefined();
	await user.click(screen.getByRole("button", { name: "cancel" }));
	expect(replies.at(-1)).toEqual({ id: "second", ok: false });

	act(() => requestListener?.({ ...request, id: "third" }));
	act(() => cancelListener?.("third"));
	expect(screen.queryByRole("dialog")).toBeNull();
	expect(replies).toHaveLength(2);
});
