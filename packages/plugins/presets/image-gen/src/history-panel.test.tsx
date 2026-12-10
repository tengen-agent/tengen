// @vitest-environment jsdom

import type {
	ConversationState,
	PluginActivityTabContribution,
	PluginContext,
	PluginImageRef,
	PluginStorageApi,
} from "@tengen-agent/plugin-sdk";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const activeConversationState: ConversationState = {
	id: null,
	cwd: null,
	sessionPath: null,
	model: null,
	isStreaming: false,
};

vi.mock("@tengen-agent/plugin-sdk", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tengen-agent/plugin-sdk")>();
	return {
		...actual,
		useActiveConversation: () => activeConversationState,
		usePromptAttachment: () => null,
		useTranslation: () => ({
			t: (key: string, values?: Record<string, unknown>) => {
				if (key === "history.title") return "生图历史";
				if (key === "history.groupCount") return ` (${values?.count})`;
				if (key === "history.groupLabel") return `第 ${values?.index} 组`;
				if (key === "history.empty.noSession") return "未检测到当前会话，先打开一个对话。";
				if (key === "history.empty.hasSession") return "当前会话还没有生图记录。";
				return key;
			},
		}),
	};
});

import imageGenPlugin from "./index";

function createMemoryStorage(
	files: Record<string, string>,
	blobs: Record<string, { url: string; mimeType: string }>,
): PluginStorageApi {
	const store = new Map(Object.entries(files));
	return {
		list: async (prefix = "") => Array.from(store.keys()).filter((key) => key.startsWith(prefix)),
		readFile: async (path: string) => store.get(path) ?? null,
		writeFile: async (path: string, content: string) => {
			store.set(path, content);
			return { path, bytes: content.length };
		},
		deleteFile: async (path: string) => {
			store.delete(path);
		},
		putBlob: async () => {
			throw new Error("not implemented");
		},
		readBlob: async () => null,
		getBlobRef: async (id: string) => {
			const blob = blobs[id];
			return blob ? { id, url: blob.url, mimeType: blob.mimeType } : null;
		},
		deleteBlob: async () => undefined,
	} as unknown as PluginStorageApi;
}

function mountHistoryTab(storage: PluginStorageApi) {
	let historyTab: PluginActivityTabContribution | undefined;
	let openedPreview: PluginImageRef | null = null;
	const ctx = {
		storage,
		agent: { registerTool: vi.fn(() => ({ dispose() {} })) },
		ui: {
			registerInputAction: vi.fn(() => ({ dispose() {} })),
			registerCardRenderer: vi.fn(() => ({ dispose() {} })),
			registerActivityTab: vi.fn((contribution: PluginActivityTabContribution) => {
				historyTab = contribution;
				return { dispose() {} };
			}),
			previewImage: (imageRef: PluginImageRef) => {
				openedPreview = imageRef;
			},
		},
	} as unknown as PluginContext;

	imageGenPlugin.activate(ctx);
	if (!historyTab) throw new Error("image-gen history tab was not registered");
	return {
		HistoryPanel: historyTab.component,
		getOpenedPreview: () => openedPreview,
	};
}

async function flushMicrotasks(): Promise<void> {
	for (let index = 0; index < 6; index += 1) {
		await Promise.resolve();
	}
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	activeConversationState.id = null;
	activeConversationState.cwd = null;
	activeConversationState.sessionPath = null;
	activeConversationState.isStreaming = false;
	if (typeof globalThis.ResizeObserver === "undefined") {
		globalThis.ResizeObserver = class {
			observe() {}
			unobserve() {}
			disconnect() {}
		};
	}
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
});

afterEach(async () => {
	if (root) {
		await act(async () => {
			root?.unmount();
		});
		root = null;
	}
	container?.remove();
	container = null;
});

