// @vitest-environment jsdom
import { ReadImageView } from "@domains/conversation/components/blocks/tool-views/ReadImageView";
import { useLightboxImageModel } from "@domains/file-preview/hooks/useLightboxImageModel";
import {
	activeSessionAtom,
	activityPanelOpenAtom,
	browserUrlByWorkspaceAtom,
	filePreviewAtom,
	inlineFilePreviewAtom,
	type LinkOpenTarget,
	linkOpenTargetAtom,
} from "@shared/store/atoms";
import { cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createStore, Provider } from "jotai";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isImageFileName, useRendererMarkdownModel } from "./useRendererMarkdownModel";

vi.mock("./useMarkdownHost", () => ({ useMarkdownHost: () => undefined }));
vi.mock("@shared/hooks/useNarrowScreen", () => ({ useNarrowScreen: () => false }));

/** 交给系统打开的网址，按顺序记录：断言整段序列，多开一次也会被发现。 */
const openedExternally: string[] = [];
async function openExternal(url: string): Promise<undefined> {
	openedExternally.push(url);
	return undefined;
}

function setup(preference: LinkOpenTarget, cwd: string | null = "/repo") {
	const store = createStore();
	store.set(linkOpenTargetAtom, preference);
	const wrapper = ({ children }: { children: ReactNode }) => <Provider store={store}>{children}</Provider>;
	const { result } = renderHook(() => useRendererMarkdownModel(cwd), { wrapper });
	return { store, onOpenUrl: result.current.onOpenUrl };
}

function MarkdownFileOpenHarness({ targetPath }: { readonly targetPath: string }) {
	const model = useRendererMarkdownModel();
	return (
		<button type="button" onClick={() => model.onOpenFile(targetPath)}>
			open-target
		</button>
	);
}

function LightboxHarness({ path, name }: { readonly path: string; readonly name: string }) {
	const model = useLightboxImageModel({ name, path, kind: "image" }, () => undefined);
	return <img src={model.src || undefined} alt={model.alt} data-error={String(model.error)} />;
}

afterEach(cleanup);

describe("useRendererMarkdownModel link routing", () => {
	beforeEach(() => {
		openedExternally.length = 0;
		Object.defineProperty(window, "tengen", { configurable: true, value: { shell: { openExternal } } });
	});

	it("opens in the workspace browser by default and in the system browser as the alternate", () => {
		const { store, onOpenUrl } = setup("builtin");
		onOpenUrl("https://example.test/a");
		expect(store.get(browserUrlByWorkspaceAtom).get("/repo")).toBe("https://example.test/a");
		expect(openedExternally).toEqual([]);
		onOpenUrl("https://example.test/b", { alternate: true });
		expect(openedExternally).toEqual(["https://example.test/b"]);
	});

	it("opens in the system browser when the user prefers it, and in Tengen as the alternate", () => {
		const { store, onOpenUrl } = setup("system");
		onOpenUrl("https://example.test/a");
		expect(openedExternally).toEqual(["https://example.test/a"]);
		onOpenUrl("https://example.test/b", { alternate: true });
		expect(store.get(browserUrlByWorkspaceAtom).get("/repo")).toBe("https://example.test/b");
		expect(openedExternally).toEqual(["https://example.test/a"]);
	});

	it("falls back to the system for mail links and when no workspace can host the browser", () => {
		setup("builtin").onOpenUrl("mailto:hi@example.test");
		expect(openedExternally).toEqual(["mailto:hi@example.test"]);
		setup("builtin", null).onOpenUrl("https://example.test/c");
		expect(openedExternally).toEqual(["mailto:hi@example.test", "https://example.test/c"]);
	});
});

