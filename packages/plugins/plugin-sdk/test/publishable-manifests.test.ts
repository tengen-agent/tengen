import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(import.meta.dirname, "../../../..");
const PUBLISHABLE = [
	"packages/capability-sdk",
	"packages/ui",
	"packages/theme-sdk",
	"packages/theme-ui",
	"packages/plugins/plugin-sdk",
	"packages/plugins/plugin-vite",
	"packages/plugins/plugin-cli",
] as const;

type Manifest = {
	publishConfig?: { access?: string };
	dependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
};

function readManifest(relativePath: string): Manifest {
	return JSON.parse(readFileSync(join(repoRoot, relativePath, "package.json"), "utf8"));
}

// pnpm pack 负责把 workspace: 和 catalog: 转换为外部 npm 用户实际安装的版本。
function packedManifest(relativePath: string): Manifest {
	const destination = mkdtempSync(join(tmpdir(), "tengen-plugin-pack-"));
	try {
		const filename = join(destination, "package.tgz");
		execFileSync("pnpm", ["pack", "--out", filename], { cwd: join(repoRoot, relativePath) });
		return JSON.parse(
			execFileSync("tar", ["-xOf", "package.tgz", "package/package.json"], { cwd: destination, encoding: "utf8" }),
		);
	} finally {
		rmSync(destination, { recursive: true, force: true });
	}
}

describe("publishable package manifests", () => {
	it.each(PUBLISHABLE)("%s ships resolvable dependency ranges", (relativePath) => {
		const manifest = packedManifest(relativePath);
		const source = readManifest(relativePath);
		for (const field of ["dependencies", "peerDependencies", "optionalDependencies"] as const) {
			const original = source[field] ?? {};
			const shipped = manifest[field] ?? {};
			expect(Object.keys(shipped).sort()).toEqual(Object.keys(original).sort());
			for (const [name, range] of Object.entries(shipped)) {
				expect(range).not.toMatch(/^(workspace|catalog|link|file):/u);
				if (original[name] === "workspace:^") expect(range).toMatch(/^\^\d+\.\d+\.\d+/u);
			}
		}
	});

	it.each(PUBLISHABLE)("%s declares public publish access", (relativePath) => {
		expect(readManifest(relativePath).publishConfig?.access).toBe("public");
	});
});
