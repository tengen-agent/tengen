import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { minimatch } from "minimatch";
import { resolveBuildResourceFilters } from "./build-resource-filters.mjs";

test("Windows packages include both the app icon and native drag icon", () => {
	assert.deepEqual(resolveBuildResourceFilters(new Set(["win32"])), [
		"pet/**/*",
		"app-icons/*-round.png",
		"icon.ico",
		"icon.png",
		"tray/win/*.ico",
	]);
});

test("platform-specific icon filters remain isolated", () => {
	assert.deepEqual(resolveBuildResourceFilters(new Set(["linux"])), ["pet/**/*", "app-icons/*-round.png", "icon.png"]);
	assert.deepEqual(resolveBuildResourceFilters(new Set(["darwin"])), [
		"pet/**/*",
		"app-icons/*-mac.png",
		"icon.icns",
		"icon.png",
		"icon-dock.png",
		"tray/mac/*.png",
	]);
});

// app-icon-service 在 macOS 读 <id>-mac.png，其余平台读 <id>-round.png；源文件 <id>.png 运行时不读。
test("each package ships exactly the app icon variant its platform loads", () => {
	const iconFiles = readdirSync(join(import.meta.dirname, "..", "build", "app-icons")).filter((name) =>
		name.endsWith(".png"),
	);
	const shipped = (family) =>
		iconFiles.filter((name) =>
			resolveBuildResourceFilters(new Set([family])).some((filter) => minimatch(`app-icons/${name}`, filter)),
		);
	const macIcons = iconFiles.filter((name) => name.endsWith("-mac.png"));
	const roundIcons = iconFiles.filter((name) => name.endsWith("-round.png"));
	assert.ok(macIcons.length > 0);
	assert.deepEqual(
		roundIcons.map((name) => name.replace(/-round\.png$/, "")),
		macIcons.map((name) => name.replace(/-mac\.png$/, "")),
	);

	assert.deepEqual(shipped("darwin"), macIcons);
	assert.deepEqual(shipped("win32"), roundIcons);
	assert.deepEqual(shipped("linux"), roundIcons);
});
