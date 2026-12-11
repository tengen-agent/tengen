/**
 * 极早期启动阶段（零业务模块导入）检测当前 Electron 进程是否为无头 CLI 子命令模式。
 * 与 main.ts 中 parseOcrCliCommand / parseActionCliCommand / parsePdfCliCommand /
 * parseHelpCliCommand / parseAgentRpcCommand 的触发条件保持一致。
 */
export function isDesktopCliInvocation(argv: readonly string[]): boolean {
	if (argv.includes("--agent-rpc")) return true;
	if (argv.includes("-h") || argv.includes("--help")) return true;
	if (argv.includes("--html-to-pdf") || argv.includes("--ocr-pdf") || argv.includes("--ocr-img")) return true;

	for (let index = 1; index < argv.length; index += 1) {
		const token = argv[index];
		if (!token) continue;
		if (token === "action" || token === "pdf" || token === "ocr") {
			return true;
		}
	}
	return false;
}
