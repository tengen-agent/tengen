import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PendingHomeMigration, readPendingHomeMigration } from "@tengen/action-rpc";
import { app, BrowserWindow } from "electron";
import { executeColdHomeMigration, type MigrationProgressEvent } from "../storage/home-migration-service.js";

function buildProgressHtml(isZh: boolean): string {
	const title = isZh ? "正在迁移 Tengen 数据目录" : "Migrating Tengen Data Directory";
	const subtitle = isZh
		? "仅复制并校验数据，不会删除原目录；完成后将自动重启。"
		: "Copying and verifying data without deleting the original folder; Tengen will restart automatically.";
	return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei UI", sans-serif; background: #14161e; color: #dce0ea; display: flex; align-items: center; justify-content: center; height: 100vh; user-select: none; }
  .card { width: 380px; padding: 24px; border-radius: 12px; border: 1px solid #2a2d38; background: #1a1c24; }
  h1 { margin: 0 0 8px; font-size: 16px; font-weight: 600; }
  p { margin: 0 0 18px; font-size: 12px; color: #8a90a0; line-height: 1.5; }
  .track { height: 6px; border-radius: 999px; background: #242732; overflow: hidden; }
  .bar { height: 100%; width: 12%; background: #6366f1; transition: width 160ms ease; }
  .meta { margin-top: 10px; font-size: 12px; color: #9ea4b5; display: flex; justify-content: space-between; gap: 8px; }
  .item { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 240px; }
</style>
</head>
<body>
  <div class="card">
    <h1>${title}</h1>
    <p>${subtitle}</p>
    <div class="track"><div id="bar" class="bar"></div></div>
    <div class="meta"><span id="stage" class="item">...</span><span id="pct">0%</span></div>
  </div>
  <script>
    window.__updateMigrationProgress = function(payload) {
      var bar = document.getElementById('bar');
      var stage = document.getElementById('stage');
      var pct = document.getElementById('pct');
      if (bar) bar.style.width = payload.percent + '%';
      if (stage) stage.textContent = payload.label;
      if (pct) pct.textContent = payload.percent + '%';
    };
  </script>
</body>
</html>`;
}

function formatProgressLabel(event: MigrationProgressEvent, isZh: boolean): { percent: number; label: string } {
	if (event.stage === "preparing") {
		return { percent: 5, label: isZh ? "准备迁移..." : "Preparing..." };
	}
	if (event.stage === "copying") {
		const ratio = event.totalBytes > 0 ? Math.min(1, event.copiedBytes / event.totalBytes) : 0.5;
		const percent = Math.min(84, Math.max(8, Math.round(8 + ratio * 76)));
		return {
			percent,
			label: event.currentItem
				? isZh
					? `复制 ${event.currentItem}`
					: `Copying ${event.currentItem}`
				: isZh
					? "正在复制文件..."
					: "Copying files...",
		};
	}
	if (event.stage === "rewriting") {
		return { percent: 90, label: isZh ? "升级路径引用并校验..." : "Updating path references..." };
	}
	return { percent: 96, label: isZh ? "提交新目录配置..." : "Finalizing..." };
}

/**
 * 执行已解析的挂起冷迁移任务，并在完成后触发重启退出。
 * 调用方（entry.ts）应在首次 await 之前已同步切换临时 `userData`，避免 Chromium 锁住源/目标目录。
 */
export async function runPendingColdMigration(plan: PendingHomeMigration): Promise<void> {
	await app.whenReady();

	const isZh = app.getLocale().toLowerCase().startsWith("zh");
	const win = new BrowserWindow({
		width: 440,
		height: 200,
		frame: false,
		resizable: false,
		minimizable: false,
		maximizable: false,
		closable: false,
		center: true,
		show: false,
		webPreferences: {
			contextIsolation: true,
			nodeIntegration: false,
		},
	});

	await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(buildProgressHtml(isZh))}`);
	win.show();

	await executeColdHomeMigration(plan, {
		onProgress: (event) => {
			if (win.isDestroyed()) return;
			const payload = formatProgressLabel(event, isZh);
			void win.webContents
				.executeJavaScript(
					`window.__updateMigrationProgress && window.__updateMigrationProgress(${JSON.stringify(payload)})`,
				)
				.catch(() => undefined);
		},
	});

	if (!win.isDestroyed()) {
		win.destroy();
	}

	app.relaunch({ args: process.argv.slice(1) });
	app.exit(0);
}

/**
 * 启动早期冷迁移执行器：仅当引导目录存在 `pending-migration.json` 时运行。
 * 使用临时 userData 启动最小进度窗，确保源目录与目标目录均无 Chromium 文件锁。
 * 返回 `true` 表示本次启动已被冷迁移接管并触发重启，调用方无需再导入主进程。
 */
export async function runPendingColdMigrationIfNeeded(): Promise<boolean> {
	const plan = readPendingHomeMigration();
	if (!plan) return false;

	app.setPath("userData", join(tmpdir(), `tengen-cold-migration-${process.pid}`));
	await runPendingColdMigration(plan);
	return true;
}
