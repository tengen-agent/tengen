import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it("按公开 bin 和 exports 运行真实构建入口", () => {
	const root = resolve(import.meta.dirname, "..");
	const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	const dir = mkdtempSync(join(tmpdir(), "plugin-cli-entry-"));
	try {
		execFileSync("pnpm", ["exec", "vp", "pack", "--out-dir", join(dir, "dist")], { cwd: root });
		const output = execFileSync(process.execPath, [join(dir, manifest.bin["tengen-plugin-cli"]), "--help"], {
			encoding: "utf8",
		});
		expect(output).toContain("tengen-plugin-cli init");
		expect(output).toContain("tengen-plugin-cli add");
		expect(manifest.main).toBe(manifest.exports["."].import);
		execFileSync(process.execPath, ["--check", join(dir, manifest.main)]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
