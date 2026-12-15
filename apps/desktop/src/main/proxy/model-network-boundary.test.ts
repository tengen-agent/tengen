import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

// 浏览器和插件仍可使用 Electron。只约束模型业务路径和宿主网络装配入口。
it.each([
	"../models/probe.ts",
	"../models/fetch-models.ts",
	"../models/presets/sync.ts",
	"../capabilities/media-providers.ts",
	"./proxy-runtime.ts",
	"./proxy-host.ts",
])("%s 不直接依赖 Chromium，也不安装全局代理", (file) => {
	const source = readFileSync(new URL(file, import.meta.url), "utf8");
	expect(source).not.toMatch(
		/\b(?:net|session|defaultSession)\.fetch\s*\(|import\s*\{[^}]*\bnet\b[^}]*\}\s*from\s*["']electron["']/,
	);
	expect(source).not.toMatch(/\b(?:setGlobalDispatcher|installGlobalProxyDispatcher)\s*\(/);
	expect(source).not.toMatch(/\b(?:desktopLanFetch|lanFetch|chromiumHttp3)\b/);
});

it.each(["../main.ts", "../diagnostics.ts", "./proxy-host.ts"])("%s 不覆盖进程 fetch", (file) => {
	const source = readFileSync(new URL(file, import.meta.url), "utf8");
	expect(source).not.toMatch(/\bglobalThis\.fetch\s*=(?!=)/);
});
