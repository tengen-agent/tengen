import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

it("loads CommonJS dependencies requiring Node builtins in the desktop ESM bundle", () => {
	const root = mkdtempSync(join(tmpdir(), "tengen-main-esm-"));
	try {
		// extract-zip 在主进程初始化阶段同步加载 fs。浏览器平台的 require shim 能构建，但加载时就会失败。
		writeFileSync(join(root, "dependency.cjs"), 'module.exports = require("fs").readFileSync;');
		writeFileSync(join(root, "entry.mjs"), 'import read from "./dependency.cjs"; console.log(read("fixture.txt", "utf8"));');
		writeFileSync(join(root, "fixture.txt"), "desktop-main-loaded");
		// 使用与 vp build 相同的 cwd 和配置，仅替换入口，避免依赖其他工作区已生成的 dist。
		const build = `
			import { build } from "vite";
			await build({
				configFile: "vite.main.config.ts",
				build: { lib: { entry: process.argv[1], fileName: () => "main.mjs" }, outDir: process.argv[2] },
			});
		`;
		execFileSync(process.execPath, ["--input-type=module", "-e", build, join(root, "entry.mjs"), join(root, "out")], {
			cwd: join(import.meta.dirname, ".."),
		});
		const result = execFileSync(process.execPath, [join(root, "out", "main.mjs")], { cwd: root, encoding: "utf8" });
		expect(result.trim()).toBe("desktop-main-loaded");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
