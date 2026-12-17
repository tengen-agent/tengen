import { isAbsolute as isLocalAbsolutePath } from "node:path";
import {
	type BackgroundCommandTaskStore,
	collectToolProcess,
	createBackgroundCommandService,
	createBackgroundCommandToolExecutor,
	createBashToolRegistration,
	createEditToolRegistration,
	createFindToolRegistration,
	createForegroundCommandToolExecutor,
	createGlobToolRegistration,
	createGrepToolRegistration,
	createLsToolRegistration,
	createNodeCommandSession,
	createReadToolRegistration,
	createTreeToolRegistration,
	createWriteToolRegistration,
	type EditPathPolicy,
	getNodeTengenDesktopCommandPort,
	type ReadToolOptions,
	remotePosixToolPathHost,
	type ToolPathHost,
	type WritePathPolicy,
} from "@tengen/runtime-node/coding";
import type {
	BackgroundCommandService,
	CodingToolFileMutationListener,
	CodingToolRegistration,
} from "@tengen/runtime-tools";
import type { SshConnection } from "@tengen/ssh-transport";
import { createSshBackgroundCommandHost } from "./ssh-background-command-host.js";
import { createSshForegroundCommandOperations } from "./ssh-command-operations.js";
import { createSshLsOperations, createSshReadSource, type SshReadOperationsOptions } from "./ssh-file-operations.js";
import { createSshExecutableResolver, createSshToolProcessSpawner } from "./ssh-tool-process.js";

export interface SshCodingToolEnvironmentOptions extends SshReadOperationsOptions {
	readonly connection: SshConnection;
	readonly sessionId?: string;
	readonly enableBackgroundTasks?: boolean;
	readonly readSessionId?: () => string;
	/**
	 * 远端工作目录的**绝对路径**，不是 `ssh://…` 标识。
	 *
	 * 工具内部所有的相对路径解析、路径越界判断和结果里的相对路径都基于它，传 URI
	 * 会让这些计算得出既不是本地也不是远端的第三种路径。URI 只是 Desktop 层的项目
	 * 主键，进入工具环境前就该解析掉。
	 */
	readonly remoteCwd: string;
	readonly editPathPolicy: EditPathPolicy;
	readonly writePathPolicy: WritePathPolicy;
	readonly readOptions?: Pick<ReadToolOptions, "binaryContentHint" | "preserveFullText">;
	readonly blockUntilSec?: number;
	/** Committed file-mutation observer; errors are isolated from tool results. */
	readonly onFileMutated?: CodingToolFileMutationListener;
	/** 本机的持久后台任务存储；不给时后台任务输出只写本机临时文件。 */
	readonly backgroundTaskStore?: BackgroundCommandTaskStore;
}

export interface SshCodingToolEnvironment {
	readonly registrations: readonly CodingToolRegistration[];
	readonly backgroundService: BackgroundCommandService;
	dispose(): void;
}

/**
 * 远程项目的 Coding Agent 工具集。
 *
 * 复用 runtime-node 的工具实现，只把它们的文件与命令端口换成 SSH 版；模型看到的
 * schema、描述和结果格式与本地完全一致。
 *
 * 搜索类工具（grep / glob / find / dir_tree）同样注册：它们的 ripgrep / fd 改在远端启动，
 * 命中来自正确的那台机器。远端没装时工具会明说，模型改用 bash 里的 grep / find。
 */
export function createSshCodingToolEnvironment(options: SshCodingToolEnvironmentOptions): SshCodingToolEnvironment {
	const { connection, remoteCwd } = options;
	// 路径一律按远端解析：不探本机磁盘、不按本机家目录展开 `~`、固定 POSIX 语义。
	const pathHost = remotePosixToolPathHost;
	// 仅在配置了本机只读目录时，允许 read 保留本机绝对路径（例如 Windows 盘符路径），
	// 避免先被 POSIX pathHost 拼到 remoteCwd 下，再交由宿主读源校验。
	const readPathHost: ToolPathHost =
		options.localReadRoots && options.localReadRoots.length > 0
			? {
					...pathHost,
					path: {
						...pathHost.path,
						isAbsolute: (value) => pathHost.path.isAbsolute(value) || isLocalAbsolutePath(value),
					},
				}
			: pathHost;
	const reads = createSshReadSource(connection, options);
	const lsOperations = createSshLsOperations(connection);
	const isDirectory = async (absolutePath: string): Promise<boolean> =>
		(await lsOperations.stat(absolutePath)).isDirectory();
	const search = {
		pathHost,
		spawnProcess: createSshToolProcessSpawner(connection),
		executableResolver: createSshExecutableResolver(connection),
	};
	// 本机环境变量不进远端。远端自己的 PATH 由登录 shell 提供。
	const environment = () => ({});
	const commandSession = createNodeCommandSession({
		cwd: remoteCwd,
		sessionId: options.sessionId,
		enableBackgroundTasks: options.enableBackgroundTasks,
		readSessionId: options.readSessionId,
		remote: true,
	});
	const backgroundService = createBackgroundCommandService({
		commandSession,
		...createSshBackgroundCommandHost(connection, options.backgroundTaskStore),
	});
	const foregroundExecutor = createForegroundCommandToolExecutor({
		commandSession,
		operations: createSshForegroundCommandOperations(connection),
		environment,
		pathHost,
		blockUntilSec: options.blockUntilSec,
	});
	const commandExecutor = createBackgroundCommandToolExecutor({
		commandSession,
		blockUntilSec: options.blockUntilSec,
		environment,
		pathHost,
		foregroundExecutor,
		backgroundService,
	});

	return {
		registrations: [
			createReadToolRegistration(remoteCwd, {
				...options.readOptions,
				pathHost: readPathHost,
				// 远端 PDF 的字节经 SSH 取回后，交给本机 Tengen Desktop 解析与渲染。
				desktop: getNodeTengenDesktopCommandPort(),
				readSource: reads.readSource,
				readSignal: reads.readSignal,
				processRead: reads.processRead,
			}),
			createEditToolRegistration(remoteCwd, {
				pathPolicy: options.editPathPolicy,
				pathHost,
				bindOperations: reads.bindMutation,
				onFileMutated: options.onFileMutated,
			}),
			createWriteToolRegistration(remoteCwd, {
				pathPolicy: options.writePathPolicy,
				pathHost,
				bindOperations: reads.bindMutation,
				onFileMutated: options.onFileMutated,
			}),
			createLsToolRegistration(remoteCwd, { pathHost, operations: lsOperations }),
			createGrepToolRegistration(remoteCwd, { ...search, operations: { isDirectory } }),
			createGlobToolRegistration(remoteCwd, { ...search, operations: { isDirectory } }),
			createFindToolRegistration(remoteCwd, search),
			createTreeToolRegistration(remoteCwd, {
				...search,
				// 目录是否存在也得问远端：缺省实现查的是本机磁盘。
				operations: {
					exists: lsOperations.exists,
					stat: lsOperations.stat,
					runFd: async (fdPath, args, signal) => {
						const result = await collectToolProcess(search.spawnProcess, fdPath, args, signal);
						return { status: result.code, stdout: result.stdout, stderr: result.stderr };
					},
				},
			}),
			createBashToolRegistration(remoteCwd, { executor: commandExecutor }),
		],
		backgroundService,
		// 连接的生命周期由连接管理器按主机持有，会话结束不该把它关掉——同一台主机上
		// 的其它会话还在用同一条 ControlMaster。这里只收掉本会话自己的后台任务。
		dispose() {
			commandSession.dispose();
			reads.dispose();
			backgroundService.dispose();
		},
	};
}
