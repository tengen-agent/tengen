import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createQuickGuardPlan, runGuardPlan } from "./check-guards.mjs";
import {
	findDurablePackageBoundaryViolations,
	findDurablePackageManifestBoundaryViolations,
} from "./check-package-boundaries.mjs";
import { batchPaths, createQuickCheckPlan, isBiomeGlobalTrigger } from "./check-quick.mjs";
import { findSkillFrontmatterProblems } from "./check-skill-frontmatter.mjs";
import {
	collectTypeScriptExportEntries,
	findImportedSourcePathMapViolations,
	findSourcePathMapViolations,
	typesExportToSourceRel,
} from "./check-source-path-maps.mjs";
import { findStandaloneCliBuildViolations } from "./check-standalone-cli-build.mjs";
import { findTurboConfigurationProblems, readTurboConfiguration } from "./check-turbo-config.mjs";
import { findVitestRunnerViolations } from "./check-vitest-runner.mjs";
import {
	changedFiles,
	formatElapsedTime,
	git,
	parseBaseArgs,
	parseFileSelectionArgs,
	repoRoot,
	stagedFiles,
} from "./lib.mjs";
import { changedLockfileWorkspaceImpacts, changedLockfileWorkspaceKeys } from "./lockfile-impact.mjs";
import { createChangedTestPlan, parseArgs } from "./test-changed.mjs";
import { createImpactTestPlan, parseImpactArgs, runImpactTestPlan, runTargetedTests } from "./test-impact.mjs";
import {
	buildableTestDependencies,
	expandTestablePackages,
	packagesFromPaths,
	TESTABLE_PACKAGES,
	WORKSPACE_PACKAGES,
} from "./test-impact-workspaces.mjs";

describe("changed file selection", () => {
	it("combines committed, working tree, and untracked paths", () => {
		const outputs = new Map([
			[["merge-base", "HEAD", "origin/dev"].join("\0"), "base-sha"],
			[["diff", "--name-only", "-z", "base-sha...HEAD"].join("\0"), "packages/ai/src/a.ts\0"],
			[["diff", "--name-only", "-z", "HEAD"].join("\0"), "packages/agent/src/b.ts\0"],
			[
				["ls-files", "--others", "--exclude-standard", "-z"].join("\0"),
				"packages/ecosystem-adapter/src/new.ts\0packages/ai/src/a.ts\0",
			],
		]);
		const git = (args) => outputs.get(args.join("\0")) ?? "";

		expect(changedFiles("origin/dev", git)).toEqual(
			["packages/agent/src/b.ts", "packages/ai/src/a.ts", "packages/ecosystem-adapter/src/new.ts"].sort(),
		);
	});

	it("preserves unusual paths from NUL-delimited Git output", () => {
		const outputs = new Map([
			[["merge-base", "HEAD", "origin/dev"].join("\0"), "base-sha"],
			[["diff", "--name-only", "-z", "base-sha...HEAD"].join("\0"), "packages/ai/src/line\nbreak.ts\0"],
			[["diff", "--name-only", "-z", "HEAD"].join("\0"), "packages/ai/src/a & b.ts\0"],
			[["ls-files", "--others", "--exclude-standard", "-z"].join("\0"), ""],
		]);
		const git = (args) => outputs.get(args.join("\0")) ?? "";

		expect(changedFiles("origin/dev", git)).toEqual(
			["packages/ai/src/a & b.ts", "packages/ai/src/line\nbreak.ts"].sort(),
		);
	});

	it("preserves unusual staged paths", () => {
		const git = () => "packages/ai/src/a & b.ts\0packages/ai/src/line\nbreak.ts\0";
		expect(stagedFiles(git)).toEqual(["packages/ai/src/a & b.ts", "packages/ai/src/line\nbreak.ts"]);
	});

	it("does not hide an invalid base ref", () => {
		const git = () => {
			throw new Error("missing base");
		};
		expect(() => changedFiles("missing", git)).toThrow("missing base");
	});

	it("normalizes Windows package paths", () => {
		expect(packagesFromPaths(["packages\\ai\\src\\index.ts"])).toEqual(["ai"]);
	});

	it("validates base arguments shared by changed-file commands", () => {
		expect(parseBaseArgs(["--base", "origin/main"])).toEqual({ base: "origin/main" });
		expect(() => parseBaseArgs(["--base", "--unknown"])).toThrow("--base requires a git ref");
		expect(() => parseBaseArgs(["--unknown"])).toThrow("unknown argument");
	});

	it("accepts explicit task files and rejects paths outside the repository", () => {
		expect(parseFileSelectionArgs(["--base=origin/main", "packages\\ai\\src\\index.ts"])).toEqual({
			base: "origin/main",
			files: ["packages/ai/src/index.ts"],
		});
		expect(() => parseFileSelectionArgs(["../outside.ts"])).toThrow("inside the repository");
		expect(() => parseFileSelectionArgs(["..\\outside.ts"])).toThrow("inside the repository");
	});
});

describe("quality timing output", () => {
	it("keeps short timings readable and longer timings comparable", () => {
		expect(formatElapsedTime(412)).toBe("412ms");
		expect(formatElapsedTime(12_345)).toBe("12.3s");
		expect(() => formatElapsedTime(-1)).toThrow("non-negative finite number");
	});
});

describe("standalone CLI 编译入口守卫", () => {
	it("拒绝在 Desktop 生产代码中直接编译 CLI 源入口", () => {
		expect(
			findStandaloneCliBuildViolations(
				"apps/desktop/src/main/example.ts",
				`spawn("vp", ["pack", join(cliAppRoot, "src", "agent-rpc-cli.ts")]);`,
			),
		).toHaveLength(1);
	});

	it("允许调用统一编译器和编译其他入口", () => {
		expect(
			findStandaloneCliBuildViolations(
				"apps/desktop/src/main/example.ts",
				`spawn(process.execPath, [join(cliAppRoot, "scripts", "compile-standalone.mjs"), "--package"]);`,
			),
		).toEqual([]);
		expect(
			findStandaloneCliBuildViolations(
				"apps/desktop/src/main/dev-cli-shim.ts",
				`spawn("go", ["build", launcherEntryPath]);`,
			),
		).toEqual([]);
	});
});

describe("vitest runner 守卫", () => {
	it("拒绝 pnpm exec vitest 和直接 vitest", () => {
		expect(
			findVitestRunnerViolations("packages/foo/package.json", {
				scripts: { test: "pnpm exec vitest --run", "test:unit": "vitest --run" },
			}),
		).toHaveLength(2);
	});

	it("允许统一 Node 包装器", () => {
		expect(
			findVitestRunnerViolations("packages/foo/package.json", {
				scripts: { test: "node ../../scripts/quality/run-vitest.mjs --run --coverage" },
			}),
		).toEqual([]);
	});

	it("忽略不含 vitest 的脚本", () => {
		expect(
			findVitestRunnerViolations("packages/foo/package.json", {
				scripts: { build: "tsc -p tsconfig.build.json", "test:e2e": "wdio run ./wdio.conf.ts" },
			}),
		).toEqual([]);
	});
});

describe("source path maps", () => {
	it("maps package.json types exports onto source files", () => {
		expect(typesExportToSourceRel("./dist/auth/index.d.ts")).toBe("src/auth/index.ts");
		expect(typesExportToSourceRel("./dist/npm-package.d.ts")).toBe("src/npm-package.ts");
		expect(typesExportToSourceRel("./src/tailwind-theme.css")).toBeNull();
	});

	it("ignores CSS and wildcard exports", () => {
		expect(
			collectTypeScriptExportEntries({
				name: "@tengen/example",
				exports: {
					".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
					"./theme.css": "./src/theme.css",
					"./*": "./dist/*",
				},
			}),
		).toEqual([{ specifier: "@tengen/example", sourceRel: "src/index.ts", types: "./dist/index.d.ts" }]);
	});

	it("requires an explicit root path map to the source file", () => {
		const packages = [
			{
				dir: "packages/runtime-mcp",
				manifest: {
					name: "@tengen/runtime-mcp",
					exports: {
						"./auth": { types: "./dist/auth/index.d.ts", import: "./dist/auth/index.js" },
					},
				},
			},
		];

		expect(findSourcePathMapViolations({ paths: {}, packages, fileExists: () => true })).toEqual([
			"@tengen/runtime-mcp/auth: root tsconfig.json is missing an explicit source path map to ./packages/runtime-mcp/src/auth/index.ts",
		]);
		expect(
			findSourcePathMapViolations({
				paths: { "@tengen/runtime-mcp/auth": ["./packages/runtime-mcp/src/auth/index.ts"] },
				packages,
				fileExists: () => true,
			}),
		).toEqual([]);
	});

	it("detects when an app wildcard alias misses an imported public export source", () => {
		const packages = [
			{
				dir: "packages/coding-agent",
				manifest: {
					name: "@tengen/coding-agent",
					exports: {
						"./plugin-runtime": {
							types: "./dist/public-api/plugin-runtime.d.ts",
							import: "./dist/public-api/plugin-runtime.js",
						},
					},
				},
			},
		];
		const importedSpecifiers = ["@tengen/coding-agent/plugin-runtime"];

		expect(
			findImportedSourcePathMapViolations({
				paths: { "@tengen/coding-agent/*": ["../../packages/coding-agent/src/*"] },
				importedSpecifiers,
				packages,
				configDir: "apps/desktop",
			}),
		).toEqual([
			"@tengen/coding-agent/plugin-runtime: apps/desktop/tsconfig.json maps to ../../packages/coding-agent/src/plugin-runtime, expected ../../packages/coding-agent/src/public-api/plugin-runtime.ts",
		]);
		expect(
			findImportedSourcePathMapViolations({
				paths: {
					"@tengen/coding-agent/plugin-runtime": ["../../packages/coding-agent/src/public-api/plugin-runtime.ts"],
				},
				importedSpecifiers,
				packages,
				configDir: "apps/desktop",
			}),
		).toEqual([]);
	});
});

