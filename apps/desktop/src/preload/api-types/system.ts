import type { Transport } from "@tengen/ai";
import type { GitToolStatus, RuntimeStatus, RuntimesStatus, RuntimeType } from "../../main/runtimes/types.js";
import type { UserMessageClipboardPasteResult, UserMessageClipboardWriteRequest } from "../../shared/clipboard.js";
import type { ModelHttp3Settings } from "../../shared/model-http3.js";

export interface DesktopShellApi {
	showInFolder(fullPath: string): Promise<void>;
	showItemInFolder(fullPath: string): Promise<void>;
	openExternal(url: string): Promise<void>;
}

export interface DesktopClipboardApi {
	/**
	 * 把单张图片写入系统剪贴板。普通文本直接用 renderer 的 navigator.clipboard.writeText；
	 * 图片及图文富消息走原生剪贴板，因为 ClipboardItem 的平台支持并不一致。
	 */
	writeImage(dataUrl: string): Promise<void>;
	/** Atomically writes plain text, rich HTML, and the first native image. */
	writeUserMessage(request: UserMessageClipboardWriteRequest): Promise<void>;
	/** Persists a Tengen-authored rich message directly from the native clipboard. */
	pasteUserMessage(sessionId: string): Promise<UserMessageClipboardPasteResult | null>;
}

export interface DesktopWindowApi {
	minimize(): Promise<void>;
	maximize(): Promise<void>;
	close(): Promise<void>;
	isMaximized(): Promise<boolean>;
	onMaximizedChanged(handler: (isMaximized: boolean) => void): () => void;
	/** 切换窗口置顶，返回切换后的状态。 */
	toggleAlwaysOnTop(): Promise<boolean>;
	isAlwaysOnTop(): Promise<boolean>;
	/**
	 * 截取本窗口指定区域（DIP 坐标，如 getBoundingClientRect 所得）为 PNG，
	 * 经保存对话框落盘。返回保存路径，用户取消返回 null。
	 */
	captureRegion(
		rect: { x: number; y: number; width: number; height: number },
		defaultFileName: string,
	): Promise<string | null>;
}

export interface DesktopSettingsApi {
	getModelTransport(): Promise<Transport>;
	setModelTransport(transport: Transport): Promise<Transport>;
	/** 模型请求是否允许 HTTP/3；重启后生效。 */
	getModelHttp3(): Promise<ModelHttp3Settings>;
	setModelHttp3(enabled: boolean): Promise<ModelHttp3Settings>;
}

export interface DesktopTrayApi {
	setQuitBehavior(hideToTray: boolean): Promise<void>;
	getQuitBehavior(): Promise<boolean>;
	setTooltip(text: string): Promise<void>;
}

// ─── Permissions (macOS) ───
export type PermissionKind = "full-disk-access" | "accessibility" | "notifications" | "screen-recording";
export type PermissionStatus = "granted" | "denied" | "unknown";
export interface PermissionsSnapshot {
	fullDiskAccess: PermissionStatus;
	accessibility: PermissionStatus;
	notifications: PermissionStatus;
	screenRecording: PermissionStatus;
}
export interface DesktopPermissionsApi {
	checkAll(): Promise<PermissionsSnapshot>;
	openPane(kind: PermissionKind): Promise<void>;
}

/** 本机发现和 Tengen 私有安装（环境设置页）。 */
export interface DesktopRuntimesApi {
	getStatus(): Promise<RuntimesStatus>;
	/** 显式安装或修复推荐版本，不影响本机环境。 */
	reinstall(type: RuntimeType): Promise<RuntimeStatus>;
	uninstall(type: RuntimeType): Promise<RuntimeStatus>;
	cancelInstall(type: RuntimeType): Promise<void>;
	/** 重新探测系统已装运行时。 */
	redetect(): Promise<RuntimesStatus>;
	/** macOS 调起系统安装窗口后立即返回；Windows 下载托管 MinGit 后返回。 */
	installGit(): Promise<GitToolStatus>;
	/** 这台机器上可用的命令 shell 候选，按推荐顺序排列。 */
	listShellCandidates(): Promise<ShellCandidate[]>;
	/** 当前生效的 `shellPath`；未设置时为 null（即自动选择）。 */
	getShellPath(): Promise<string | null>;
	/** 写入 `shellPath`；传 null 表示回到自动选择。 */
	setShellPath(path: string | null): Promise<void>;
}

/** 一个可选的命令 shell。`kind` 决定调用参数，见 `resolveNodeShell`。 */
export interface ShellCandidate {
	path: string;
	kind: "powershell" | "posix" | "cmd" | "wsl-launcher" | "unknown";
	name: string;
	version?: string;
}
