/**
 * 极早期启动阶段（零业务模块导入）检测当前 Electron 进程是否为无头 CLI 子命令模式。
 * 与 main.ts 中 parseOcrCliCommand / parseActionCliCommand / parsePdfCliCommand /
 * parseHelpCliCommand / parseAgentRpcCommand 的触发条件保持一致。
 */
export function isDesktopCliInvocation(argv: readonly string[]): boolean {
	return resolveCliUserDataDirName(argv, 0) !== null;
}

/**
 * 为 CLI 子命令模式解析独立的临时 `userData` 目录名；非 CLI 启动返回 `null`。
 * 供 entry.ts 在 app ready 之前同步设置 `app.setPath("userData", ...)`。
 */
export function resolveCliUserDataDirName(argv: readonly string[], pid = process.pid): string | null {
	if (argv.includes("--ocr-pdf") || argv.includes("--ocr-img")) return "tengen-ocr-cli";
	if (argv.includes("--html-to-pdf")) return "tengen-pdf-cli";

	for (let index = 1; index < argv.length; index += 1) {
		const token = argv[index];
		if (!token) continue;
		if (token === "ocr") return "tengen-ocr-cli";
		if (token === "action") return `tengen-action-cli-${pid}`;
		if (token === "pdf") return "tengen-pdf-cli";
	}

	if (argv.includes("-h") || argv.includes("--help")) return `tengen-help-cli-${pid}`;
	if (argv.includes("--agent-rpc")) return `tengen-agent-rpc-${pid}`;
	return null;
}
