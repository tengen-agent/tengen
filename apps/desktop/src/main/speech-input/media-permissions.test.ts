import type { Session, WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { configureMainWindowMediaPermissions, registerRemoteDesktopVideoPermission } from "./media-permissions.js";

function setup() {
	const setPermissionCheckHandler = vi.fn<Session["setPermissionCheckHandler"]>();
	const setPermissionRequestHandler = vi.fn<Session["setPermissionRequestHandler"]>();
	const main = { id: 1 } as WebContents;
	const remote = { id: 2 } as WebContents;
	const other = { id: 3 } as WebContents;
	configureMainWindowMediaPermissions(
		{ setPermissionCheckHandler, setPermissionRequestHandler } as unknown as Session,
		main,
	);
	const check = setPermissionCheckHandler.mock.calls[0][0]!;
	const request = setPermissionRequestHandler.mock.calls[0][0]!;
	return {
		main,
		remote,
		other,
		check(
			contents: WebContents | null,
			permission: "display-capture" | "media",
			mediaType?: "video" | "audio",
			isMainFrame = true,
		) {
			return check(contents, permission, "", { isMainFrame, mediaType } as Parameters<typeof check>[3]);
		},
		request(
			contents: WebContents,
			permission: "display-capture" | "media",
			mediaTypes: ("audio" | "video")[],
			isMainFrame = true,
		) {
			const callback = vi.fn();
			request(contents, permission, callback, { mediaTypes, isMainFrame } as Parameters<typeof request>[3]);
			return callback.mock.calls[0][0];
		},
	};
}

describe("desktop media permissions", () => {
	it("only grants microphone access to the main frame of the main window", () => {
		const { main, other, check, request } = setup();
		expect(check(main, "media", "audio")).toBe(true);
		expect(request(main, "media", ["audio"])).toBe(true);
		expect(request(other, "media", ["audio"])).toBe(false);
		expect(request(main, "media", ["audio"], false)).toBe(false);
		expect(request(main, "media", ["video"])).toBe(false);
		expect(request(main, "media", ["video", "audio"])).toBe(false);
	});

	it("accepts display video only during the lifetime of the registered remote window", () => {
		const { main, remote, other, check, request } = setup();
		expect(request(remote, "display-capture", ["video"])).toBe(false);
		const unregister = registerRemoteDesktopVideoPermission(remote.id);
		try {
			expect(check(remote, "media", "video")).toBe(true);
			expect(check(remote, "display-capture")).toBe(true);
			expect(check(null, "display-capture")).toBe(false);
			expect(check(remote, "media", "video", false)).toBe(false);
			expect(check(remote, "display-capture", "audio")).toBe(false);
			expect(request(remote, "display-capture", ["video"])).toBe(true);
			expect(request(remote, "display-capture", ["video"], false)).toBe(false);
			expect(request(main, "display-capture", ["video"])).toBe(false);
			expect(request(other, "display-capture", ["video"])).toBe(false);
			for (const types of [[], ["audio"], ["audio", "video"]] as const) {
				expect(request(remote, "display-capture", [...types])).toBe(false);
			}
			expect(request(remote, "media", [])).toBe(false);
			expect(request(remote, "media", ["video"])).toBe(false);
			expect(request(remote, "media", ["audio"])).toBe(false);
		} finally {
			unregister();
		}
		expect(check(remote, "display-capture")).toBe(false);
		expect(request(remote, "display-capture", ["video"])).toBe(false);
	});
});
