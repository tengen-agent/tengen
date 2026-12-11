import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `mise.toml` 固定了本地开发工具链，但每个版本的事实源都在别处：
 * Bun 在 `package.json#packageManager`，Go 在各 `go.mod`，JDK 在 Kotlin CI。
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
	it("Bun 与 packageManager 一致", () => {
		expect(packageJson.packageManager).toBe(`bun@${tools.get("bun")}`);
	});

	it("Node 是精确版本且满足 engines 下限", () => {
		const node = tools.get("node");
		expect(node).toMatch(/^\d+\.\d+\.\d+$/);
		const minimumMajor = Number(/>=\s*(\d+)/.exec(packageJson.engines.node)?.[1]);
		expect(Number(node.split(".")[0])).toBeGreaterThanOrEqual(minimumMajor);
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