describe("image-gen 侧边栏生图历史会话检测", () => {
	it("新版 base64url 编码的 .conversation.jsonl 会话路径下，能正确检测当前会话并渲染生图历史", async () => {
		const sessionId = "f90fb2c8-835c-45b0-8fd9-1234567890ab";
		const encoded = Buffer.from(sessionId, "utf8").toString("base64url");
		activeConversationState.id = sessionId;
		activeConversationState.cwd = "E:\\Projects\\Chats";
		activeConversationState.sessionPath = `C:\\Users\\xiao\\.tengen\\sessions\\${encoded}.conversation.jsonl`;

		const storage = createMemoryStorage(
			{
				"migration/image-service-v1.json": "true",
				"records/img-1.json": JSON.stringify({
					id: "img-1",
					rootId: "img-1",
					sessionId,
					createdAt: "2026-12-06T23:37:41.000Z",
					mimeType: "image/png",
				}),
			},
			{
				"img-1": { url: "data:image/png;base64,AAA", mimeType: "image/png" },
			},
		);

		const { HistoryPanel } = mountHistoryTab(storage);
		await act(async () => {
			root?.render(<HistoryPanel />);
			await flushMicrotasks();
		});

		expect(container?.textContent).toContain("第 1 组");
		expect(container?.textContent).not.toContain("未检测到当前会话，先打开一个对话。");
	});

	it("仅有新版 .conversation.jsonl 路径且 runtime id 暂未就绪时，仍能解码 base64url 还原 sessionId", async () => {
		const sessionId = "a1b2c3d4-1111-4222-8333-444455556666";
		const encoded = Buffer.from(sessionId, "utf8").toString("base64url");
		activeConversationState.id = null;
		activeConversationState.sessionPath = `/home/user/.tengen/sessions/${encoded}.conversation.jsonl`;

		const storage = createMemoryStorage(
			{
				"migration/image-service-v1.json": "true",
				"records/img-2.json": JSON.stringify({
					id: "img-2",
					rootId: "img-2",
					sessionId,
					createdAt: "2026-12-06T23:40:00.000Z",
					mimeType: "image/png",
				}),
			},
			{
				"img-2": { url: "data:image/png;base64,BBB", mimeType: "image/png" },
			},
		);

		const { HistoryPanel } = mountHistoryTab(storage);
		await act(async () => {
			root?.render(<HistoryPanel />);
			await flushMicrotasks();
		});

		expect(container?.textContent).toContain("第 1 组");
		expect(container?.textContent).not.toContain("未检测到当前会话，先打开一个对话。");
	});

	it("兼容旧版明文 UUID 路径，且在真正没有打开会话时保留未检测提示", async () => {
		const legacyId = "12345678-1234-4123-8123-1234567890ab";
		activeConversationState.id = null;
		activeConversationState.sessionPath = `C:\\Users\\xiao\\.tengen\\sessions\\2026-01-01_${legacyId}.jsonl`;

		const storage = createMemoryStorage(
			{
				"migration/image-service-v1.json": "true",
				"records/img-legacy.json": JSON.stringify({
					id: "img-legacy",
					rootId: "img-legacy",
					sessionId: legacyId,
					createdAt: "2026-12-06T23:41:00.000Z",
					mimeType: "image/png",
				}),
			},
			{
				"img-legacy": { url: "data:image/png;base64,CCC", mimeType: "image/png" },
			},
		);

		const { HistoryPanel, getOpenedPreview } = mountHistoryTab(storage);
		await act(async () => {
			root?.render(<HistoryPanel />);
			await flushMicrotasks();
		});
		expect(container?.textContent).toContain("第 1 组");

		const thumb = container?.querySelector("button[title='ui.action.preview']") as HTMLButtonElement | null;
		expect(thumb).not.toBeNull();
		await act(async () => {
			thumb?.click();
		});
		expect(getOpenedPreview()).toMatchObject({ id: "img-legacy", url: "data:image/png;base64,CCC" });

		activeConversationState.id = null;
		activeConversationState.sessionPath = null;
		await act(async () => {
			root?.render(<HistoryPanel />);
			await flushMicrotasks();
		});
		expect(container?.textContent).toContain("未检测到当前会话，先打开一个对话。");
	});
});