describe("quick check selection", () => {
	it("checks every existing changed file and skips deleted files", () => {
		const existing = new Set(["package.json", "packages/ai/src/index.ts"]);
		const plan = createQuickCheckPlan(
			["packages\\ai\\src\\index.ts", "deleted.ts", "package.json", "package.json"],
			(file) => existing.has(file),
		);

		expect(plan.fullBiome).toBe(false);
		expect(plan.existingFiles).toEqual(["package.json", "packages/ai/src/index.ts"]);
		expect(plan.biomeBatches.flat()).toEqual(plan.existingFiles);
	});

	it("falls back to a full Biome check when any Biome config changes", () => {
		expect(isBiomeGlobalTrigger("config/biome.jsonc")).toBe(true);
		const plan = createQuickCheckPlan(["biome.json", "packages/ai/src/index.ts"], () => true);
		expect(plan.fullBiome).toBe(true);
		expect(plan.biomeBatches).toEqual([["."]]);
	});

	it("batches paths without dropping or reordering them", () => {
		const paths = ["first.ts", "second-long.ts", "third.ts"];
		const batches = batchPaths(paths, 20);
		expect(batches.length).toBeGreaterThan(1);
		expect(batches.flat()).toEqual(paths);
	});

	it("默认 lint 分批可经 Windows cmd 转发且不丢失文件", () => {
		const paths = Array.from({ length: 360 }, (_, i) => `apps/desktop/src/renderer/domains/demo ${i}/index.ts`);
		const batches = batchPaths(paths);
		expect(batches.flat()).toEqual(paths);
		for (const batch of batches) {
			const length = batch.map((path) => `"${path}"`).join(" ").length;
			expect(length).toBeLessThan(process.platform === "win32" ? 8191 : 16_000);
		}
	});

	it("Node 通过 tsx 执行能力目录生成器并校验两个版本化资源", async () => {
		const source = "packages/capability-sdk/scripts/generate-catalog.ts";
		const catalog = createQuickGuardPlan([source]).filter(([id]) => id === "capability-catalog");
		expect(catalog).toEqual([["capability-catalog", source, "--check"]]);
		expect(await runGuardPlan(catalog)).toBe(0);
		const plan = createImpactTestPlan([source]);
		expect(plan.qualityTests).toEqual(["scripts/quality/quality-gates.test.mjs"]);
		expect(plan.targets).toEqual([]);
	});

	it("runs only guards affected by the selected files", () => {
		const docsPlan = createQuickGuardPlan(["docs/dev/quality-gates.md"]);
		expect(docsPlan.map(([id]) => id)).toEqual(["private-keys", "conflict-markers"]);

		const rendererPlan = createQuickGuardPlan([
			"apps/desktop/src/renderer/domains/conversation/ConversationView.tsx",
		]);
		expect(rendererPlan.map(([id]) => id)).toEqual([
			"private-keys",
			"conflict-markers",
			"package-boundaries",
			"session-event-tombstones",
			"conversation-architecture",
		]);
		expect(rendererPlan.find(([id]) => id === "package-boundaries")).toContain(
			"apps/desktop/src/renderer/domains/conversation/ConversationView.tsx",
		);
		expect(rendererPlan.find(([id]) => id === "session-event-tombstones")).toContain(
			"apps/desktop/src/renderer/domains/conversation/ConversationView.tsx",
		);
	});
});

