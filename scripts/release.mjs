#!/usr/bin/env node
// 仅生成本地发行归档。版本来自 CLI Host，Git 操作和 npm 发布不在本脚本内进行。
import { execSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function run(cmd, { cwd, silent = false }) {
	return execSync(cmd, { cwd, encoding: "utf-8", stdio: silent ? "pipe" : "inherit" });
}

export function createReleaseArtifacts(version, { root = process.cwd(), execute = run } = {}) {
	if (!/^\d+\.\d+\.\d+$/u.test(version)) throw new Error("Invalid CLI version");
	const releaseDir = join(root, "releases", `v${version}`);
	mkdirSync(releaseDir, { recursive: true });

	// 只打包最终 CLI 清单，不将私有工作区引用或上次构建的原生二进制带入发行目录。
	execute("pnpm exec turbo run build --filter=@tengen/cli-host", { cwd: root });
	execute("pnpm --dir apps/cli-host run build:npm", { cwd: root });
	const packOutput = execute(`npm pack ./apps/cli-host/dist/npm --json --pack-destination releases/v${version}`, {
		cwd: root,
		silent: true,
	});
	const [artifact] = JSON.parse(packOutput);
	if (artifact?.name !== "@tengen-agent/cli" || artifact.version !== version || !artifact.filename) {
		throw new Error(`Expected @tengen-agent/cli@${version} npm artifact`);
	}
	const packageArtifact = artifact.filename;

	const installLines = [
		"# Installation Guide",
		"",
		`Version: ${version}`,
		"",
		"## Artifacts",
		`- ${packageArtifact}`,
		"",
		"## Install from package artifact",
		"```bash",
		`npm install -g ./${packageArtifact}`,
		"tengen --version",
		"```",
		"",
		"## Install from registry",
		"```bash",
		`npm install -g @tengen-agent/cli@${version}`,
		"tengen --version",
		"```",
		"",
	];

	const releaseNotesLines = [
		`# Release v${version}`,
		"",
		"## Included Artifacts",
		`- ${packageArtifact}`,
		"",
		"## Installation",
		"See ./INSTALL.md in this folder for installation instructions.",
	];

	writeFileSync(join(releaseDir, "INSTALL.md"), `${installLines.join("\n")}\n`);
	writeFileSync(join(releaseDir, "RELEASE_NOTES.md"), `${releaseNotesLines.join("\n")}\n`);

	console.log(`Release artifacts created at ${releaseDir}`);
}

if (import.meta.main) {
	if (process.argv.length > 2) throw new Error("请先更新 CLI Host 版本，再运行 pnpm run release:cli:pack");
	createReleaseArtifacts(JSON.parse(readFileSync("apps/cli-host/package.json", "utf8")).version);
}
