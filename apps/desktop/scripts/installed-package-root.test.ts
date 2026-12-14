import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveInstalledPackageRoot } from "./installed-package-root.mjs";

describe("installed package root resolution", () => {
	let fixtureRoot: string;

	beforeEach(() => {
		fixtureRoot = mkdtempSync(join(tmpdir(), "tengen-installed-package-"));
	});

	afterEach(() => {
		rmSync(fixtureRoot, { recursive: true, force: true });
	});

	it("解析 pnpm 的 npm 别名实体，而不是根目录中同名的 TS 7 编译器", () => {
		const wrapper = resolveInstalledPackageRoot("@typescript/typescript6", import.meta.dirname);
		const compiler = resolveInstalledPackageRoot("@typescript/old", wrapper);
		expect(compiler).not.toBe(resolveInstalledPackageRoot("typescript", import.meta.dirname));
		const api = createRequire(import.meta.url)(compiler);
		expect(api.versionMajorMinor).toMatch(/^6\./);
		expect(api.createSourceFile("demo.tsx", "const view = <div />", api.ScriptTarget.Latest).statements).toHaveLength(1);
	});

	it("resolves a binary-only package without a JavaScript entry", () => {
		const packageRoot = join(fixtureRoot, "node_modules", "@native", "binary-only");
		mkdirSync(packageRoot, { recursive: true });
		writeFileSync(
			join(packageRoot, "package.json"),
			JSON.stringify({ name: "@native/binary-only", version: "1.0.0" }),
		);
		writeFileSync(join(packageRoot, "binding.node"), "");

		expect(resolveInstalledPackageRoot("@native/binary-only", fixtureRoot)).toBe(realpathSync(packageRoot));
	});
});