describe("affected package selection", () => {
	it("discovers every workspace test script, including nested plugins and themes", () => {
		expect(Object.keys(TESTABLE_PACKAGES)).toEqual(
			WORKSPACE_PACKAGES.filter((pkg) => Boolean(pkg.scripts.test)).map((pkg) => pkg.key),
		);
		expect(Object.keys(TESTABLE_PACKAGES)).toEqual(
			expect.arrayContaining(["capability-sdk", "cli-host", "runtime-node", "presets/image-gen"]),
		);
	});

	it("includes transitive testable dependents", () => {
		expect(expandTestablePackages(["ai"])).toEqual(
			expect.arrayContaining(["ai", "agent", "runtime-core", "runtime-mcp", "coding-agent", "desktop"]),
		);
		expect(expandTestablePackages(["runtime-mcp"])).toEqual(
			expect.arrayContaining(["runtime-mcp", "coding-agent", "desktop"]),
		);
		expect(expandTestablePackages(["ecosystem-adapter"])).toEqual(
			expect.arrayContaining(["coding-agent", "ecosystem-adapter", "desktop"]),
		);
		expect(expandTestablePackages(["plugin-sdk"])).toEqual(
			expect.arrayContaining(["presets/image-gen", "presets/tengen-ui-design", "desktop"]),
		);
	});

	it.each([
		["apps/desktop/src/main/codemode-worker.ts", "src/main/codemode-worker.test.ts"],
		["packages/coding-agent/src/public-api/codemode.ts", "src/main/agent-runtime/codemode-assets.test.ts"],
		[
			"packages/theme-ui/src/settings/CodemodeSettingsSectionView.tsx",
			"src/renderer/domains/settings/components/ExperimentalSettings.test.tsx",
		],
		[
			"packages/theme-ui/src/settings/EnvironmentShellRowView.tsx",
			"src/renderer/domains/settings/components/EnvironmentSettings.test.tsx",
		],
		[
			"packages/theme-ui/src/shared/ExperimentalBadge.tsx",
			"src/renderer/domains/conversation/components/blocks/ToolCallBlock.codemode.test.tsx",
		],
		["apps/desktop/src/main/png-encode-worker.ts", "src/main/plugins/png-encode-worker.test.ts"],
	])("verifies %s through its desktop consumer", (source, test) => {
		const plan = createChangedTestPlan([source]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([{ key: "desktop", directTests: [test] }]);
	});

	it("runs Runtime, Desktop, and plugin-sdk tests when those packages change", () => {
		expect(createChangedTestPlan(["packages/runtime-core/src/index.ts"]).targets).toMatchObject([
			{ key: "runtime-core", relatedSources: ["src/index.ts"] },
		]);
		expect(createChangedTestPlan(["apps/desktop/src/main/window-manager.ts"]).targets).toMatchObject([
			{ key: "desktop", relatedSources: ["src/main/window-manager.ts"] },
		]);
		expect(createChangedTestPlan(["packages/plugins/plugin-sdk/src/capture.ts"]).targets).toMatchObject([
			{ key: "desktop", directTests: ["src/main/plugins/offscreen-capture-pixel-ratio.test.ts"] },
		]);
		const pluginSdkPlan = createChangedTestPlan([
			"packages/plugins/plugin-sdk/src/ai.ts",
			"packages/plugins/plugin-sdk/src/model-picker.ts",
			"packages/plugins/plugin-sdk/test/model-picker.test.ts",
		]);
		expect(pluginSdkPlan.selectionErrors).toEqual([]);
		expect(pluginSdkPlan.targets).toMatchObject([
			{
				key: "plugin-sdk",
				directTests: ["test/model-picker.test.ts"],
				relatedSources: ["src/ai.ts", "src/model-picker.ts"],
			},
		]);
	});

	it("keeps ordinary test:changed source edits on targeted Vitest instead of the whole package", () => {
		const plan = createChangedTestPlan(
			[
				"apps/desktop/src/renderer/domains/conversation/components/annotations/AnnotationMenus.tsx",
				"apps/desktop/src/renderer/domains/conversation/components/annotations/AnnotationScope.test.tsx",
				"apps/docs-site/content/docs/core/workspaces-and-sessions.mdx",
			],
			[],
			() => true,
		);

		expect(plan.targets).toMatchObject([
			{
				key: "desktop",
				directTests: ["src/renderer/domains/conversation/components/annotations/AnnotationScope.test.tsx"],
				relatedSources: ["src/renderer/domains/conversation/components/annotations/AnnotationMenus.tsx"],
			},
		]);
		expect(plan.targets).not.toEqual(expect.arrayContaining([expect.objectContaining({ key: "docs-site" })]));
	});

	it("源码与锁文件变化都通过子进程合同验证 WebSocket 模拟服务器", () => {
		const source = "packages/remote-control/scripts/fake-relay-server.ts";
		const viaLock = createChangedTestPlan(
			["pnpm-lock.yaml"],
			[{ key: "remote-control", dependencies: ["ws", "@types/ws"] }],
		);
		for (const plan of [createImpactTestPlan([source]), viaLock]) {
			expect(plan.selectionErrors).toEqual([]);
			expect(plan.targets).toMatchObject([
				{ key: "remote-control", directTests: ["test/fake-relay.test.ts"], relatedSources: [] },
			]);
		}
	});

	it("maps lockfile dependency changes back to importing source files and direct tests", () => {
		const plan = createChangedTestPlan(
			["pnpm-lock.yaml", "package.json", "turbo.json"],
			[{ key: "presets/tengen-ui-design", dependencies: ["fflate"] }],
		);
		expect(plan.lockfileImpacts).toEqual([{ key: "presets/tengen-ui-design", dependencies: ["fflate"] }]);
		expect(plan.runQuality).toBe(true);
		expect(plan.targets).toMatchObject([
			{
				key: "presets/tengen-ui-design",
				relatedSources: expect.arrayContaining(["src/export/export-design.ts"]),
			},
		]);
	});

	it("maps lockfile dependency changes in Next.js app/lib workspaces back to importing source files", () => {
		const plan = createChangedTestPlan(["pnpm-lock.yaml"], [{ key: "docs-site", dependencies: ["next"] }]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{
				key: "docs-site",
				directTests: [],
				relatedSources: expect.arrayContaining(["lib/seo/metadata.ts"]),
			},
		]);
	});

	it("allows removed lockfile dependencies when the same workspace already has selected tests, and rejects unimported removals without tests", () => {
		const covered = createChangedTestPlan(
			["pnpm-lock.yaml", "packages/plugins/presets/git/src/components/graph/CommitMeta.tsx"],
			[{ key: "presets/git", dependencies: ["react-markdown", "remark-gfm"] }],
		);
		expect(covered.selectionErrors).toEqual([]);

		const uncovered = createChangedTestPlan(
			["pnpm-lock.yaml"],
			[{ key: "presets/git", dependencies: ["react-markdown", "remark-gfm"] }],
		);
		expect(uncovered.selectionErrors).toContain(
			"pnpm-lock.yaml changed presets/git dependencies react-markdown, remark-gfm without importing source files",
		);
	});

	it("checks the static AI image and preset federation builds when canvas leaves the lockfile", () => {
		const plan = createChangedTestPlan(
			["pnpm-lock.yaml", "packages/ai/scripts/generate-test-image.ts", "packages/ai/test/data/red-circle.png"],
			[
				{ key: "ai", dependencies: ["canvas"] },
				...["image-gen", "media-viewer", "office-viewer", "svg-viewer"].map((preset) => ({
					key: `presets/${preset}`,
					dependencies: ["@tengen-agent/plugin-vite"],
				})),
			],
		);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.qualityTests).toContain("scripts/quality/mise-toolchain.test.mjs");
		expect(plan.qualityTests).toContain("packages/plugins/plugin-vite/test/build-shared-react.test.ts");
	});

	it("routes desktop WDIO E2E runner lockfile updates to the desktop E2E contract tests without weakening unmapped dependency checks", () => {
		const wdioOnly = createChangedTestPlan(
			["pnpm-lock.yaml", "package.json"],
			[{ key: "desktop", dependencies: ["@wdio/electron-service", "@wdio/native-utils"] }],
		);
		expect(wdioOnly.selectionErrors).toEqual([]);
		expect(wdioOnly.runQuality).toBe(true);
		expect(wdioOnly.qualityTests).toEqual(
			expect.arrayContaining([
				"scripts/quality/desktop-e2e-contract.test.mjs",
				"scripts/quality/desktop-packaging-scope.test.mjs",
			]),
		);
		expect(wdioOnly.targets).toEqual([]);

		const mixed = createChangedTestPlan(
			["pnpm-lock.yaml"],
			[{ key: "desktop", dependencies: ["@wdio/native-utils", "electron-updater"] }],
		);
		expect(mixed.selectionErrors).toEqual([]);
		expect(mixed.qualityTests).toContain("scripts/quality/desktop-e2e-contract.test.mjs");
		expect(mixed.targets).toMatchObject([
			{
				key: "desktop",
				relatedSources: expect.arrayContaining(["src/main/bootstrap/updater-cache-config.ts"]),
			},
		]);

		const missingContract = createChangedTestPlan(
			["pnpm-lock.yaml"],
			[{ key: "desktop", dependencies: ["@wdio/native-utils"] }],
			() => false,
		);
		expect(missingContract.selectionErrors).toContain(
			"pnpm-lock.yaml dependency desktop:@wdio/native-utils has an invalid explicit test mapping",
		);
	});

	it("对没有源码导入的编译器和隐式类型依赖执行真实工作区版本合同", () => {
		const plan = createChangedTestPlan(
			["pnpm-lock.yaml"],
			[
				{ key: "theme-sdk", dependencies: ["@types/react", "typescript"] },
				{ key: "toolkit", dependencies: ["@types/node", "typescript"] },
			],
		);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.qualityTests).toEqual(["scripts/quality/mise-toolchain.test.mjs"]);
		expect(plan.targets).toEqual([]);
	});

	it("finds only workspaces whose resolved lockfile dependency closure changed", () => {
		const before = `{
			"lockfileVersion": 1,
			"workspaces": {
				"": { "name": "root", "devDependencies": { "vitest": "1.0.0" } },
				"packages/alpha": { "name": "@test/alpha", "dependencies": { "shared": "^1.0.0" } },
				"packages/beta": { "name": "@test/beta", "dependencies": { "other": "^1.0.0" } }
			},
			"packages": {
				"shared": ["shared@1.0.0", "shared.tgz", { "dependencies": { "leaf": "^1.0.0" } }, "hash-a"],
				"leaf": ["leaf@1.0.0", "leaf.tgz", {}, "hash-leaf"],
				"other": ["other@1.0.0", "other.tgz", {}, "hash-b"],
				"vitest": ["vitest@1.0.0", "vitest.tgz", {}, "hash-c"]
			}
		}`;
		const after = before.replaceAll("leaf@1.0.0", "leaf@1.1.0").replaceAll("hash-leaf", "hash-new");

		expect(
			changedLockfileWorkspaceKeys(before, after, [
				{ key: "alpha", dir: "packages/alpha", name: "@test/alpha" },
				{ key: "beta", dir: "packages/beta", name: "@test/beta" },
			]),
		).toEqual(["alpha"]);
		expect(
			changedLockfileWorkspaceImpacts(before, after, [
				{ key: "alpha", dir: "packages/alpha", name: "@test/alpha" },
				{ key: "beta", dir: "packages/beta", name: "@test/beta" },
			]),
		).toEqual([{ key: "alpha", dependencies: ["shared"] }]);
	});

	it("ignores formatting and root-only tool changes in lockfile package selection", () => {
		const before = `{
			"lockfileVersion": 1,
			"workspaces": {
				"": { "name": "root", "devDependencies": { "vitest": "1.0.0" } },
				"packages/alpha": { "name": "@test/alpha", "dependencies": { "shared": "^1.0.0" } }
			},
			"packages": {
				"shared": ["shared@1.0.0", "shared.tgz", {}, "hash-a"],
				"vitest": ["vitest@1.0.0", "vitest.tgz", {}, "hash-b"]
			}
		}`;
		const formattingOnly = before.replaceAll("  ", "    ");
		const rootToolOnly = before.replaceAll("vitest@1.0.0", "vitest@1.1.0").replaceAll("hash-b", "hash-new");
		const workspaces = [{ key: "alpha", dir: "packages/alpha", name: "@test/alpha" }];

		expect(changedLockfileWorkspaceKeys(before, formattingOnly, workspaces)).toEqual([]);
		expect(changedLockfileWorkspaceKeys(before, rootToolOnly, workspaces)).toEqual([]);
	});

	it("ignores pure hoisting key moves when the resolved package entry is unchanged", () => {
		const before = `{
			"lockfileVersion": 1,
			"workspaces": {
				"": { "name": "root" },
				"packages/alpha": { "name": "@test/alpha", "dependencies": { "outer": "^1.0.0" } }
			},
			"packages": {
				"outer": ["outer@1.0.0", "outer.tgz", { "dependencies": { "inner": "^1.0.0" } }, "hash-outer"],
				"inner": ["inner@1.0.0", "inner.tgz", {}, "hash-inner"]
			}
		}`;
		const rehosted = `{
			"lockfileVersion": 1,
			"workspaces": {
				"": { "name": "root" },
				"packages/alpha": { "name": "@test/alpha", "dependencies": { "outer": "^1.0.0" } }
			},
			"packages": {
				"outer": ["outer@1.0.0", "outer.tgz", { "dependencies": { "inner": "^1.0.0" } }, "hash-outer"],
				"outer/inner": ["inner@1.0.0", "inner.tgz", {}, "hash-inner"]
			}
		}`;
		const workspaces = [{ key: "alpha", dir: "packages/alpha", name: "@test/alpha" }];

		expect(changedLockfileWorkspaceImpacts(before, rehosted, workspaces)).toEqual([]);
	});

	it("fails lockfile impact analysis instead of degrading to every package", () => {
		expect(() => changedLockfileWorkspaceKeys("{not json", "{}", [])).toThrow("cannot parse bun.lock");
		expect(() => changedLockfileWorkspaceKeys("not yaml", "{}", [])).toThrow("cannot parse pnpm-lock.yaml");
		expect(() =>
			changedLockfileWorkspaceKeys('{ "workspaces": {}, "packages": {} }', '{ "workspaces": {}, "packages": {} }', [
				{ key: "alpha", dir: "packages/alpha", name: "@test/alpha" },
			]),
		).toThrow("current lockfile is missing workspace packages/alpha");
	});

	it("runs quality tests when their implementation changes", () => {
		const plan = createChangedTestPlan(["scripts/quality/test-changed.mjs"]);
		expect(plan.runQuality).toBe(true);
		expect(plan.qualityTests).toEqual(["scripts/quality/quality-gates.test.mjs"]);
		expect(plan.lockfileImpacts).toEqual([]);
		expect(plan.targets).toEqual([]);
	});

	it("does not run product tests for lint-only configuration changes", () => {
		const plan = createChangedTestPlan(["biome.json"]);
		expect(plan.runQuality).toBe(false);
		expect(plan.lockfileImpacts).toEqual([]);
		expect(plan.targets).toEqual([]);
	});

	it("leaves package and test configuration validation to check without running package tests", () => {
		const plan = createChangedTestPlan([
			"packages/ai/package.json",
			"packages/ai/tsconfig.build.json",
			"packages/ai/vitest.config.ts",
		]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toEqual([]);
	});

	it("accepts both base argument forms and rejects unknown arguments", () => {
		expect(parseArgs(["--base", "origin/main"])).toEqual({ base: "origin/main", files: [] });
		expect(parseArgs(["--base=origin/release"])).toEqual({ base: "origin/release", files: [] });
		expect(() => parseArgs(["--unknown"])).toThrow("unknown argument");
	});

	it("selects direct and related tests for ordinary task files", () => {
		const plan = createImpactTestPlan([
			"packages/ai/test/provider-retry-policy.test.ts",
			"packages/ai/src/providers/retry-policy.ts",
		]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{
				key: "ai",
				directTests: ["test/provider-retry-policy.test.ts"],
				relatedSources: ["src/providers/retry-policy.ts"],
			},
		]);
	});

	it("keeps public contracts on related tests and fails unselectable changes without a package-test fallback", () => {
		const publicContract = createImpactTestPlan(["packages/ai/src/index.ts"]);
		expect(publicContract.selectionErrors).toEqual([]);
		expect(publicContract.targets).toMatchObject([
			{
				key: "ai",
				directTests: [],
				relatedSources: ["src/index.ts"],
			},
		]);
		expect(publicContract.targets.every((target) => !("full" in target))).toBe(true);
		expect(createImpactTestPlan(["packages/ai/src/provider.ts"], () => false).selectionErrors).toEqual([
			"packages/ai/src/provider.ts was deleted; add an explicit regression test or mapping",
		]);
		expect(createImpactTestPlan(["packages/theme-sdk/src/index.ts"]).selectionErrors).toEqual([
			"theme-sdk has no targeted test entry point for packages/theme-sdk/src/index.ts",
		]);
	});

	it("never exposes a package-test fallback from the changed-test runner", () => {
		const implementation = readFileSync(join(repoRoot, "scripts/quality/test-impact.mjs"), "utf8");
		expect(implementation).not.toContain("full package");
		expect(implementation).not.toContain("target.full");
		expect(implementation).not.toMatch(/runPnpm\(\["run",\s*"test"/u);
		expect(implementation).not.toContain('["run", "test:quality"]');
		expect(implementation).not.toContain("test-pkg.mjs");
	});

	it.each([
		"apps/desktop/src/renderer/domains/conversation/components/input-bar/types.ts",
		"apps/desktop/src/renderer/domains/conversation/components/BackgroundTasksBadge.tsx",
		"apps/desktop/src/renderer/domains/conversation/hooks/useBackgroundTasksBadgeModel.ts",
		"packages/theme-ui/src/chat/BackgroundTasksBadgeView.tsx",
		"packages/theme-ui/src/chat/BackgroundTasksStatusBarView.tsx",
	])("selects input bar task interactions for the task contract or former badge: %s", (source) => {
		const plan = createChangedTestPlan([source]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{
				key: "desktop",
				directTests: expect.arrayContaining([
					"src/renderer/domains/conversation/components/input-bar/InputBarBackgroundTasksStatus.test.tsx",
					"src/renderer/domains/conversation/components/input-bar/InputBarView.todo-position.test.tsx",
				]),
				relatedSources: [],
			},
		]);
	});

	it.each(["SendButton.tsx", "send-button.css"])("共享发送按钮 %s 覆盖单次中断和两阶段停止", (file) => {
		const plan = createImpactTestPlan([`packages/theme-ui/src/chat/${file}`]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{
				key: "desktop",
				directTests: [
					"src/renderer/domains/conversation/components/SendButton.test.tsx",
					"src/renderer/domains/conversation/services/stop-conversation-turn.test.tsx",
				],
			},
		]);
	});

	it("uses explicit host component tests for shared model selector UI", () => {
		const plan = createImpactTestPlan([
			"apps/desktop/src/renderer/domains/conversation/connectors/team/TeamModelSelector.tsx",
			"packages/theme-ui/src/chat/ModelSelectorTrigger.tsx",
			"packages/theme-ui/src/chat/ModelSelectorView.tsx",
		]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{
				key: "desktop",
				directTests: [
					"src/renderer/domains/conversation/components/ModelSelectorView.test.tsx",
					"src/renderer/domains/conversation/connectors/team/TeamModelSelector.test.tsx",
				],
				relatedSources: [],
			},
		]);
	});

	it.each([
		["apps/desktop/scripts/markdown-link-icon.fixture.tsx", "apps/desktop/scripts/markdown-link-icon.node-test.mjs"],
		["packages/theme-ui/src/styles.css"],
		["packages/theme-ui/src/chat/KnowledgeToolViews.tsx"],
	])("selects Chromium layout coverage for conversation badges (%s)", (...sources) => {
		const plan = createImpactTestPlan(sources);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{
				key: "desktop",
				directTests: ["src/renderer/domains/conversation/components/blocks/MarkdownLinkBadge.layout.test.ts"],
				relatedSources: [],
			},
		]);
	});

	it.each([
		["coding-agent", "test/durable-backend/operation-worker.ts", "test/durable-backend/operation.test.ts"],
		["coding-agent", "test/durable-backend/operation-host.ts", "test/durable-backend/operation.test.ts"],
		[
			"coding-agent",
			"test/durable-backend/isolated-host.ts",
			"test/durable-backend/runtime-host.test.ts",
			"test/durable-backend/durable-sample.test.ts",
			"test/durable-backend/effect-recovery.test.ts",
			"test/durable-backend/product-turn.test.ts",
		],
		[
			"coding-agent",
			"test/durable-backend/product-turn.ts",
			"test/durable-backend/effect-recovery.test.ts",
			"test/durable-backend/product-turn.test.ts",
		],
		["runtime-pi-durable", "test/queue-fixture.ts", "test/queue-recovery.test.ts"],
		["runtime-pi-durable", "src/children/recovery-worker.ts", "src/children/backend.test.ts"],
	])("单独修改 %s 的 %s 时运行宿主回归而不是夹具本身", (key, file, ...tests) => {
		const plan = createImpactTestPlan([`packages/${key}/${file}`]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([{ key, directTests: expect.arrayContaining(tests), relatedSources: [] }]);
		expect(plan.targets[0].directTests).not.toContain(file);
	});

	it("selects the isolated Electron test for either conversation resize fixture input", () => {
		for (const source of [
			"apps/desktop/e2e/fixtures/conversation-content-width.tsx",
			"apps/desktop/scripts/conversation-content-width.node-test.mjs",
		]) {
			const plan = createImpactTestPlan([source]);
			expect(plan.selectionErrors).toEqual([]);
			expect(plan.targets).toMatchObject([
				{
					key: "desktop",
					directTests: ["src/renderer/domains/conversation/components/chat-view/ChatContentBand.layout.test.ts"],
					relatedSources: [],
				},
			]);
		}
	});

	it("accepts deleted files when covered by valid explicit regression test mappings", () => {
		const plan = createImpactTestPlan([
			"packages/runtime-node/src/coding/shared/anchors.ts",
			"apps/desktop/src/renderer/domains/settings/components/PresetProvidersSection.tsx",
			"apps/desktop/src/renderer/domains/settings/components/PresetProvidersSectionView.tsx",
			"packages/plugins/presets/git/src/components/TurnReviewView.tsx",
			"packages/plugins/presets/git/test/turnReview.test.ts",
		]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{
				key: "desktop",
				directTests: [
					"src/main/turn-changes/turn-changes-service.test.ts",
					"src/renderer/domains/settings/components/ModelsAiServicesSection.test.tsx",
					"src/renderer/domains/settings/components/ModelsSettingsView.test.tsx",
					"src/renderer/domains/settings/components/usePresetProvidersSectionModel.test.tsx",
					"src/renderer/domains/turn-review/components/TurnReview.test.tsx",
					"src/renderer/domains/turn-review/services/turn-review-services.test.ts",
				],
				relatedSources: [],
			},
			{
				key: "runtime-node",
				directTests: ["test/coding-suite/shared/numbered-lines.test.ts"],
				relatedSources: [],
			},
		]);
	});

	it("keeps AI network integration and live providers out of default unit runs", async () => {
		const { default: unit } = await import("../../packages/ai/vitest.config.ts");
		const { default: integration } = await import("../../packages/ai/vitest.integration.config.ts");
		const { default: live } = await import("../../packages/ai/vitest.live.config.ts");
		const websocket = "test/responses-websocket.integration.test.ts";
		expect(integration.test.include).toContain(websocket);
		expect(live.test.include).toContain("test/stream.test.ts");
		expect(unit.test.exclude).toEqual(expect.arrayContaining([...integration.test.include, ...live.test.include]));
		expect(live.test.include.filter((file) => integration.test.include.includes(file))).toEqual([]);
		const plan = createChangedTestPlan(["packages/ai/vitest.suites.ts"]);
		expect(plan.qualityTests).toEqual(["scripts/quality/quality-gates.test.mjs"]);
		expect(plan.targets).toEqual([]);
	});

	it("keeps the retired Codex protocol on the offline registry and Responses contracts", () => {
		const plan = createChangedTestPlan([
			"packages/ai/src/providers/openai-codex-responses.ts",
			"packages/ai/src/providers/openai-codex/adapter.ts",
			"packages/ai/src/providers/openai-codex/events.ts",
			"packages/ai/src/providers/openai-codex/options.ts",
			"packages/ai/src/providers/openai-codex/request.ts",
			"packages/ai/src/providers/openai-codex/stream.ts",
			"packages/ai/src/providers/openai-codex/websocket.ts",
			"packages/ai/test/openai-codex-stream.test.ts",
			"packages/ai/test/fixtures/model-catalog.ts",
		]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{
				key: "ai",
				directTests: [
					"test/model-fixtures.test.ts",
					"test/openai-responses-adapters.test.ts",
					"test/stream-model.test.ts",
				],
				relatedSources: [],
			},
		]);
	});

	it("follows retired global transport controls to the endpoint settings flows", () => {
		const plan = createChangedTestPlan([
			"apps/desktop/src/main/agent-settings/model-transport-settings.ts",
			"apps/desktop/src/main/agent-settings/model-transport-settings.test.ts",
			"apps/desktop/src/renderer/domains/settings/components/ModelTransportSettingsSection.tsx",
			"apps/desktop/src/renderer/domains/settings/components/ModelTransportSettingsSection.test.tsx",
			"apps/desktop/src/renderer/domains/settings/components/useModelTransportSettingsModel.ts",
		]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{
				key: "desktop",
				directTests: [
					"src/main/models/legacy-model-transport.test.ts",
					"src/renderer/domains/settings/components/ModelsAiServicesSection.test.tsx",
					"src/renderer/domains/settings/components/ModelsProviderDialog.test.tsx",
					"src/renderer/domains/settings/components/ModelsSettingsView.test.tsx",
				],
				relatedSources: [],
			},
		]);
	});

	it("keeps the Desktop integration suite for image protocols moved into runtime-node", () => {
		const plan = createImpactTestPlan([
			"apps/desktop/src/main/media-generation/image-protocol-types.ts",
			"apps/desktop/src/main/media-generation/image-provider-http.ts",
			"apps/desktop/src/main/media-generation/protocols/google-gemini-adapter.ts",
			"apps/desktop/src/main/media-generation/protocols/openai-images-adapter.ts",
			"apps/desktop/src/main/media-generation/protocols/openai-responses-adapter.ts",
		]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{ key: "desktop", directTests: ["src/main/media-generation/image-protocols.test.ts"], relatedSources: [] },
		]);
	});

	it("selects Node lifecycle and tool tests for the background command service contract", () => {
		const plan = createImpactTestPlan(["packages/runtime-tools/src/coding/host/background-command-service.ts"]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{
				key: "runtime-node",
				directTests: [
					"test/coding-suite/command/background-command-lifecycle.test.ts",
					"test/coding-suite/command/background-command-runtime-contract.test.ts",
				],
				relatedSources: [],
			},
		]);
	});

	it("selects standalone CLI build contracts for the entry declaration", () => {
		const plan = createImpactTestPlan(["apps/cli-host/scripts/compile-standalone-entry.d.mts"]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{
				key: "cli-host",
				directTests: ["test/compile-standalone-entry.test.ts", "test/node-runtime-bundle.test.ts"],
				relatedSources: [],
			},
		]);
	});

	it("selects the replacement download and offline build tests for deleted desktop asset scripts", () => {
		const plan = createImpactTestPlan([
			"apps/desktop/scripts/fetch-ocr-models.js",
			"apps/desktop/src/main/speech-input/model-installer.ts",
			"apps/desktop/vite.ocr-runner.config.ts",
		]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{
				key: "desktop",
				directTests: [
					"src/main/asset-packs/pack-installer.test.ts",
					"src/main/ocr/ocr-runner-build.test.ts",
					"src/main/speech-input/model-manager.test.ts",
				],
				relatedSources: [],
			},
		]);
	});

	it("maps retired model HTTP/3 and LAN diagnostics to their new owners", () => {
		const plan = createImpactTestPlan([
			"apps/desktop/src/main/network/model-http3.ts",
			"apps/desktop/src/main/network/model-http3.test.ts",
			"apps/desktop/src/shared/model-http3.ts",
			"apps/desktop/src/renderer/domains/settings/components/ModelNetworkSettingsSection.tsx",
			"apps/desktop/src/renderer/domains/settings/components/ModelNetworkSettingsSection.test.tsx",
			"apps/desktop/src/renderer/domains/settings/components/useModelNetworkSettingsModel.ts",
			"apps/desktop/src/main/fetch-diagnostics-policy.ts",
			"apps/desktop/src/main/fetch-diagnostics-policy.test.ts",
		]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{
				key: "desktop",
				directTests: expect.arrayContaining([
					"src/main/network/chromium-http3.test.ts",
					"src/renderer/domains/settings/components/GeneralSettings.test.tsx",
					"src/renderer/domains/settings/components/ModelsSettingsView.test.tsx",
				]),
			},
			{ key: "runtime-node", directTests: ["test/model-network.test.ts"] },
		]);
	});

	it("maps deleted ExtensionsSettings files and shared sidebar/settings views (ADR-0167) to desktop tests", () => {
		const plan = createImpactTestPlan([
			"apps/desktop/src/renderer/domains/settings/components/ExtensionsSettings.tsx",
			"apps/desktop/src/renderer/domains/settings/components/ExtensionsSettingsView.tsx",
			"apps/desktop/src/renderer/domains/settings/components/ExtensionsSettingsView.test.tsx",
			"apps/desktop/src/renderer/domains/settings/components/useExtensionsSettingsModel.ts",
			"packages/theme-sdk/src/sidebar/types.ts",
			"packages/theme-ui/src/settings/SettingsSidebarView.tsx",
			"packages/theme-ui/src/sidebar/DefaultSidebar.tsx",
			"packages/theme-ui/src/sidebar/SidebarNavMorePanel.tsx",
			"packages/theme-ui/src/sidebar/SidebarNavigation.tsx",
			"packages/plugins/plugin-sdk/src/ui.ts",
			"packages/plugins/presets/browser/src/index.tsx",
			"packages/plugins/presets/git/src/index.tsx",
		]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{
				key: "desktop",
				directTests: [
					"src/renderer/domains/project/components/sidebar/SidebarNavMorePanel.test.tsx",
					"src/renderer/domains/project/components/sidebar/SidebarNavigationIndicator.test.tsx",
					"src/renderer/domains/settings/components/SettingsSidebar.test.tsx",
					"src/renderer/domains/settings/registry.test.ts",
					"src/renderer/initialize-hosted-routes.test.ts",
				],
				relatedSources: [],
			},
			{
				key: "plugin-sdk",
				directTests: ["test/manual-coverage.test.ts", "test/public-api.test.ts"],
				relatedSources: [],
			},
			{
				key: "presets/browser",
				directTests: ["test/browser-console.test.tsx", "test/manifest-permissions.test.ts"],
				relatedSources: [],
			},
			{
				key: "presets/git",
				directTests: ["test/gitSettings.test.tsx", "test/tabVisibility.test.ts"],
				relatedSources: [],
			},
		]);
	});

	it("maps packaged updater E2E spec to SettingsModal, AboutSettings and UpdateChecker desktop tests", () => {
		const plan = createImpactTestPlan(["apps/desktop/e2e/updater.e2e.ts"]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{
				key: "desktop",
				directTests: [
					"src/renderer/domains/settings/components/AboutSettings.test.tsx",
					"src/renderer/domains/settings/components/SettingsModal.test.tsx",
					"src/renderer/shared/components/UpdateChecker.test.tsx",
				],
				relatedSources: [],
			},
		]);
	});

	it("maps shared theme-ui model settings views and runtime-ssh sources to targeted tests", () => {
		const plan = createImpactTestPlan([
			"packages/theme-ui/src/settings/AddAiServiceDialogView.tsx",
			"packages/theme-ui/src/settings/ModelsProviderFormView.tsx",
			"packages/theme-ui/src/settings/MotionSelect.tsx",
			"packages/theme-ui/src/settings/ModelsProvidersSectionView.tsx",
			"packages/theme-ui/src/settings/PresetProviderModelsListView.tsx",
			"packages/theme-ui/src/settings/PresetProviderRowView.tsx",
			"packages/theme-ui/src/settings/SettingsFormFields.tsx",
			"packages/runtime-ssh/src/ssh-file-operations.ts",
			"packages/runtime-ssh/src/ssh-tool-environment.ts",
		]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{
				key: "desktop",
				directTests: [
					"src/renderer/domains/settings/components/ModelsAiServicesSection.test.tsx",
					"src/renderer/domains/settings/components/ModelsFetchedModelsDrawer.test.tsx",
					"src/renderer/domains/settings/components/ModelsModelDialog.test.tsx",
					"src/renderer/domains/settings/components/ModelsProviderDialog.test.tsx",
					"src/renderer/domains/settings/components/PresetProviderModelsList.test.tsx",
					"src/renderer/domains/settings/components/PresetProviderRow.test.tsx",
				],
				relatedSources: [],
			},
			{
				key: "runtime-ssh",
				directTests: [],
				relatedSources: ["src/ssh-file-operations.ts", "src/ssh-tool-environment.ts"],
			},
		]);
	});

	it("selects the remote screen renderer bridge flow without dropping its entrypoint coverage", () => {
		const plan = createImpactTestPlan([
			"apps/desktop/src/renderer/remote-desktop-host.ts",
			"apps/desktop/src/renderer/remote-desktop-host.test.ts",
		]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{ key: "desktop", directTests: ["src/renderer/remote-desktop-host.test.ts"], relatedSources: [] },
		]);
	});

	it("selects Google and goal contracts without unrelated provider or SDK tests", () => {
		const files = [
			"packages/ai/src/providers/google-stream/request.ts",
			"packages/ai/test/google-native-adapters.test.ts",
			"packages/coding-agent/src/features/goal/goal-feature.ts",
			"packages/coding-agent/src/features/goal/goal-runtime.ts",
			"packages/coding-agent/src/features/goal/goal-session-extension.ts",
			"packages/coding-agent/test/composition/goal-execution.test.ts",
			"packages/coding-agent/test/features/goal/goal-session-extension.test.ts",
		];
		const impact = createImpactTestPlan(files);
		expect(impact.selectionErrors).toEqual([]);
		expect(impact.targets).toMatchObject([
			{ key: "ai", directTests: ["test/google-native-adapters.test.ts"], relatedSources: [] },
			{
				key: "coding-agent",
				directTests: [
					"test/composition/continuation-orchestration.test.ts",
					"test/composition/goal-execution.test.ts",
					"test/features/goal/goal-session-extension.test.ts",
				],
				relatedSources: [],
			},
		]);
		expect(createChangedTestPlan(files)).toEqual(impact);
	});

	it.each([
		"packages/ai/src/providers/google-stream/request.ts",
		"packages/coding-agent/src/features/goal/goal-feature.ts",
		"packages/coding-agent/src/features/goal/goal-runtime.ts",
		"packages/coding-agent/src/features/goal/goal-session-extension.ts",
	])("fails a reviewed contract mapping with a missing test: %s", (file) => {
		const plan = createImpactTestPlan([file], (path) => path === file);
		expect(plan.selectionErrors).toContain(`${file} has an invalid explicit test mapping`);
		expect(plan.targets).toEqual([]);
	});

	it("keeps packages with test prerequisites on targeted tests", () => {
		const plan = createImpactTestPlan(["packages/plugins/presets/tengen-ui-design/src/vetd/tool-gate.ts"]);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{
				key: "presets/tengen-ui-design",
				prerequisites: [["run", "build:runner"]],
				relatedSources: ["src/vetd/tool-gate.ts"],
			},
		]);
		expect(plan.targets.every((target) => !("full" in target))).toBe(true);
	});

	it("keeps unmapped source files inside workspaces with package tests on the targeted path", () => {
		const plan = createImpactTestPlan(["packages/theme-ui/src/chat/UnmappedView.tsx"], () => true);
		expect(plan.selectionErrors).toEqual([]);
		expect(plan.targets).toMatchObject([
			{
				key: "theme-ui",
				directTests: [],
				relatedSources: ["src/chat/UnmappedView.tsx"],
			},
		]);
	});

	it("bounds long Vitest commands without dropping selected files or hiding later failures", () => {
		const paths = Array.from({ length: 800 }, (_, i) => `src/features/long-windows-workspace-path/module-${i}`);
		const target = {
			key: "desktop",
			dir: "apps/desktop",
			prerequisites: [],
			vitestArgs: ["--config", "vitest.config.ts"],
			directTests: paths.map((file) => `${file}.test.ts`),
			relatedSources: paths.map((file) => `${file}.ts`),
		};
		const direct = [];
		const related = [];
		const run = (fail) =>
			runTargetedTests(target, {
				logOk: () => {},
				run(command, args) {
					direct.push([command, ...args]);
					return 0;
				},
				runCapturedNodeCommand(args) {
					related.push(args);
					return { code: fail && related.length === 2 ? 9 : 0, output: "" };
				},
			});
		expect(run(false)).toBe(0);
		for (const args of [...direct, ...related]) {
			expect(args.join(" ").length).toBeLessThan(32767);
			expect(args).toContain("vitest.config.ts");
		}
		expect(direct.flat().filter((arg) => arg.startsWith("src/"))).toEqual(target.directTests);
		expect(related.flat().filter((arg) => arg.startsWith("src/"))).toEqual(target.relatedSources);
		related.length = 0;
		expect(run(true)).toBe(9);
	});

	it("accepts related sources whose only covering test already ran as a direct test, while still failing truly uncovered sources", () => {
		const target = {
			key: "presets/image-gen",
			dir: "packages/plugins/presets/image-gen",
			prerequisites: [],
			vitestArgs: [],
			directTests: ["src/history-panel.test.tsx"],
			relatedSources: ["src/index.tsx", "src/session-id.ts"],
		};
		const capturedCalls = [];
		const coveredCode = runTargetedTests(target, {
			run: () => 0,
			runCapturedNodeCommand: (args) => {
				capturedCalls.push(args);
				if (args.includes("--exclude=src/history-panel.test.tsx")) {
					return { code: 1, output: "No affected test files found, exiting with code 1" };
				}
				return { code: 0, output: "1 passed" };
			},
			logOk: () => {},
			logError: () => {},
		});
		expect(coveredCode).toBe(0);
		expect(capturedCalls).toHaveLength(2);
		expect(capturedCalls[0]).toContain("--exclude=src/history-panel.test.tsx");
		expect(capturedCalls[1]).not.toContain("--exclude=src/history-panel.test.tsx");

		const errors = [];
		const uncoveredCode = runTargetedTests(target, {
			run: () => 0,
			runCapturedNodeCommand: () => ({ code: 1, output: "No test files found, exiting with code 1" }),
			logOk: () => {},
			logError: (message) => errors.push(message),
		});
		expect(uncoveredCode).toBe(1);
		expect(errors).toEqual([
			"[test:impact] presets/image-gen: no related tests found; add a regression test or explicit test mapping",
		]);
	});

	it("runs quality tests for scripts while documentation-only changes need no package tests", () => {
		const quality = createImpactTestPlan(["scripts/quality/test-impact.mjs"]);
		expect(quality).toMatchObject({
			qualityTests: ["scripts/quality/quality-gates.test.mjs"],
			runQuality: true,
			selectionErrors: [],
			targets: [],
		});
		const workflow = createImpactTestPlan([".github/workflows/desktop-release.yml"]);
		expect(workflow).toMatchObject({
			qualityTests: ["scripts/quality/desktop-release-workflow.test.mjs"],
			runQuality: true,
			selectionErrors: [],
			targets: [],
		});
		const docs = createImpactTestPlan(["docs/dev/quality-gates.md"]);
		expect(docs).toMatchObject({ runQuality: false, selectionErrors: [], targets: [] });
		expect(parseImpactArgs(["--dry-run", "packages/ai/src/providers/retry-policy.ts"])).toMatchObject({
			dryRun: true,
			files: ["packages/ai/src/providers/retry-policy.ts"],
		});
	});

	it("runs both profile contracts when the shared build profile resolver changes", () => {
		const plan = createImpactTestPlan(["scripts/release/client-build-profile.mjs"]);
		expect(plan).toMatchObject({
			qualityTests: [
				"scripts/quality/client-build-profile-workflows.test.mjs",
				"scripts/quality/desktop-release-workflow.test.mjs",
				"scripts/release/resolve-desktop-release-config.test.mjs",
			],
			runQuality: true,
			selectionErrors: [],
			targets: [],
		});
	});

	it("runs macOS packaging contracts in Node rather than the desktop Vitest project", () => {
		const plan = createImpactTestPlan([
			"apps/desktop/scripts/mac-packaging-contract.mjs",
			"apps/desktop/scripts/desktop-build-environment.test.mjs",
			"apps/desktop/scripts/verify-mac-adhoc-dmg.node-test.mjs",
		]);
		expect(plan).toMatchObject({
			qualityTests: ["scripts/quality/desktop-mac-packaging.test.mjs"],
			runQuality: true,
			selectionErrors: [],
			targets: [],
		});
	});

	it("routes changed plugin manifests to repository manifest contract tests", () => {
		const plan = createImpactTestPlan(["packages/plugins/externals/chinese-chess/plugin.json"]);
		expect(plan.targets).toEqual([]);
		expect(plan).toMatchObject({
			qualityTests: ["scripts/quality/plugin-manifests.test.mjs"],
			runQuality: true,
			selectionErrors: [],
		});
	});

	it("routes changed plugin ability descriptors to repository manifest contract tests", () => {
		const plan = createImpactTestPlan(["packages/plugins/presets/git/ability.json"]);
		expect(plan.targets).toEqual([]);
		expect(plan).toMatchObject({
			qualityTests: ["scripts/quality/plugin-manifests.test.mjs"],
			runQuality: true,
			selectionErrors: [],
		});
	});

	it("builds workspace exports consumed by plugin manifest checks before running them on a clean checkout", () => {
		const plan = createImpactTestPlan(["packages/plugins/presets/git/plugin.json"]);
		expect(plan.buildDependencies).toEqual(["@tengen-agent/capability-sdk"]);

		const commands = [];
		const code = runImpactTestPlan(plan, {
			logOk: () => {},
			run: (command, args) => {
				commands.push([command, ...args]);
				return 0;
			},
		});

		expect(code).toBe(0);
		expect(commands).toHaveLength(2);
		expect(commands[0]).toEqual([
			"pnpm",
			"exec",
			"turbo",
			"run",
			"build",
			"--summarize",
			"--filter=@tengen-agent/capability-sdk",
		]);
		expect(commands[1][0]).toBe(process.execPath);
		expect(commands[1]).toEqual(expect.arrayContaining(["--run", "scripts/quality/plugin-manifests.test.mjs"]));
	});

	it("stops before quality tests when the dependency build fails", () => {
		const plan = createImpactTestPlan(["packages/plugins/presets/git/plugin.json"]);
		const commands = [];
		const code = runImpactTestPlan(plan, {
			logOk: () => {},
			run: (command, args) => {
				commands.push([command, ...args]);
				return 7;
			},
		});

		expect(code).toBe(7);
		expect(commands).toHaveLength(1);
		expect(commands[0]).toContain("turbo");
	});

	it("does not build workspaces for quality tests that only read repository files", () => {
		const plan = createImpactTestPlan(["scripts/quality/test-changed.mjs"]);
		expect(plan.buildDependencies).toEqual([]);
	});

	it("builds generated workspace exports required by tests without building leaf applications", () => {
		const dependencies = buildableTestDependencies(Object.keys(TESTABLE_PACKAGES));
		expect(dependencies).toEqual(
			expect.arrayContaining([
				"@tengen/action-rpc",
				"@tengen/runtime-storage",
				"@tengen-agent/plugin-sdk",
				"@tengen/toolkit",
			]),
		);
		expect(dependencies).not.toEqual(expect.arrayContaining(["@tengen/desktop", "@tengen/docs-site"]));
	});
});

