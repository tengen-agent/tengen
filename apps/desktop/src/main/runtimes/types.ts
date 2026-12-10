import type { RuntimeType } from "./paths.js";

export type { RuntimeType };

/** 运行时来源：Tengen 私有安装或复用本机环境。 */
export type RuntimeSource = "managed" | "system";

/** 单个运行时的对外状态(给 IPC / 设置面板)。 */
export interface RuntimeStatus {
	type: RuntimeType;
	/** 实际生效的解释器是否可用。 */
	ready: boolean;
	recommendedVersion: string;
	managedVersion?: string;
	executablePath?: string;
	activeVersion?: string;
	activeSource?: RuntimeSource;
	system?: { path: string; version: string; compatible: boolean };
	/** 当前平台是否提供私有安装。 */
	supported: boolean;
}

/** Git 缺失时给用户的安装方式，按平台决定。 */
export type GitInstallGuide =
	/** macOS：调起系统的命令行开发者工具安装窗口。 */
	| { kind: "xcode-clt" }
	/** Windows：下载 MinGit 到 ~/.tengen/runtimes，只在 Tengen 内生效。 */
	| { kind: "managed-download"; version: string }
	/** Linux：给出发行版的包管理器命令；识别不出发行版时为 null。 */
	| { kind: "package-manager"; command: string | null }
	/** 其余情况只能引导用户去官网下载。 */
	| { kind: "manual" };

/** Git 的对外状态；保持系统 Git 优先（ADR-0134）。 */
export interface GitToolStatus {
	available: boolean;
	/** 实际生效的来源（可用时）。 */
	source?: RuntimeSource;
	version?: string;
	executablePath?: string;
	install: GitInstallGuide;
}

export interface RuntimesStatus {
	node: RuntimeStatus;
	python: RuntimeStatus;
	git: GitToolStatus;
}