describe("图片生成物点击浮窗放大预览", () => {
	beforeEach(() => {
		Object.defineProperty(window, "tengen", {
			configurable: true,
			value: {
				fs: {
					stat: vi.fn().mockResolvedValue({ isFile: true }),
					readFile: vi.fn().mockResolvedValue({ content: "<svg><circle r='5'/></svg>", encoding: "utf8" }),
				},
				shell: {
					showItemInFolder: vi.fn().mockResolvedValue(undefined),
					openExternal,
				},
			},
		});
	});

	it("识别常见图片文件扩展名（含 png/jpg/webp/svg/bmp/avif）", () => {
		expect(isImageFileName("couple-avatar-girl-500-matte.png")).toBe(true);
		expect(isImageFileName("poster.JPG")).toBe(true);
		expect(isImageFileName("diagram.svg")).toBe(true);
		expect(isImageFileName("photo.avif")).toBe(true);
		expect(isImageFileName("README.md")).toBe(false);
		expect(isImageFileName("index.ts")).toBe(false);
	});

	it("点击工作目录内的图片文件徽标时弹出放大浮窗，不打开侧边栏文件列表", async () => {
		const store = createStore();
		store.set(activeSessionAtom, {
			cwd: "/workspace/project",
			sessionPath: "/sessions/s1.conversation.jsonl",
			runtimeId: "s1",
		});
		store.set(activityPanelOpenAtom, false);

		render(
			<Provider store={store}>
				<MarkdownFileOpenHarness targetPath="couple-avatar-girl-500-matte.png" />
			</Provider>,
		);

		await userEvent.click(screen.getByRole("button", { name: "open-target" }));

		expect(store.get(filePreviewAtom)).toEqual({
			name: "couple-avatar-girl-500-matte.png",
			path: "/workspace/project/couple-avatar-girl-500-matte.png",
			kind: "image",
		});
		expect(store.get(activityPanelOpenAtom)).toBe(false);
		expect(store.get(inlineFilePreviewAtom)).toBeNull();
	});

	it("点击工作目录内的非图片文件时仍打开侧边栏内嵌文件预览", async () => {
		const store = createStore();
		store.set(activeSessionAtom, {
			cwd: "/workspace/project",
			sessionPath: "/sessions/s1.conversation.jsonl",
			runtimeId: "s1",
		});
		store.set(activityPanelOpenAtom, false);

		render(
			<Provider store={store}>
				<MarkdownFileOpenHarness targetPath="src/app.ts" />
			</Provider>,
		);

		await userEvent.click(screen.getByRole("button", { name: "open-target" }));

		expect(store.get(activityPanelOpenAtom)).toBe(true);
		expect(store.get(inlineFilePreviewAtom)).toEqual({
			name: "app.ts",
			path: "/workspace/project/src/app.ts",
		});
		expect(store.get(filePreviewAtom)).toBeNull();
	});

	it("点击工具结果中的图片缩略图（ReadImageView）同样打开放大浮窗", async () => {
		const store = createStore();
		render(
			<Provider store={store}>
				<ReadImageView
					image={{
						mimeType: "image/png",
						data: "AAAA",
						originalPath: "/workspace/project/couple-avatar-boy-500-matte.png",
					}}
				/>
			</Provider>,
		);

		const imageButton = screen.getAllByRole("button")[0];
		expect(imageButton).toBeTruthy();
		await userEvent.click(imageButton);

		expect(store.get(filePreviewAtom)).toEqual({
			name: "couple-avatar-boy-500-matte.png",
			path: "/workspace/project/couple-avatar-boy-500-matte.png",
			kind: "image",
			mime: "image/png",
		});
	});

	it("浮窗加载本地 UTF-8 SVG 图片时编码为 data:image/svg+xml 以便正常显示", async () => {
		render(<LightboxHarness name="diagram.svg" path="/workspace/project/diagram.svg" />);

		await waitFor(() => {
			const img = screen.getByRole("img", { name: "diagram.svg" });
			expect(img.getAttribute("src")).toBe(
				`data:image/svg+xml;charset=utf-8,${encodeURIComponent("<svg><circle r='5'/></svg>")}`,
			);
		});
	});
});