describe("CI unit test coverage", () => {
	const workflow = readFileSync(join(repoRoot, ".github/workflows/quality.yml"), "utf8");
	const imGatewayWorkflow = readFileSync(join(repoRoot, ".github/workflows/im-gateway.yml"), "utf8");
	const kotlinWorkflow = readFileSync(join(repoRoot, ".github/workflows/kotlin.yml"), "utf8");
	const appleWorkflow = readFileSync(join(repoRoot, ".github/workflows/mobile-apple.yml"), "utf8");
	const docsWorkflow = readFileSync(join(repoRoot, ".github/workflows/docs-site.yml"), "utf8");
	const remoteRelayWorkflow = readFileSync(join(repoRoot, ".github/workflows/remote-relay.yml"), "utf8");
	const desktopPackagedWorkflow = readFileSync(join(repoRoot, ".github/workflows/desktop-packaged.yml"), "utf8");
	const precommit = readFileSync(join(repoRoot, "scripts/quality/precommit.mjs"), "utf8");
	const rootManifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));

	it("runs portable tests on Linux and keeps Windows path/process coverage", () => {
		expect(workflow).toContain("os: [ubuntu-latest, windows-latest]");
		expect(workflow).toContain("fetch-depth: 0");
		expect(workflow).toContain("command -v rg >/dev/null || { sudo apt-get update");
		expect(workflow).toContain("command -v fd >/dev/null || command -v fdfind >/dev/null");
		expect(workflow).toContain("fd-find");
		expect(workflow).toContain("Get-Command rg -ErrorAction SilentlyContinue");
		expect(workflow).toContain("pnpm run test:changed --base");
	});

	it("cancels stale runs, fails the platform matrix fast, and installs pnpm packages without Actions caches", () => {
		expect(workflow).toContain("cancel-in-progress: true");
		expect(workflow).toContain("fail-fast: true");
		expect(workflow.match(/uses: actions\/checkout@v7/g)).toHaveLength(2);
		expect(workflow.match(/uses: \.\/\.github\/actions\/install-pnpm-dependencies/g)).toHaveLength(2);
		const installAction = readFileSync(
			join(repoRoot, ".github/actions/install-pnpm-dependencies/action.yml"),
			"utf8",
		);
		expect(installAction).not.toContain("node_modules");
		expect(installAction).not.toContain("actions/cache");
	});

	it("defaults to affected tests and keeps explicit full tests sequential and discovery-based", () => {
		expect(rootManifest.scripts["test:full"]).toBe("node scripts/quality/test-pkg.mjs --all");
		expect(rootManifest.scripts.test).toBe("pnpm run test:impact");
		expect(rootManifest.scripts["test:unit"]).toBe("pnpm run test:impact");
	});

	it("keeps full lint explicit for CI and publication while local lint selects changes", () => {
		expect(rootManifest.scripts["check:lint"]).toBe("node scripts/quality/check-lint.mjs");
		expect(rootManifest.scripts["check:lint:full"]).toBe("node scripts/quality/check-lint.mjs --full");
		expect(rootManifest.scripts["check:full"]).toContain("pnpm run check:lint:full");
		expect(rootManifest.scripts["check:full"]).toContain("pnpm run check:types");
		expect(rootManifest.scripts["check:full"]).toContain("pnpm run check:guards");
		expect(rootManifest.scripts.prepublishOnly).toContain("pnpm run check:full");
		expect(workflow).toMatch(/run: pnpm run check:full\r?\n/);
		const release = readFileSync(join(repoRoot, "scripts/release-desktop.mjs"), "utf8");
		expect(release).toContain('["run", "check:lint:full"]');
	});

	it("does not duplicate checks already owned by the repository quality workflow", () => {
		expect(rootManifest.scripts["check:types"]).not.toContain("apps/cli-host typecheck");
		expect(docsWorkflow).not.toContain("pnpm --filter @tengen/docs-site run check");
		expect(docsWorkflow).not.toContain("pnpm --filter @tengen/docs-site run test");
		expect(docsWorkflow).toContain("pnpm run build:docs");
		expect(desktopPackagedWorkflow).not.toContain("node apps/desktop/scripts/verify-packaging-contract.mjs");
	});

	it("keeps pre-commit read-only so partial staging is preserved", () => {
		expect(precommit).not.toContain('"--write"');
		expect(precommit).not.toContain('git(["add"');
		expect(precommit).toContain('"--staged"');
	});

	it("builds the Android app and runs host tests when Kotlin changes", () => {
		expect(kotlinWorkflow).toContain('      - "apps/mobile/client-android/**"');
		expect(kotlinWorkflow).toContain(":shared:testAndroidHostTest");
		expect(kotlinWorkflow).toContain(":androidApp:assembleDebug");
	});

	it("tests TengenKit, the desktop interop and the iOS build when the Apple client or the protocol changes", () => {
		expect(appleWorkflow).toContain('      - "apps/mobile/client-apple/**"');
		expect(appleWorkflow).toContain('      - "packages/remote-control/**"');
		expect(appleWorkflow).toContain("swift test --no-parallel");
		expect(appleWorkflow).toContain("scripts/interop.sh");
		expect(appleWorkflow).toContain("xcodebuild build");
		expect(git(["ls-files", "--stage", "--", "apps/mobile/client-apple/scripts/interop.sh"])).toMatch(/^100755\s/);
	});

	it("verifies the standalone remote relay Worker without coupling root workspaces to workerd", () => {
		expect(WORKSPACE_PACKAGES.map(({ dir }) => dir)).not.toContain("apps/remote-relay");
		expect(remoteRelayWorkflow).toContain('      - "apps/remote-relay/**"');
		expect(remoteRelayWorkflow).toContain('      - "packages/remote-control/**"');
		expect(remoteRelayWorkflow).toContain('      - "packages/remote-desktop/**"');
		expect(remoteRelayWorkflow).toContain("uses: ./.github/actions/install-pnpm-dependencies");
		expect(remoteRelayWorkflow).toContain("working-directory: apps/remote-relay");
		expect(remoteRelayWorkflow).toContain("run: pnpm run typecheck");
		expect(remoteRelayWorkflow).toContain("run: pnpm run test");
	});

	it("resolves linked remote package dependencies from the relay's own node_modules", () => {
		// relay 通过 tsconfig paths 直接编译 remote-* 源码，tsc 会从源码所在目录向上查找依赖；
		// CI 只在 apps/remote-relay 安装依赖，因此这些包的第三方运行时依赖必须显式映射回 relay 的 node_modules。
		const relayPaths = JSON.parse(readFileSync(join(repoRoot, "apps/remote-relay/tsconfig.json"), "utf8"))
			.compilerOptions.paths;
		const mapsToRelayModules = (name) =>
			Object.entries(relayPaths).some(([pattern, targets]) => {
				const matches = pattern.endsWith("/*") ? name.startsWith(pattern.slice(0, -1)) : pattern === name;
				return matches && targets.every((target) => target.startsWith("./node_modules/"));
			});
		const linkedDependencies = ["remote-control", "remote-desktop"].flatMap((pkg) =>
			Object.keys(
				JSON.parse(readFileSync(join(repoRoot, "packages", pkg, "package.json"), "utf8")).dependencies ?? {},
			).filter((name) => !name.startsWith("@tengen/")),
		);

		expect(linkedDependencies.length).toBeGreaterThan(0);
		expect(linkedDependencies.filter((name) => !mapsToRelayModules(name))).toEqual([]);
	});

	it("limits check workflow pushes to dev so main stays release-only", () => {
		for (const checkWorkflow of [workflow, desktopPackagedWorkflow]) {
			expect(checkWorkflow).toMatch(/push:\r?\n {4}branches:\r?\n {6}- dev\r?\n {2}pull_request:/);
		}
		for (const appWorkflow of [docsWorkflow, imGatewayWorkflow, kotlinWorkflow, appleWorkflow, remoteRelayWorkflow]) {
			expect(appWorkflow).toMatch(/push:\r?\n {4}branches:\r?\n {6}- dev\r?\n {4}paths:/);
		}
	});
});

