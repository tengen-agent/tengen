import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTengenHomePath, readPendingHomeMigration, TENGEN_HOME_ENV } from "@tengen/action-rpc";
import { app, protocol } from "electron";
import { resolveCliUserDataDirName } from "./bootstrap/cli-detection.js";
import {
	migrateLegacyUserDataIfNeeded,
	shouldRedirectPackagedUserData,
} from "./bootstrap/legacy-userdata-migration.js";
import { registerDesktopPrivilegedSchemes } from "./bootstrap/privileged-schemes.js";
import { configureRemoteVideoEncoding } from "./remote-control/remote-video-encoding.js";

const DISABLE_QUIC_SWITCH = "disable-quic";

function readEarlyModelHttp3Enabled(tengenHome: string): boolean {
	try {
		const raw = readFileSync(join(tengenHome, "desktop-app", "config.json"), "utf8");
		const parsed: unknown = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null && (parsed as { modelHttp3?: unknown }).modelHttp3 === true;
	} catch {
		return false;
	}
}

function applyEarlyPreReadySwitches(options: {
	readonly isCliMode: boolean;
	readonly cliUserDataDir: string | null;
	readonly tengenHome: string;
}): void {
	configureRemoteVideoEncoding(app.commandLine, process.platform, process.versions.chrome ?? "");

	if (options.isCliMode && options.cliUserDataDir) {
		app.setPath("userData", join(tmpdir(), options.cliUserDataDir));
		app.commandLine.appendSwitch("disable-gpu");
		app.commandLine.appendSwitch("disable-gpu-shader-disk-cache");
		app.commandLine.appendSwitch("disk-cache-size", "0");
		if (process.platform === "linux") {
			app.commandLine.appendSwitch("no-sandbox");
			app.commandLine.appendSwitch("disable-dev-shm-usage");
		}
		process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = "true";
	} else {
		app.commandLine.appendSwitch("js-flags", "--max-old-space-size=4096");
		if (
			shouldRedirectPackagedUserData({
				isCliMode: false,
				isPackaged: app.isPackaged,
				argv: process.argv,
				env: process.env,
			})
		) {
			const legacyUserDataDir = app.getPath("userData");
			const targetUserDataDir = join(options.tengenHome, "electron-user-data");
			try {
				migrateLegacyUserDataIfNeeded({
					legacyUserDataDir,
					targetUserDataDir,
				});
			} catch (error) {
				// 自动迁移失败不阻塞启动，保留原路径与错误日志供诊断。
				console.error("[bootstrap] failed to migrate legacy userData:", error);
			}
			app.setPath("userData", targetUserDataDir);
		}
	}

	// 模型请求走 Chromium 网络栈，HTTP/3 偏好必须在 app ready 前以进程级开关生效。
	if (!readEarlyModelHttp3Enabled(options.tengenHome) && !app.commandLine.hasSwitch(DISABLE_QUIC_SWITCH)) {
		app.commandLine.appendSwitch(DISABLE_QUIC_SWITCH);
	}
}

/**
 * 两阶段主进程启动入口（零业务 store 静态导入）：
 * 1. 先同步解析最终 `TENGEN_HOME`（env > home-pointer.json > ~/.tengen）并注入 `process.env.TENGEN_HOME`；
 * 2. 同步检测挂起的冷迁移任务，若有则先同步切换临时 `userData` 再异步执行冷迁移并重启；
 * 3. 在首个 `await` 之前同步完成全部 Electron pre-ready 注册（`protocol.registerSchemesAsPrivileged`、
 *    `app.setPath("userData", ...)` 与 Chromium 命令行开关），避免异步 `import("./main.js")` 期间
 *    Electron 进入 ready 导致 `registerSchemesAsPrivileged` 抛错崩溃或开关失效；
 * 4. 最后动态导入 `./main.js`，确保 40+ 个模块顶层的 `getTengenHomePath()` 与 `app.requestSingleInstanceLock()`
 *    全部基于最终目录生效。
 */
function bootstrapDesktopMain(): Promise<void> {
	const cliUserDataDir = resolveCliUserDataDirName(process.argv, process.pid);
	const isCliMode = cliUserDataDir !== null;
	const tengenHome = getTengenHomePath();
	process.env[TENGEN_HOME_ENV] = tengenHome;

	if (!isCliMode) {
		const pendingMigration = readPendingHomeMigration();
		if (pendingMigration) {
			app.setPath("userData", join(tmpdir(), `tengen-cold-migration-${process.pid}`));
			return import("./bootstrap/cold-migration-runner.js").then(({ runPendingColdMigration }) =>
				runPendingColdMigration(pendingMigration),
			);
		}
	}

	registerDesktopPrivilegedSchemes(protocol);
	applyEarlyPreReadySwitches({ isCliMode, cliUserDataDir, tengenHome });

	return import("./main.js").then(() => undefined);
}

void bootstrapDesktopMain().catch((error: unknown) => {
	console.error("[bootstrap] fatal desktop entry error:", error);
	app.exit(1);
});
