import type { RuntimeConfigurationSnapshotSource } from "@tengen/runtime-core/configuration";
import type {
	SandboxPermissionRequest,
	SandboxSessionGrantEntry,
	SandboxShellGrant,
} from "@tengen/runtime-core/sandbox";
import type {
	BackgroundCommandService,
	CodingToolFileMutationListener,
	CodingToolRegistration,
} from "@tengen/runtime-tools";
import type { ConversationScenario } from "../../profiles/index.js";

export interface CodingAgentSandboxWorkspacePathAccess {
	readonly allowed: boolean;
	readonly workspaceRoot: string;
	readonly targetPath: string;
	readonly targetBoundary: string;
}

interface PreparedSandboxAccess {
	/** 写入服务在实际发布后置为真，策略拒绝返回普通文本也不能留下授权。 */
	readonly committed?: boolean;
	matchesGrant?(grant: SandboxSessionGrantEntry): boolean;
	bindGrant?(grant: SandboxSessionGrantEntry): void;
	readonly access: CodingAgentSandboxWorkspacePathAccess;
	run<T>(execute: () => Promise<T>, revalidate?: () => boolean | Promise<boolean>): Promise<T>;
}

export interface CodingAgentSandboxHostServices {
	/** 由文件宿主在审批前固定最终目标；许可仅限本次已批准的工具调用。 */
	prepareRead?(
		requestedPath: string,
		workspaceCwd: string,
		sessionId: string,
		signal: AbortSignal,
	): Promise<PreparedSandboxAccess>;
	prepareTree?(requestedPath: string, workspaceCwd: string, signal: AbortSignal): Promise<PreparedSandboxAccess>;
	prepareWrite?(
		requestedPath: string,
		workspaceCwd: string,
		sessionId: string,
		signal: AbortSignal,
	): Promise<PreparedSandboxAccess>;
	resolveWorkspacePathAccess(
		requestedPath: string,
		workspaceCwd: string,
	): Promise<CodingAgentSandboxWorkspacePathAccess>;
	assertPathNotDenied(targetPath: string, toolName: string): void;
	/** 递归搜索的根覆盖了敏感目录时拒绝：搜索会进入它，与直接访问它等价。 */
	assertSearchRootNotDenied(rootPath: string, toolName: string): void;
	prepareCommand?(command: string): {
		readonly command: string;
		run<T>(execute: () => Promise<T>, revalidate: () => boolean): Promise<T>;
	};
	collectShellWritePermissionRequests(command: string, cwd: string): SandboxPermissionRequest[];
	isDeniedPath(targetPath: string): boolean;
	/**
	 * 本会话自己的产物（工具完整结果、后台任务日志）所在路径。只读工具读这些路径时免确认，
	 * 也不受拒绝列表约束；写入类工具不受影响。未实现时没有任何放行。
	 */
	isSessionReadOnlyPath?(targetPath: string): boolean;
	findSessionGrant(sessionId: string, request: SandboxPermissionRequest): SandboxSessionGrantEntry | undefined;
	addSessionGrant(sessionId: string, request: SandboxPermissionRequest): SandboxSessionGrantEntry;
	/**
	 * read 越过 cwd 时，目标边界是否落在本会话额外可读的根目录里（如同空间兄弟项目，ADR-0159）。
	 * 命中则免确认读取；未实现或未命中时走原有授权流程。
	 */
	findSessionReadRoot?(sessionId: string, targetBoundary: string): Promise<string | undefined>;
	runWithShellGrant<T>(cwd: string, grant: SandboxShellGrant, callback: () => Promise<T>): Promise<T>;
}

export interface CodingAgentSandboxHostOptions {
	readonly windowsSandboxHostPath?: string;
	readonly linuxBubblewrapPath?: string;
	readonly macosSandboxExecPath?: string;
}

export interface CodingAgentSandboxToolSet {
	readonly read: CodingToolRegistration;
	readonly write: CodingToolRegistration;
	readonly edit: CodingToolRegistration;
	readonly command: CodingToolRegistration;
	readonly hostServices: CodingAgentSandboxHostServices;
}

export interface CodingAgentSandboxEnvironment {
	createToolSet(options: CodingAgentSandboxHostOptions): CodingAgentSandboxToolSet | undefined;
}

export interface CodingAgentSessionExecutionEnvironmentContext {
	readonly enableBackgroundTasks?: boolean;
	/** 远程会话旧本机引用：只确认当前文件一次，缺少交互端不授权。 */
	readonly confirmLocalRead?: (path: string, signal: AbortSignal) => Promise<boolean>;
	readonly readPluginSkillRoots?: () => readonly string[];
	/** 续会话可重绑当前身份；未提供时限定为装配时的会话。 */
	readonly readSessionId?: () => string;
	readonly sessionId: string;
	readonly cwd: string;
	readonly agentDir?: string;
	readonly scenario: ConversationScenario;
	readonly env?: Readonly<Record<string, string>>;
	readonly configurationSource?: RuntimeConfigurationSnapshotSource;
	/** Per-session committed file mutation observer (`edit` / `write`). */
	readonly onFileMutated?: CodingToolFileMutationListener;
}

/** Session 独占的命令 Tool 与后台任务宿主；任务控制 Tool、产品模式和激活策略不属于该环境。 */
export interface CodingAgentSessionExecutionEnvironment {
	readonly registrations: readonly CodingToolRegistration[];
	readonly backgroundService: BackgroundCommandService;
	readonly sandbox: CodingAgentSandboxEnvironment;
	dispose(): void | Promise<void>;
}

export type CodingAgentSessionExecutionEnvironmentFactory = (
	context: CodingAgentSessionExecutionEnvironmentContext,
) => CodingAgentSessionExecutionEnvironment | Promise<CodingAgentSessionExecutionEnvironment>;
