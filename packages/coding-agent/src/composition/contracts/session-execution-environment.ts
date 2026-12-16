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

export interface CodingAgentSandboxHostServices {
	resolveWorkspacePathAccess(
		requestedPath: string,
		workspaceCwd: string,
	): Promise<CodingAgentSandboxWorkspacePathAccess>;
	assertPathNotDenied(targetPath: string, toolName: string): void;
	/** 递归搜索的根覆盖了敏感目录时拒绝：搜索会进入它，与直接访问它等价。 */
	assertSearchRootNotDenied(rootPath: string, toolName: string): void;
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