describe("durable package boundaries", () => {
	const check = findDurablePackageBoundaryViolations;

	it("blocks application imports from reusable packages and ignores import-looking comments", () => {
		const file = "packages/ai/src/example.ts";
		expect(check(file, 'import "@tengen/desktop";')).toHaveLength(1);
		expect(check(file, 'const host = await import("@tengen/cli-host/runtime");')).toHaveLength(1);
		expect(check(file, '// import host from "@tengen/desktop";')).toEqual([]);
	});

	it("blocks production imports from test trees but allows tests to share fixtures", () => {
		const source = 'import { fixture } from "../../agent/test/fixture";';
		expect(check("packages/ai/src/example.ts", source)).toHaveLength(1);
		expect(check("packages/ai/src/example.test.ts", source)).toEqual([]);
	});

	it("keeps plugin code behind the public SDK and Desktop behind exported CLI contracts", () => {
		expect(check("packages/plugins/externals/example/src/index.ts", "window.tengen.fs.readFile(path);")).toHaveLength(
			1,
		);
		expect(check("apps/desktop/src/main/example.ts", 'import "../../../../cli-host/src/cli";')).toHaveLength(1);
	});

	it("keeps Desktop renderer MCP runtime values on the browser-safe entry", () => {
		const file = "apps/desktop/src/renderer/example.ts";
		expect(check(file, 'import { connect } from "@tengen/runtime-mcp";')).toHaveLength(1);
		expect(check(file, 'import { connect } from "@tengen/runtime-mcp/browser";')).toEqual([]);
		expect(check(file, 'import type { Config } from "@tengen/runtime-mcp";')).toEqual([]);
		expect(check(file, 'import { parseTurnFileChangesData } from "@tengen/runtime-core";')).toHaveLength(1);
		expect(check(file, 'import { parseTurnFileChangesData } from "@tengen/runtime-core/turn-file-changes";')).toEqual(
			[],
		);
		expect(check(file, 'import type { SessionEvent } from "@tengen/runtime-core";')).toEqual([]);
		expect(check(file, 'import { stream } from "@tengen/ai";')).toHaveLength(1);
		expect(check(file, 'import { aggregatePromptCacheUsage } from "@tengen/ai/protocol";')).toEqual([]);
	});

	it("keeps capability identifiers and schemas owned by capability definitions", () => {
		expect(check("packages/ai/src/example.ts", 'const id = "cap.domain.tengen.example.read";')).toHaveLength(1);
		expect(
			check(
				"packages/capability-sdk/src/domain/example.ts",
				"const token = defineCapability<Input, Output>({ parseInput: parse, parseOutput: parse });",
			),
		).toHaveLength(2);
	});

	it("keeps runtime protocols and runtime-core platform neutral", () => {
		expect(check("packages/runtime-storage/src/index.ts", 'import { readFile } from "node:fs";')).toHaveLength(1);
		expect(check("packages/runtime-tools/src/index.ts", 'import "@tengen/runtime-node";')).toHaveLength(1);
		expect(check("packages/runtime-mcp/src/index.ts", 'import "@tengen/runtime-desktop";')).toHaveLength(1);
		expect(check("packages/runtime-core/src/index.ts", "const bytes = Buffer.from('x');")).toHaveLength(1);
	});

	it("keeps product semantics and Coding Agent dependencies above the generic runtimes", () => {
		expect(check("packages/runtime-core/src/index.ts", "const enableSubagents = true;")).toHaveLength(1);
		expect(check("packages/runtime-core/src/index.ts", 'import "@tengen/coding-agent/sdk";')).toHaveLength(1);
		expect(check("packages/agent/src/index.ts", 'import "@tengen/runtime-core";')).toHaveLength(1);
	});

	it("requires explicit Coding Agent subpaths and does not publish concrete tools", () => {
		expect(check("apps/desktop/src/main/example.ts", 'import "@tengen/coding-agent";')).toHaveLength(1);
		expect(
			check("packages/coding-agent/src/index.ts", 'export { createReadTool } from "@tengen/runtime-tools/coding";'),
		).not.toEqual([]);
	});

	it("requires selected workspace imports to be declared in their manifest", () => {
		const manifest = { name: "@tengen/runtime-storage", dependencies: {} };
		expect(check("packages/runtime-storage/src/index.ts", 'import "@tengen/action-rpc";', { manifest })).toHaveLength(
			1,
		);
		expect(
			check("packages/runtime-storage/src/index.ts", 'import "@tengen/action-rpc";', {
				manifest: { ...manifest, dependencies: { "@tengen/action-rpc": "workspace:*" } },
			}),
		).toEqual([]);
	});

	it("keeps agent-core manifests below runtime and product packages", () => {
		expect(
			findDurablePackageManifestBoundaryViolations({
				name: "@tengen/agent-core",
				dependencies: { "@tengen/runtime-core": "workspace:*" },
			}),
		).toHaveLength(1);
		expect(
			findDurablePackageManifestBoundaryViolations({
				name: "@tengen/agent-core",
				dependencies: { "@tengen/ai": "workspace:*" },
			}),
		).toEqual([]);
	});

	it("does not turn migration vocabulary into permanent architecture contracts", () => {
		expect(
			check(
				"packages/coding-agent/src/composition/runtime-composition.ts",
				"const childComposition = {}; const legacyAdapter = {};",
			),
		).toEqual([]);
	});
});

