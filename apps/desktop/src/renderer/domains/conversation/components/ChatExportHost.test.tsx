// @vitest-environment jsdom

import { createConversationUserMessage } from "@shared/conversation";
import { i18n, initI18n } from "@shared/i18n";
import type { ChatConversationItem } from "@shared/store/atoms";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type HistoryRowSource, registerHistoryPlaceholder, setHistorySource } from "../services/history-window-view";
import { ChatExportHost } from "./ChatExportHost";

const saved: Array<{ name: string; text: string }> = [];
const failures: string[] = [];
const fonts = Object.getOwnPropertyDescriptor(document, "fonts");
const latest = createConversationUserMessage({ id: "latest", text: "latest question" });
const early = createConversationUserMessage({ id: "early", text: "complete early question" });

function sparse(complete: HistoryRowSource["complete"]) {
	const row = createConversationUserMessage({ id: early.id, text: "TRUNCATED PREVIEW" });
	registerHistoryPlaceholder(row, 100, () => undefined);
	setHistorySource(row, { complete, search: async () => new Map() });
	return [row, latest];
}

beforeEach(() => {
	saved.length = 0;
	failures.length = 0;
	Object.defineProperty(document, "fonts", { configurable: true, value: { ready: Promise.resolve() } });
	vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
	vi.stubGlobal("alert", (message: string) => failures.push(message));
	vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
	vi.stubGlobal("tengen", {
		abilities: { listOpenMarketplaces: async () => ({ abilities: [] }) },
		skills: { list: async () => [] },
		dialog: {
			saveHtml: async (name: string, html: string) => {
				const doc = new DOMParser().parseFromString(html, "text/html");
				saved.push({ name, text: doc.querySelector(".chat-export-document")?.textContent ?? "" });
			},
		},
	});
	initI18n();
});

afterEach(() => {
	cleanup();
	if (fonts) Object.defineProperty(document, "fonts", fonts);
	else Reflect.deleteProperty(document, "fonts");
	vi.unstubAllGlobals();
});

describe("ChatExportHost", () => {
	it("does not mount partial HTML before all pages arrive and exports the original order", async () => {
		let finish!: (items: readonly ChatConversationItem[]) => void;
		const ready = new Promise<readonly ChatConversationItem[]>((resolve) => { finish = resolve; });
		const messages = sparse(async () => ready);
		let completed = 0;
		const { container } = render(<ChatExportHost messages={messages} title="a:b" onFinished={() => completed++} />);
		expect(container.textContent).not.toContain("TRUNCATED PREVIEW");
		expect(saved).toEqual([]);
		await act(async () => finish([early, latest]));
		await waitFor(() => expect(completed).toBe(1));
		expect(saved).toEqual([{ name: "a_b.html", text: expect.stringMatching(/complete early question[\s\S]*latest question/) }]);
		expect(failures).toEqual([]);
	});

	it("preserves team mentions and the localized default file name in ordinary exports", async () => {
		const question = createConversationUserMessage({
			id: "question",
			text: "Hello @architect",
			memberMentions: [{ participantId: "architect", handle: "architect", start: 6, end: 16 }],
		});
		let completed = 0;
		render(
			<ChatExportHost
				messages={[question]}
				participants={[{ id: "architect", kind: "agent", name: "Architect", handle: "architect" }]}
				title=""
				onFinished={() => completed++}
			/>,
		);
		await waitFor(() => expect(completed).toBe(1));
		expect(saved).toEqual([{
			name: `${i18n.t("chat:chatExport.defaultSessionName")}.html`,
			text: expect.stringContaining("@Architect"),
		}]);
	});

	it.each(["rejected", "incomplete", "reordered"])("does not save if history is %s", async (mode) => {
		const messages = sparse(async (items) => {
			if (mode === "rejected") throw new Error("missing page");
			if (mode === "reordered") return [latest, early];
			return items;
		});
		let completed = 0;
		render(<ChatExportHost messages={messages} title="test" onFinished={() => completed++} />);
		await waitFor(() => expect(completed).toBe(1));
		expect(saved).toEqual([]);
		expect(failures).toEqual([expect.stringContaining(i18n.t("project:exportDialog.failedTitle"))]);
	});

	it("discards a late completion after switching to an ordinary export", async () => {
		let finish!: (items: readonly ChatConversationItem[]) => void;
		const ready = new Promise<readonly ChatConversationItem[]>((resolve) => { finish = resolve; });
		const messages = sparse(async () => ready);
		const finished: string[] = [];
		const { rerender } = render(<ChatExportHost messages={messages} title="old" onFinished={() => finished.push("old")} />);
		rerender(<ChatExportHost messages={[latest]} title="new" onFinished={() => finished.push("new")} />);
		await act(async () => finish([early, latest]));
		await waitFor(() => expect(finished).toEqual(["new"]));
		expect(saved).toEqual([{ name: "new.html", text: expect.stringContaining("latest question") }]);
		expect(saved[0].text).not.toContain("early question");
		expect(failures).toEqual([]);
	});

	it("ignores failure after unmount", async () => {
		let fail!: () => void;
		const messages = sparse(() => new Promise((_resolve, reject) => { fail = () => reject(new Error("closed")); }));
		let completed = 0;
		const view = render(<ChatExportHost messages={messages} title="test" onFinished={() => completed++} />);
		view.unmount();
		await act(async () => fail());
		expect(saved).toEqual([]);
		expect(failures).toEqual([]);
		expect(completed).toBe(0);
	});
});
