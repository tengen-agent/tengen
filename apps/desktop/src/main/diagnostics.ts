import { createSocket } from "node:dgram";
import { createConnection } from "node:net";
import { app } from "electron";
import {
	type AppLogLevel,
	configureAppLogging,
	getAppLogger,
	getAppLogPath,
	patchConsoleToAppLogger,
	writeAppLog,
} from "./logger.js";

let diagnosticsInstalled = false;
const diagnosticsLog = getAppLogger("diagnostics");

export function writeDiagnosticLog(level: AppLogLevel, ...args: unknown[]): void {
	try {
		writeAppLog(level, "diagnostics", ...args);
	} catch {
		// Logging must never become a startup failure.
	}
}

export function getDiagnosticsLogPath(): string {
	return getAppLogPath();
}

// macOS 14+/15+ 的 Local Network Privacy 在 app 第一次访问局域网（192.168.x、
// 10.x、mDNS 等）时会弹"允许查找并连接本地网络上的设备"对话框，未授权时所有
// 局域网请求被静默拒绝并返回 EHOSTUNREACH（errno -65），表现为 OpenAI / Anthropic
// SDK 抛 "Connection error."。
//
// 触发条件：(1) Info.plist 必须声明 NSLocalNetworkUsageDescription +
// NSBonjourServices，(2) app 必须实际发起 *被内核识别为本地网络访问* 的 syscall。
// 仅靠 mDNS 多播在新版 macOS 上不稳：内核常常不把多播 send 记入"本地网络访问"，
// 导致 app 一直进不了「系统设置 → 隐私与安全性 → 本地网络」列表，用户无法授权。
//
// 实测稳定的做法是 **主动 unicast TCP connect 到 RFC1918 私网地址**。即使连接
// 失败（端口拒绝 / 不可达 / 超时）都没关系，内核已经把这次 connect syscall
// 记为本地网络访问，TCC 就会把 app 注册进列表。多打几个不同私网段确保命中。
// mDNS 多播保留作为辅助。
//
// 必须在 app.whenReady() 之后调用，否则主进程的 bundle identity 还没在
// launchd / TCC 子系统里就位，syscall 关联不到 com.tengen.desktop。
const UNICAST_PROBE_TARGETS: ReadonlyArray<{ host: string; port: number }> = [
	{ host: "192.168.0.1", port: 1 },
	{ host: "10.0.0.1", port: 1 },
	{ host: "172.16.0.1", port: 1 },
];

function probeUnicastLocalNetwork(): void {
	for (const target of UNICAST_PROBE_TARGETS) {
		try {
			const socket = createConnection({ host: target.host, port: target.port });
			socket.setTimeout(500);
			const cleanup = () => {
				try {
					socket.destroy();
				} catch {
					// already destroyed
				}
			};
			socket.once("connect", () => {
				diagnosticsLog.debug("unicast connected", target);
				cleanup();
			});
			socket.once("error", (err: NodeJS.ErrnoException) => {
				// 期望大概率失败 —— ECONNREFUSED / EHOSTUNREACH / ETIMEDOUT 都算
				// 成功触发了内核记录，只看 syscall 是否发出。
				diagnosticsLog.debug("unicast attempt", target, err.code ?? err.message);
				cleanup();
			});
			socket.once("timeout", () => {
				diagnosticsLog.debug("unicast timeout", target);
				cleanup();
			});
		} catch (err) {
			diagnosticsLog.warn("unicast probe threw", target, err);
		}
	}
}

function probeMulticastLocalNetwork(): void {
	try {
		const socket = createSocket({ type: "udp4", reuseAddr: true });
		socket.on("error", (err) => {
			diagnosticsLog.warn("mDNS probe socket error", err);
			try {
				socket.close();
			} catch {
				// already closed
			}
		});
		socket.bind(0, () => {
			try {
				socket.setMulticastTTL(1);
			} catch {
				// best effort
			}
			// 最小 DNS query header（12 字节全 0），mDNS 解析方会忽略。
			const probe = Buffer.alloc(12, 0);
			socket.send(probe, 5353, "224.0.0.251", (err) => {
				if (err) {
					diagnosticsLog.warn("mDNS probe send failed", err);
				} else {
					diagnosticsLog.debug("mDNS probe sent");
				}
				setTimeout(() => {
					try {
						socket.close();
					} catch {
						// already closed
					}
				}, 200);
			});
		});
	} catch (err) {
		diagnosticsLog.warn("failed to send mDNS probe", err);
	}
}

export function registerLocalNetworkAccess(): void {
	if (process.platform !== "darwin") return;
	probeUnicastLocalNetwork();
	probeMulticastLocalNetwork();
}

export function installMainDiagnostics(): void {
	if (diagnosticsInstalled) return;
	diagnosticsInstalled = true;

	configureAppLogging();
	patchConsoleToAppLogger();

	process.on("uncaughtException", (error) => {
		diagnosticsLog.error("uncaughtException", error);
	});

	process.on("unhandledRejection", (reason) => {
		diagnosticsLog.error("unhandledRejection", reason);
	});

	process.on("warning", (warning) => {
		diagnosticsLog.warn("process warning", warning);
	});

	app.on("render-process-gone", (_event, webContents, details) => {
		diagnosticsLog.error("render-process-gone", {
			id: webContents.id,
			url: webContents.getURL(),
			details,
		});
	});

	app.on("child-process-gone", (_event, details) => {
		diagnosticsLog.error("child-process-gone", details);
	});

	app.on("will-quit", (_event) => {
		diagnosticsLog.info("will-quit");
	});

	app.on("quit", (_event, exitCode) => {
		writeDiagnosticLog("log", "quit", { exitCode });
	});

	// 启动时打印关键 env —— 排查 "终端启动 OK / Finder 启动异常" 这类
	// launchd vs shell 环境差异问题（PATH / proxy / TENGEN_SERVER_URL 等）的
	// 第一手依据。
	diagnosticsLog.info("startup", {
		version: app.getVersion(),
		platform: process.platform,
		arch: process.arch,
		node: process.versions.node,
		electron: process.versions.electron,
		execPath: process.execPath,
		cwd: process.cwd(),
		argv: process.argv,
		env: {
			PATH: process.env.PATH,
			SHELL: process.env.SHELL,
			HOME: process.env.HOME,
			LANG: process.env.LANG,
			hasHTTPProxy: !!(process.env.HTTP_PROXY ?? process.env.http_proxy),
			hasHTTPSProxy: !!(process.env.HTTPS_PROXY ?? process.env.https_proxy),
			hasAllProxy: !!(process.env.ALL_PROXY ?? process.env.all_proxy),
			NO_PROXY: process.env.NO_PROXY ?? process.env.no_proxy,
			TENGEN_SERVER_URL: process.env.TENGEN_SERVER_URL,
		},
	});
}
