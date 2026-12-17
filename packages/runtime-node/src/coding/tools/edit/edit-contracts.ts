import type { CodingToolFileMutationListener } from "@tengen/runtime-tools";
import type { ToolPathHost } from "../../shared/path-resolution.js";
export interface EditToolDetails {
	readonly diff: string;
	readonly firstChangedLine?: number;
	readonly appliedEdits?: number;
}

export interface EditOperations {
	readonly readFile: (absolutePath: string) => Promise<Buffer>;
	/** 提交当前调用读取的原字节，不能被另一次读取更新的路径缓存替代。 */
	readonly writeFile: (
		absolutePath: string,
		content: string,
		before?: Uint8Array,
		signal?: AbortSignal,
	) => Promise<void>;
	readonly access: (absolutePath: string) => Promise<void>;
}

export interface EditPathPolicy {
	readonly getRejectionReason: (absolutePath: string) => string | undefined;
}

export interface EditToolOptions {
	readonly operations?: EditOperations;
	/** 按调用固定存储端口，不能把不同会话的取消和版本记录写在共享工具上。 */
	readonly bindOperations?: (
		request: { sessionId: string; signal: AbortSignal },
		policy: EditPathPolicy,
	) => EditOperations;
	readonly pathPolicy: EditPathPolicy;
	/** 路径在哪台机器上解析；缺省为本机。远端项目必须换掉，见 {@link ToolPathHost}。 */
	readonly pathHost?: ToolPathHost;
	/** Committed file-mutation observer; errors are isolated from tool results. */
	readonly onFileMutated?: CodingToolFileMutationListener;
}