describe("Turborepo build orchestration", () => {
	const rootManifest = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
	const turboConfig = JSON.parse(readFileSync(join(repoRoot, "turbo.json"), "utf8"));

	it("derives build order from the workspace graph and caches declared artifacts", () => {
		expect(turboConfig.tasks.build.dependsOn).toEqual(["^build"]);
		expect(turboConfig.globalDependencies).toEqual(expect.arrayContaining(["tsconfig.base.json", ".env", ".env.*"]));
		expect(turboConfig.envMode).toBe("strict");
		expect(turboConfig.tasks.build.inputs).toEqual(
			expect.arrayContaining(["$TURBO_DEFAULT$", "!test/**", "!tests/**", "!README*", "!CHANGELOG*"]),
		);
		expect(turboConfig.tasks.build.outputs).toEqual(
			expect.arrayContaining(["dist/**", "release/**", ".next/**", "!.next/cache/**"]),
		);
		expect(turboConfig.tasks.build.env).toEqual(
			expect.arrayContaining(["NODE_ENV", "TENGEN_PLUGIN_DEV_WATCH", "TENGEN_PLUGIN_DOCS_SRC", "VETD_SRC"]),
		);
		const docsBuild = turboConfig.tasks["@tengen/docs-site#build"];
		expect(docsBuild.env).toEqual(["DOCS_SITE_URL", "NODE_ENV"]);
		expect(docsBuild.dependsOn).toContain("^build");
		expect(docsBuild.outputs).toContain(".next/**");
	});

	it("rebuilds the plugin SDK when the bundled manual under docs/plugin changes", () => {
		expect(turboConfig.tasks["@tengen-agent/plugin-sdk#build"].inputs).toContain("$TURBO_ROOT$/docs/plugin/**");
		const configuration = readTurboConfiguration();
		configuration.turboConfig = {
			...configuration.turboConfig,
			tasks: {
				...configuration.turboConfig.tasks,
				"@tengen-agent/plugin-sdk#build": { inputs: ["$TURBO_DEFAULT$"] },
			},
		};
		expect(findTurboConfigurationProblems(configuration)).toContain(
			"turbo plugin-sdk build.inputs 缺少 $TURBO_ROOT$/docs/plugin/**（SDK 构建会打包根 docs/plugin）",
		);
	});

	it("keeps Desktop build and remote cache outside the initial cache boundary", () => {
		expect(turboConfig.tasks["@tengen/desktop#build"]).toMatchObject({
			cache: false,
		});
		expect(turboConfig.tasks["@tengen/desktop#build"].dependsOn).toEqual(
			expect.arrayContaining(["^build", "@tengen-agent/plugin-vite#build"]),
		);
		expect(turboConfig.tasks["@tengen/desktop#build"].env).toEqual(
			expect.arrayContaining(["NODE_ENV", "TENGEN_*", "VETD_*"]),
		);
		expect(turboConfig.remoteCache).toEqual({ enabled: false, signature: true });
	});

	it("routes root builds through Turbo while preserving preset orchestration", () => {
		expect(rootManifest.devDependencies.turbo).toMatch(/^\d+\.\d+\.\d+$/);
		expect(rootManifest.scripts.build).toContain("turbo run build");
		expect(rootManifest.scripts.build).toContain("--filter=@tengen-agent/plugin-vite");
		expect(rootManifest.scripts.build).toContain("build:preset:prebuilt");
		expect(rootManifest.scripts["build:desktop"]).toContain("--filter=@tengen/desktop");
		expect(rootManifest.scripts["build:cli"]).toContain("--filter=@tengen/cli-host");
		expect(rootManifest.scripts["build:cli"]).toContain("--filter=@tengen-agent/plugin-vite");
		expect(rootManifest.scripts["build:cli"]).toContain("build:preset:prebuilt");
		expect(rootManifest.scripts["build:docs"]).toContain("turbo run build");
		expect(rootManifest.scripts["build:preset"]).toBe("pnpm -C apps/desktop run build:presets");
		expect(rootManifest.scripts["build:preset:prebuilt"]).toBe("pnpm -C apps/desktop run build:presets:prebuilt");
		expect(Object.values(rootManifest.scripts).join("\n")).not.toContain("--env-mode=loose");
		expect(Object.values(rootManifest.scripts).join("\n")).not.toContain("scripts/build.sh");
	});

	it("keeps Vercel docs builds independent from excluded Git history", () => {
		const vercelConfig = JSON.parse(readFileSync(join(repoRoot, "apps/docs-site/vercel.json"), "utf8"));
		const vercelIgnore = readFileSync(join(repoRoot, ".vercelignore"), "utf8");
		const docsWorkflow = readFileSync(join(repoRoot, ".github/workflows/docs-site.yml"), "utf8");
		expect(vercelConfig.installCommand).toContain("pnpm --filter @tengen/docs-site... --filter tengen install");
		expect(vercelConfig.installCommand).toContain("--frozen-lockfile");
		expect(vercelConfig.buildCommand).toBe("pnpm -C ../.. run build:docs");
		expect(vercelConfig.ignoreCommand).toBeUndefined();
		expect(vercelIgnore).toContain("\n/docs\n");
		expect(vercelIgnore).not.toMatch(/\ndocs\r?\n/u);
		expect(docsWorkflow).toContain('"package.json"');
		expect(docsWorkflow).toContain('"turbo.json"');
		expect(docsWorkflow).toContain("pnpm run build:docs");
	});

	it("enforces cache safety as an always-on repository contract", () => {
		expect(findTurboConfigurationProblems(readTurboConfiguration())).toEqual([]);
		const configuration = readTurboConfiguration();
		configuration.turboConfig = {
			...configuration.turboConfig,
			globalDependencies: [".env", ".env.*"],
		};
		expect(findTurboConfigurationProblems(configuration)).toContain(
			"turbo globalDependencies 缺少 tsconfig.base.json",
		);
	});

	it("records Turbo summaries for test dependency builds and uploads them from CI", () => {
		const testPackageScript = readFileSync(join(repoRoot, "scripts/quality/test-pkg.mjs"), "utf8");
		const qualityWorkflow = readFileSync(join(repoRoot, ".github/workflows/quality.yml"), "utf8");
		expect(testPackageScript).toContain('"--summarize"');
		expect(qualityWorkflow).toContain("Upload Turbo run summaries");
		expect(qualityWorkflow).toContain(".turbo/runs/*.json");
		expect(qualityWorkflow).toContain("retention-days: 7");
	});

	it("removes superseded hand-written task graphs", () => {
		for (const path of [
			"scripts/build.sh",
			"scripts/build.ps1",
			"scripts/workspace-build-dependencies.mjs",
			"scripts/quality/check-build-order.mjs",
			"apps/desktop/scripts/build-workspace-prereqs.mjs",
		]) {
			expect(existsSync(join(repoRoot, path)), path).toBe(false);
		}
	});
});

