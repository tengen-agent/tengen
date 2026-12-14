import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { resolvePnpmCommand } from "../quality/lib.mjs";
import { inspectArtifact, packages } from "./npm-release.mjs";

// 在工作区外安装全部配套包，不允许 workspace link 或父目录依赖掩盖缺失的入口。
const dependencies = {};
const artifacts = resolve(".turbo/npm-release");
for (const id of Object.keys(packages)) {
	const item = inspectArtifact(id, artifacts);
	dependencies[item.name] = `file:${join(artifacts, item.file).replaceAll("\\", "/")}`;
}
function run(cwd, ...argv) {
	const { command, args } = resolvePnpmCommand(argv);
	return execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}
function install(cwd, deps) {
	const overrides = Object.entries(dependencies).map(([name, spec]) => `  ${JSON.stringify(name)}: ${JSON.stringify(spec)}`);
	writeFileSync(join(cwd, "pnpm-workspace.yaml"), ["overrides:", ...overrides, ""].join("\n"));
	const path = join(cwd, "package.json");
	const manifest = JSON.parse(readFileSync(path, "utf8"));
	writeFileSync(path, JSON.stringify({ ...manifest, dependencies: deps }));
	run(cwd, "install", "--no-frozen-lockfile", "--ignore-scripts");
}
const root = mkdtempSync(join(tmpdir(), "tengen-npm-consumer-"));
const project = join(root, "demo");
try {
	writeFileSync(join(root, "package.json"), JSON.stringify({ private: true, packageManager: "pnpm@12.29.0" }));
	install(root, { "@tengen-agent/plugin-cli": dependencies["@tengen-agent/plugin-cli"], "@tengen-agent/cli": dependencies["@tengen-agent/cli"] });
	const version = run(root, "exec", "tengen", "--version");
	if (version !== inspectArtifact("cli").version) throw new Error(`CLI 版本错误：${version}`);
	run(root, "exec", "tengen-plugin-cli", "init", "demo", "--id", "demo", "--name", "Demo");
	const template = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
	const rest = Object.fromEntries(Object.entries(dependencies).filter(([name]) => !template.devDependencies[name] && name !== "@tengen-agent/cli"));
	install(project, rest);
	for (const task of ["check", "build", "pack", "validate"]) console.log(run(project, "run", task));
	if (!readdirSync(join(project, "release")).some((file) => file.endsWith(".tengenpkg"))) throw new Error("缺少插件安装包");
	console.log(`CLI ${version} 与插件交付链通过`);
} finally {
	rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
