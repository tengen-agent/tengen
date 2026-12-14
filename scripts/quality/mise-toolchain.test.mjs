import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { WORKSPACE_PACKAGES } from "./test-impact-workspaces.mjs";

/**
 * `mise.toml` 固定了本地开发工具链，但每个版本的事实源都在别处：
 * pnpm 在 `package.json#packageManager`，Go 在各 `go.mod`，JDK 在 Kotlin CI。
 * 只改一边不会有任何报错——开发者本地跑着与 CI 不同的工具链，问题要到 CI 才暴露。
 */
const repositoryRoot = join(import.meta.dirname, "../..");
const read = (path) => readFileSync(join(repositoryRoot, path), "utf8");

function readMiseTools() {
	const toml = read("mise.toml");
	const section = /^\[tools\]\r?\n([\s\S]*?)(?=^\[|(?![\s\S]))/m.exec(toml)?.[1];
	if (!section) throw new Error("[tools] not found in mise.toml");
	const tools = new Map();
	for (const line of section.split(/\r?\n/)) {
		const match = /^([\w-]+)\s*=\s*(?:"([^"]+)"|\{.*?\bversion\s*=\s*"([^"]+)")/.exec(line.trim());
		if (match) tools.set(match[1], match[2] ?? match[3]);
	}
	return tools;
}

const packageJson = JSON.parse(read("package.json"));
const tools = readMiseTools();

describe("mise.toml 工具链版本", () => {
	it("pnpm 与 packageManager 一致", () => {
		expect(packageJson.packageManager).toBe(`pnpm@${tools.get("pnpm")}`);
	});

	it("本地与 CI 使用相同的 Node LTS 精确版本", () => {
		const node = tools.get("node");
		expect(node).toMatch(/^\d+\.\d+\.\d+$/);
		expect(packageJson.engines.node).toBe(node);
		expect(read(".github/actions/install-pnpm-dependencies/action.yml")).toContain("node-version-file: package.json");
	});

	it("各工作区实际加载的 Node 类型与项目 Node 主版本一致", () => {
		const major = tools.get("node").split(".")[0];
		for (const dir of [".", ...WORKSPACE_PACKAGES.map((workspace) => workspace.dir)]) {
			const path = join(repositoryRoot, dir, "package.json");
			if (!JSON.parse(readFileSync(path, "utf8")).devDependencies?.["@types/node"]) continue;
			const require = createRequire(path);
			expect(require("@types/node/package.json").version.split(".")[0], dir).toBe(major);
		}
	});

	it("各工作区使用 Catalog 中固定的编译器、React 和测试工具，不混入旧编译器或另一套 Vite", () => {
		const { catalog } = parse(read("pnpm-workspace.yaml"));
		for (const dir of [".", ...WORKSPACE_PACKAGES.map((workspace) => workspace.dir)]) {
			const path = join(repositoryRoot, dir, "package.json");
			const manifest = JSON.parse(readFileSync(path, "utf8"));
			const installed = createRequire(path);
			const direct = { ...manifest.dependencies, ...manifest.devDependencies };
			expect(direct, dir).not.toHaveProperty("@typescript/native-preview");
			for (const name of [
				"typescript",
				"react",
				"react-dom",
				"@types/react",
				"@types/react-dom",
				"vite",
				"vite-plus",
				"vitest",
				"@vitest/coverage-v8",
			]) {
				if (!Object.hasOwn(direct, name)) continue;
				const pkg = installed(`${name}/package.json`);
				const resolution = name === "vite" ? `npm:${pkg.name}@${pkg.version}` : pkg.version;
				expect(resolution, `${dir}: ${name}`).toBe(catalog[name]);
			}
		}
	});

	it("Windows ARM64 冻结安装无需编译原生 canvas", () => {
		// jsdom 可声明可选 peer，但锁文件中不能出现需要 Cairo 的实际安装项。
		const resolved = read("pnpm-lock.yaml").match(/^ {2}['"]?canvas@[^:\r\n]+:/gm) ?? [];
		expect(resolved).toEqual([]);
		expect(parse(read("pnpm-workspace.yaml")).allowBuilds).not.toHaveProperty("canvas");
	});

	it("AI 图片测试在干净检出中可直接读取 200×200 的 PNG，无需运行原生生成器", () => {
		const png = readFileSync(join(repositoryRoot, "packages/ai/test/data/red-circle.png"));
		expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
		expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([200, 200]);
	});

	it("Go 与各 Go 模块声明的 go 版本一致", () => {
		for (const module of [
			"apps/im-gateway/go.mod",
			"apps/ssh-helper/go.mod",
			"apps/desktop/native/cli-launcher/go.mod",
			"apps/desktop/native/windows-installer/go.mod",
		]) {
			expect(/^go\s+(\S+)/m.exec(read(module))?.[1], module).toBe(tools.get("go"));
		}
	});

	it("JDK 是 Temurin，主版本与 Kotlin CI 一致", () => {
		const ciMajor = /java-version:\s*"(\d+)"/.exec(read(".github/workflows/kotlin.yml"))?.[1];
		expect(ciMajor).toBeDefined();
		expect(tools.get("java")).toMatch(new RegExp(`^temurin-${ciMajor}\\.`));
	});

	it("所有工具都钉在具体版本，不使用 latest 或浮动别名", () => {
		expect(tools.size).toBeGreaterThan(0);
		for (const [tool, version] of tools) expect(version, tool).toMatch(/^[\w-]*\d+(\.\d+)+/);
	});
});
