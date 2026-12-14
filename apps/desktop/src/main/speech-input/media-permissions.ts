import type { Session, WebContents } from "electron";

const remoteDesktopVideoWebContentsIds = new Set<number>();

export function registerRemoteDesktopVideoPermission(webContentsId: number): () => void {
	remoteDesktopVideoWebContentsIds.add(webContentsId);
	return () => remoteDesktopVideoWebContentsIds.delete(webContentsId);
}

export function configureMainWindowMediaPermissions(session: Session, mainWebContents: WebContents): void {
	session.setPermissionCheckHandler((webContents, permission, _origin, details) => {
		if (permission !== "media" && permission !== "display-capture") return true;
		if (!webContents || !details.isMainFrame) return false;
		const remote = remoteDesktopVideoWebContentsIds.has(webContents.id);
		if (permission === "display-capture") return remote && details.mediaType !== "audio";
		// Electron 45 的设备预检仍可能报告 media/video，实际授权则必须是 display-capture。
		if (details.mediaType === "video") return remote;
		return webContents.id === mainWebContents.id && details.mediaType === "audio";
	});
	session.setPermissionRequestHandler((webContents, permission, callback, details) => {
		if (permission !== "media" && permission !== "display-capture") {
			callback(true);
			return;
		}
		const mediaTypes = "mediaTypes" in details ? details.mediaTypes : undefined;
		if (!details.isMainFrame || mediaTypes?.length !== 1) {
			callback(false);
			return;
		}
		if (permission === "display-capture") {
			callback(remoteDesktopVideoWebContentsIds.has(webContents.id) && mediaTypes[0] === "video");
			return;
		}
		callback(webContents.id === mainWebContents.id && mediaTypes[0] === "audio");
	});
}
