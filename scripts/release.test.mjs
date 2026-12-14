import { execFileSync, execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createReleaseArtifacts } from "./release.mjs";

let root;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "tengen-release-"));
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function manifest(dir, pkg) {
	mkdirSync(join(root, dir), { recursive: true });
	const path = join(root, dir, "package.json");
	writeFileSync(path, JSON.stringify(pkg));
	return path;
}

describe("CLI npm distribution", () => {
	it("packs the generated CLI manifest and emits install instructions for this exact package", () => {
		const version = "1.2.3";
		manifest("apps/cli-host/dist/npm", { name: "@tengen-agent/cli", version, bin: { tengen: "cli.mjs" } });
		writeFileSync(join(root, "apps/cli-host/dist/npm/cli.mjs"), "#!/usr/bin/env node\n");
		createReleaseArtifacts(version, {
			root,
			execute(command, { cwd }) {
				// 编译产物由上面的独立夹具提供，实际交给 npm 打包；测试不安装依赖、不发布。
				if (command.startsWith("pnpm ")) return;
				if (!command.startsWith("npm pack ")) throw new Error(`unexpected command: ${command}`);
				return execSync(command, { cwd, encoding: "utf8", env: { ...process.env, npm_config_offline: "true" } });
			},
		});
		const dir = join(root, "releases/v1.2.3");
		expect(existsSync(join(dir, "tengen-agent-cli-1.2.3.tgz"))).toBe(true);
		const guide = readFileSync(join(dir, "INSTALL.md"), "utf8");
		expect(guide).toContain("npm install -g ./tengen-agent-cli-1.2.3.tgz");
		expect(guide).toContain("npm install -g @tengen-agent/cli@1.2.3");
		expect(guide).not.toContain("pi-linux");
	});

	it("refuses a stale CLI tarball before generating release notes", () => {
		const execute = () => JSON.stringify([{ name: "@tengen-agent/cli", version: "1.2.2", filename: "stale.tgz" }]);
		expect(() => createReleaseArtifacts("1.2.3", { root, execute })).toThrow("Expected @tengen-agent/cli@1.2.3");
		expect(existsSync(join(root, "releases/v1.2.3/INSTALL.md"))).toBe(false);
	});

	it("preserves workspace links and external versions during lockstep version sync", () => {
		manifest("packages/ui", { name: "@tengen-agent/ui", version: "0.1.1" });
		manifest("packages/toolkit", { name: "@tengen/toolkit", version: "0.1.0" });
		manifest("packages/ai", { name: "@tengen/ai", version: "0.1.0" });
		const file = manifest("packages/agent", {
			name: "@tengen/agent-core",
			version: "0.1.0",
			dependencies: { "@tengen/ai": "workspace:*", external: "^1.0.0" },
			devDependencies: { "@tengen/toolkit": "^0.1.0", typescript: "catalog:" },
		});
		execFileSync(process.execPath, [join(import.meta.dirname, "sync-versions.js")], { cwd: root });
		expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
			dependencies: { "@tengen/ai": "workspace:*", external: "^1.0.0" },
			devDependencies: { "@tengen/toolkit": "workspace:^", typescript: "catalog:" },
		});
	});
});
