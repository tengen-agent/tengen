import type { WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { type BrowserCaptureHostPort, BrowserCaptureService } from "./capture-service.js";

describe("browser capture ownership", () => {
	it("captures only a host-owned tab and rejects navigation races or unknown tabs", async () => {
		let url = "https://example.test/";
		const guest = {
			isDestroyed: () => false,
			getURL: () => url,
			getZoomFactor: () => 1,
			capturePage: async () => ({
				isEmpty: () => false,
				getSize: () => ({ width: 800, height: 600 }),
				toPNG: () => Buffer.from("png"),
				toJPEG: () => Buffer.from("jpg"),
			}),
			sendInputEvent: vi.fn(),
			executeJavaScriptInIsolatedWorld: vi.fn(async () => undefined),
		} as unknown as WebContents;

		const host: BrowserCaptureHostPort = {
			resolveWebContents: (workspaceId, tabId) =>
				workspaceId === "/work/project" && tabId === "tab-1" ? guest : null,
			withStableViewport: async (workspaceId, tabId, op) => {
				const wc = workspaceId === "/work/project" && tabId === "tab-1" ? guest : null;
				if (!wc) throw new Error("Untrusted or unavailable browser tab");
				return op(wc);
			},
			captureFrozenFrame: async () => null,
		};

		const service = new BrowserCaptureService(host);
		expect(await service.capture({ workspaceId: "/work/project", tabId: "tab-1" }, url)).toEqual({
			data: "cG5n",
			width: 800,
			height: 600,
		});

		const scrolled = await service.scroll(
			{ workspaceId: "/work/project", tabId: "tab-1" },
			{ x: 0, y: 120, point: { x: 100, y: 100 } },
		);
		expect(scrolled).toMatchObject({
			dataUrl: "data:image/jpeg;base64,anBn",
			width: 800,
			height: 600,
			url,
		});

		url = "https://other.test/";
		await expect(
			service.capture({ workspaceId: "/work/project", tabId: "tab-1" }, "https://example.test/"),
		).rejects.toThrow("page changed");
		await expect(service.capture({ workspaceId: "/work/project", tabId: "tab-unknown" }, url)).rejects.toThrow(
			"Untrusted",
		);
		await expect(service.capture({ workspaceId: "", tabId: "tab-1" }, url)).rejects.toThrow("Invalid");
	});
});