describe("skill frontmatter analysis", () => {
	const wrap = (frontmatter) => `---\n${frontmatter}\n---\n\n# Skill body\n`;

	it("全仓扫描只跳过桌面 E2E 用户数据，仍检查源码中的超长描述", () => {
		const cwd = mkdtempSync(join(repoRoot, ".skill-guard-"));
		const scan = () =>
			spawnSync(process.execPath, [join(repoRoot, "scripts/quality/check-skill-frontmatter.mjs")], {
				cwd,
				encoding: "utf8",
			});
		function addSkill(dir, length) {
			mkdirSync(join(cwd, dir), { recursive: true });
			writeFileSync(join(cwd, dir, "SKILL.md"), wrap(`description: ${"x".repeat(length)}`));
		}
		try {
			addSkill("apps/desktop/.wdio-electron-user-data/cache/marketplace/xlsx", 1086);
			addSkill("apps/desktop/skills/demo", 1024);
			const clean = scan();
			expect(clean.status, clean.stderr).toBe(0);
			expect(clean.stdout).toContain("ok (1 file(s))");

			addSkill("apps/desktop/skills/demo", 1025);
			addSkill("packages/example/.wdio-electron-user-data/demo", 1025);
			const invalid = scan();
			expect(invalid.status).toBe(1);
			expect(invalid.stderr).toContain("description is 1025 chars (max 1024)");
			expect(invalid.stderr).toContain("2 file(s) failed");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("accepts a plain skill", () => {
		expect(findSkillFrontmatterProblems(wrap("name: demo\ndescription: Does a thing when asked."))).toEqual([]);
	});

	it("rejects an unquoted description containing a colon — it makes the skill vanish silently", () => {
		const problems = findSkillFrontmatterProblems(wrap("name: demo\ndescription: Use it: it does a thing."));
		expect(problems).toHaveLength(1);
		expect(problems[0]).toContain('contains ": "');
	});

	it("accepts the same description once quoted", () => {
		expect(findSkillFrontmatterProblems(wrap('name: demo\ndescription: "Use it: it does a thing."'))).toEqual([]);
	});

	it("accepts folded block scalars and measures their real length", () => {
		expect(findSkillFrontmatterProblems(wrap("name: demo\ndescription: >\n  Does a thing\n  when asked."))).toEqual(
			[],
		);
		const long = `name: demo\ndescription: >\n  ${"x".repeat(1100)}`;
		expect(findSkillFrontmatterProblems(wrap(long))).toHaveLength(1);
	});

	it("requires frontmatter and a description", () => {
		expect(findSkillFrontmatterProblems("# No frontmatter\n")).toHaveLength(1);
		expect(findSkillFrontmatterProblems(wrap("name: demo"))).toHaveLength(1);
	});
});
