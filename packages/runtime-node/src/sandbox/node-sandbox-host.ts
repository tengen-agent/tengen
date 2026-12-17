import type {
	SandboxPermissionRequest,
	SandboxSessionGrantEntry,
	SandboxShellGrant,
} from "@tengen/runtime-core/sandbox";
import type { ForegroundCommandOperations } from "@tengen/runtime-tools";
import type { NodeSandboxPlatform, NodeSandboxShell } from "./commands/contracts.js";
import { createLinuxBubblewrapCommandOperations } from "./commands/linux-bubblewrap.js";
import { createMacosSeatbeltCommandOperations } from "./commands/macos-seatbelt.js";
import { createWindowsSandboxCommandOperations } from "./commands/windows-host.js";
import {
	addSessionGrant,
	assertSandboxPathNotDenied,
	assertSandboxSearchRootNotDenied,
	collectShellWritePermissionRequests,
	findSessionGrant,
	findSessionReadRoot,
	isDeniedSandboxPath,
	runWithSandboxShellGrant,
} from "./sandbox-permissions.js";
import { bindSessionReadOnlyRoots, isInsideSessionReadOnlyRoots } from "./session-read-only-roots.js";
import { type NodeWorkspacePathAccess, resolveNodeWorkspacePathAccess } from "./workspace-path-access.js";

export interface NodeSandboxHostOptions {
	readonly platform?: NodeJS.Platform;
	readonly windowsSandboxHostPath?: string;
	readonly linuxBubblewrapPath?: string;
	readonly macosSandboxExecPath?: string;
	readonly resolveShell?: () => NodeSandboxShell;
	readonly commandOperations?: ForegroundCommandOperations;
	/**
	 * 当前会话自己的产物目录（工具完整结果、后台任务日志），在沙箱里只读放行。
	 * 会话续接时工具集会复用，宿主可用 getter 按文件检查或命令启动时的身份提供目录。
	 * 文件工具层所有平台生效；shell 层只有 macOS 与 Linux 生效，Windows 的沙箱 helper
	 * 让拒读规则优先于一切放行，无法在被拒绝的目录里开例外。
	 */
	readonly sessionReadOnlyRoots?: readonly string[];
}

export interface NodeSandboxHost {
	readonly platform: NodeSandboxPlatform;
	readonly commandOperations: ForegroundCommandOperations;
	resolveWorkspacePathAccess(requestedPath: string, workspaceCwd: string): Promise<NodeWorkspacePathAccess>;
	assertPathNotDenied(targetPath: string, toolName: string): void;
	assertSearchRootNotDenied(rootPath: string, toolName: string): void;
	collectShellWritePermissionRequests(command: string, cwd: string): SandboxPermissionRequest[];
	isDeniedPath(targetPath: string): boolean;
	/** 只读工具可直接读取的本会话产物路径；优先于拒绝列表与工作区边界。 */
	isSessionReadOnlyPath(targetPath: string): boolean;
	findSessionGrant(sessionId: string, request: SandboxPermissionRequest): SandboxSessionGrantEntry | undefined;
	addSessionGrant(sessionId: string, request: SandboxPermissionRequest): SandboxSessionGrantEntry;
	/** read 越过 cwd 时，目标是否落在本会话额外可读的根目录里（如同空间兄弟项目）。 */
	findSessionReadRoot(sessionId: string, targetBoundary: string): Promise<string | undefined>;
	runWithShellGrant<T>(cwd: string, grant: SandboxShellGrant, callback: () => Promise<T>): Promise<T>;
}

export function createNodeSandboxHost(options: NodeSandboxHostOptions = {}): NodeSandboxHost | undefined {
	const platform = resolveSupportedPlatform(options.platform ?? process.platform);
	if (!platform) return undefined;
	const readRoots = bindSessionReadOnlyRoots(() => options.sessionReadOnlyRoots);
	const commandOperations = options.commandOperations ?? createPlatformCommandOperations(platform, options, readRoots);
	return {
		platform,
		commandOperations,
		resolveWorkspacePathAccess: resolveNodeWorkspacePathAccess,
		assertPathNotDenied: assertSandboxPathNotDenied,
		assertSearchRootNotDenied: assertSandboxSearchRootNotDenied,
		collectShellWritePermissionRequests,
		isDeniedPath: isDeniedSandboxPath,
		isSessionReadOnlyPath: (targetPath) => isInsideSessionReadOnlyRoots(targetPath, readRoots()),
		findSessionGrant,
		addSessionGrant,
		findSessionReadRoot,
		runWithShellGrant: runWithSandboxShellGrant,
	};
}

export function resolveSupportedPlatform(platform: NodeJS.Platform): NodeSandboxPlatform | undefined {
	return platform === "win32" || platform === "linux" || platform === "darwin" ? platform : undefined;
}

function createPlatformCommandOperations(
	platform: NodeSandboxPlatform,
	options: NodeSandboxHostOptions,
	readRoots: () => readonly string[],
): ForegroundCommandOperations {
	const resolveShell = options.resolveShell;
	// Windows 的沙盒宿主同样接受注入的 shell：用户选了 Git Bash 时，沙盒不该悄悄换回
	// PowerShell（那会让「沙盒里能跑」和「沙盒外能跑」用两种命令语言）。
	if (platform === "win32") {
		return createWindowsSandboxCommandOperations(options.windowsSandboxHostPath, resolveShell);
	}
	if (!resolveShell) throw new Error(`${platform} sandbox requires an injected shell resolver`);
	if (platform === "linux") {
		return createLinuxBubblewrapCommandOperations({
			bubblewrapPath: options.linuxBubblewrapPath,
			resolveShell,
			get readOnlyRoots() {
				return readRoots();
			},
		});
	}
	return createMacosSeatbeltCommandOperations({
		sandboxExecPath: options.macosSandboxExecPath,
		resolveShell,
		get readOnlyRoots() {
			return readRoots();
		},
	});
}
