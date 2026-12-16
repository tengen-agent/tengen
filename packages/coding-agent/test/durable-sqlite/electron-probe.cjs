const assert = require("node:assert/strict");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");

// 只由独立的 Electron 实验进程执行，不加载 Tengen 应用、配置或窗口。
async function verify() {
	const { probeOfflineView } = await import(pathToFileURL(join(__dirname, "offline-view.ts")).href);
	const result = await probeOfflineView();
	assert.deepEqual(result, { kinds: ["pi.user", "pi.assistant"], calls: 1 });
	return { role: process.type, node: process.versions.node, electron: process.versions.electron, ...result };
}

if (!process.versions.electron) {
	const { spawnSync } = require("node:child_process");
	const { mkdtempSync, rmSync } = require("node:fs");
	const { createRequire } = require("node:module");
	const desktop = createRequire(join(__dirname, "../../../../apps/desktop/package.json"));
	const directory = mkdtempSync(join(__dirname, ".electron-"));
	try {
		const env = { ...process.env };
		delete env.ELECTRON_RUN_AS_NODE;
		const child = spawnSync(desktop("electron"), [
			`--user-data-dir=${directory}`, "--disable-background-networking", __filename,
		], { stdio: "inherit", timeout: 45000, env });
		if (child.error) throw child.error;
		process.exitCode = child.status ?? 1;
	} finally {
		rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
	}
} else if (process.type === "utility") {
	verify().then(
		(result) => {
			process.parentPort.once("message", () => process.exit(0));
			process.parentPort.postMessage(result);
		},
		(error) => {
			console.error(error);
			process.exit(1);
		},
	);
} else {
	assert.equal(process.type, "browser");
	const { app, utilityProcess } = require("electron");
	assert.ok(app.commandLine.hasSwitch("user-data-dir"), "Missing isolated user data directory");
	app.disableHardwareAcceleration();
	let child;
	const timeout = setTimeout(() => {
		console.error("SQLite smoke test timed out");
		child?.kill();
		app.exit(1);
	}, 30000);
	app.whenReady().then(async () => {
		const main = await verify();
		console.log(JSON.stringify(main));
		child = utilityProcess.fork(__filename, [], { serviceName: "durable-sqlite-probe" });
		let success = false;
		child.on("message", (result) => {
			success = result?.role === "utility" && result.calls === 1;
			console.log(JSON.stringify(result));
			child.postMessage("received");
		});
		child.on("exit", (code) => {
			clearTimeout(timeout);
			if (!success) console.error(`Utility exited before confirming the read: ${code}`);
			app.exit(success && code === 0 ? 0 : 1);
		});
	}).catch((error) => {
		console.error(error);
		child?.kill();
		app.exit(1);
	});
}
