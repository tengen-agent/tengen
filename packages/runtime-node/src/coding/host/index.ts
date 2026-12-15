export type { CodingToolExecutable, CodingToolExecutableResolver } from "@tengen/runtime-tools/coding";
export {
	createNodeTemporaryBackgroundCommandOutputStore,
	openNodeFileBackgroundCommandOutput,
} from "./background-command-output.js";
export {
	createNodeBackgroundTaskStorage,
	type NodeBackgroundTaskStorage,
	type NodeBackgroundTaskStorageOptions,
} from "./background-task-storage.js";
export {
	createNodeHostBashExecutor,
	type NodeHostBashExecutionOptions,
	type NodeHostBashExecutor,
	type NodeHostBashExecutorOptions,
	type NodeHostBashOperationOptions,
	type NodeHostBashOperations,
	type NodeHostBashResult,
	type NodeHostBashShell,
} from "./bash-executor.js";
export { createNodeCommandProcessHost, NodeCommandProcessAbortedError } from "./command-process.js";
export {
	createDesktopImageTextRecognizer,
	type DesktopImageTextRecognizerOptions,
	getNodeImageTextRecognizer,
} from "./desktop-image-text-recognizer.js";
export {
	createNodeDetachedProcessRegistry,
	type NodeDetachedProcessRegistryOptions,
} from "./detached-process-registry.js";
export {
	createLocalCodingToolExecutableResolver,
	findExecutablesOnPath,
	isShimExecutablePath,
	type LocalCodingToolExecutableResolverOptions,
	probeExecutableVersion,
} from "./executable-resolver.js";
export {
	createNodeFileInspectionOperations,
	type NodeFileInspectionOperations,
} from "./file-inspection.js";
export { type BashLocatorOptions, findGitBash } from "./git-bash-locator.js";
export {
	createNodeBackgroundCommandHost,
	createNodeForegroundCommandHost,
	type NodeBackgroundCommandHostOptions,
	type NodeForegroundCommandHostOptions,
	type NodeShellCommand,
} from "./local-command-host.js";
export * from "./managed-executables/index.js";
export {
	classifyNodeShell,
	createNodeShellEnvironment,
	getNodeShellCommandPrefix,
	isWindowsCmdShell,
	isWindowsPowerShellShell,
	type NodeShellKind,
	prependCommandPrefixes,
	type ResolveNodeShellOptions,
	resolveNodeCommandToolName,
	resolveNodeShell,
	resolveNodeShellCommandPrefix,
	WINDOWS_POWERSHELL_UTF8_COMMAND_PREFIX,
} from "./node-shell.js";
export {
	createNodePathBoundaryClassifier,
	type NodePathBoundaryClassifier,
	type NodePathBoundaryClassifierOptions,
} from "./path-boundary-classifier.js";
export { killNodeProcessTree } from "./process-tree.js";
export {
	createNodeSandboxCodingToolEnvironment,
	type NodeSandboxCodingToolEnvironment,
	type NodeSandboxCodingToolEnvironmentOptions,
} from "./sandbox-tool-environment.js";
export {
	createNodeHostSessionCommandEnvironment,
	type NodeHostSessionCommandEnvironment,
	type NodeHostSessionCommandEnvironmentOptions,
} from "./session-command-environment.js";
export { type DetectShellCandidatesOptions, detectShellCandidates, type ShellCandidate } from "./shell-candidates.js";
export {
	createNodeTengenDesktopCommandPort,
	getNodeTengenDesktopCommandPort,
	type NodeTengenDesktopCommandPortOptions,
} from "./tengen-desktop-command-port.js";
export {
	createNodeHostCodingToolEnvironment,
	type NodeHostCodingToolEnvironmentOptions,
} from "./tool-environment.js";
export {
	isInternalWslDistro,
	type ListWslDistrosOptions,
	listWslDistros,
	parseWslDistroList,
	type WslDistro,
} from "./wsl-distros.js";
