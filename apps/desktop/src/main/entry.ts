import { join } from "node:path";
import { getTengenHomePath, TENGEN_HOME_ENV } from "@tengen/action-rpc";
import { app } from "electron";
import { isDesktopCliInvocation } from "./bootstrap/cli-detection.js";
import {
	migrateLegacyUserDataIfNeeded,
	shouldRedirectPackagedUserData,
} from "./bootstrap/legacy-userdata-migration.js";

/**
 * 两阶段主进程启动入口（零业务 store 静态导入）：
 * 1. 先解析最终 `TENGEN_HOME`（env > home-pointer.json > ~/.tengen）并注入 `process.env.TENGEN_HOME`；
 * 2. 若存在挂起的冷迁移任务，在加载任何业务模块和单实例锁之前执行冷迁移并重启；
 * 3. 正式版 GUI 模式将 Electron `userData` 收敛到 `<TengenHome>/electron-user-data`（老用户升级自动迁入核心状态）；
 * 4. 再动态导入 `./main.js`，确保 40+ 个模块顶层的 `getTengenHomePath()` 与 `app.requestSingleInstanceLock()`
 *    全部基于最终目录生效。
 */
async function bootstrapDesktopMain(): Promise<void> {
	const isCliMode = isDesktopCliInvocation(process.argv);
	const tengenHome = getTengenHomePath();
	process.env[TENGEN_HOME_ENV] = tengenHome;

	if (!isCliMode) {
		const { runPendingColdMigrationIfNeeded } = await import("./bootstrap/cold-migration-runner.js");
		const handled = await runPendingColdMigrationIfNeeded();
		if (handled) return;
	}

	if (
		shouldRedirectPackagedUserData({
			isCliMode,
			isPackaged: app.isPackaged,
			argv: process.argv,
			env: process.env,
		})
	) {
		const legacyUserDataDir = app.getPath("userData");
		const targetUserDataDir = join(tengenHome, "electron-user-data");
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

	await import("./main.js");
}

void bootstrapDesktopMain().catch((error: unknown) => {
	console.error("[bootstrap] fatal desktop entry error:", error);
	app.exit(1);
});
