import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse, parseAllDocuments } from "yaml";
import { installCiDependencies } from "./install-ci-dependencies.mjs";

const repoRoot = join(import.meta.dirname, "../..");
const workflowsDir = join(repoRoot, ".github/workflows");
const actionPath = "./.github/actions/install-pnpm-dependencies";
const installAction = parse(readFileSync(join(repoRoot, actionPath, "action.yml"), "utf8"));
const workflowSources = readdirSync(workflowsDir)
	.filter((name) => name.endsWith(".yml"))
	.map((name) => ({ name, source: readFileSync(join(workflowsDir, name), "utf8") }));

function installSteps() {
	return workflowSources.flatMap(({ source }) =>
		Object.values(parse(source).jobs).flatMap((job) => job.steps?.filter((step) => step.uses === actionPath) ?? []),
	);
}

describe("CI dependency installation", () => {
	it("uses a maintained Android SDK action without the removed tools package", () => {
		const kotlinWorkflow = workflowSources.find(({ name }) => name === "kotlin.yml");
		expect(kotlinWorkflow).toBeDefined();
		const androidSetupSteps = [
			...kotlinWorkflow.source.matchAll(
				/- name: Set up Android SDK\s+uses: (?<action>\S+)\s+with:\s+packages: (?<packages>[^\r\n]+)/g,
			),
		].map(({ groups }) => groups);
		expect(androidSetupSteps).toEqual([
			{ action: "android-actions/setup-android@v4", packages: "platform-tools" },
			{ action: "android-actions/setup-android@v4", packages: "platform-tools" },
		]);
	});

	it("installs dependencies only through the shared action before running pnpm scripts", () => {
		for (const { name, source } of workflowSources) {
			expect(source, name).not.toMatch(/setup-bun|\bbunx?\s|\bpnpm install\b/);
			for (const { steps = [] } of Object.values(parse(source).jobs)) {
				const firstRun = steps.findIndex((step) => /\bpnpm\b/.test(step.run));
				if (firstRun < 0) continue;
				expect(
					steps.slice(0, firstRun).map((step) => step.uses),
					name,
				).toContain(actionPath);
			}
		}
	});

	it("bootstraps Node and pnpm from the root manifest before the standalone installer", () => {
		expect(installAction.inputs["working-directory"].default).toBe(".");
		expect(installAction.runs.steps).toEqual([
			{
				uses: "actions/setup-node@v6",
				with: { "node-version-file": "package.json", "package-manager-cache": false },
			},
			{ uses: "pnpm/action-setup@v6" },
			{
				shell: "bash",
				"working-directory": `\${{ github.workspace }}`,
				env: { CI_INSTALL_WORKING_DIRECTORY: `\${{ inputs.working-directory }}` },
				run: "node scripts/quality/install-ci-dependencies.mjs",
			},
		]);
	});

	it("pins pnpm 12 for every independent install and reads the project document after the optional boot document", () => {
		const rootPackage = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
		expect(rootPackage.packageManager).toMatch(/^pnpm@12\.\d+\.\d+$/);
		const dirs = new Set(installSteps().map((step) => step.with?.["working-directory"] ?? "."));
		expect(dirs).toEqual(new Set([".", "apps/remote-relay"]));
		for (const dir of dirs) {
			const manifest = JSON.parse(readFileSync(join(repoRoot, dir, "package.json"), "utf8"));
			expect(manifest.packageManager, dir).toBe(rootPackage.packageManager);
			const docs = parseAllDocuments(readFileSync(join(repoRoot, dir, "pnpm-lock.yaml"), "utf8"));
			for (const doc of docs) {
				expect(doc.errors, dir).toEqual([]);
				expect(doc.get("lockfileVersion"), dir).toBe("9.0");
			}
			expect(docs.at(-1).hasIn(["importers", ".", "devDependencies"]), dir).toBe(true);
			if (docs.length > 1) {
				const spec = docs[0].getIn(["importers", ".", "packageManagerDependencies", "pnpm", "specifier"]);
				expect(`pnpm@${spec}`).toBe(rootPackage.packageManager);
			}
		}
	});

	it("boots without node_modules and invokes the package manager in the requested directory", () => {
		const dir = mkdtempSync(join(tmpdir(), "ci installer "));
		try {
			const entry = join(dir, "install.mjs");
			copyFileSync(join(repoRoot, "scripts/quality/install-ci-dependencies.mjs"), entry);
			const target = join(dir, "isolated workspace");
			mkdirSync(target);
			const windows = process.platform === "win32";
			writeFileSync(
				join(dir, windows ? "pnpm.cmd" : "pnpm"),
				windows ? "@echo %* > result.txt\r\n" : '#!/bin/sh\nprintf "%s" "$*" > result.txt\n',
				{ mode: 0o755 },
			);
			// 只暴露测试替身，避免测试误调用真实的包管理器。
			execFileSync(process.execPath, [entry], {
				cwd: dir,
				env: {
					PATH: dir,
					ComSpec: process.env.ComSpec,
					SystemRoot: process.env.SystemRoot,
					CI_INSTALL_WORKING_DIRECTORY: "isolated workspace",
				},
			});
			expect(readFileSync(join(target, "result.txt"), "utf8").trim()).toBe("install --frozen-lockfile");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("performs a single frozen install without forcing a relink on success", async () => {
		const calls = [];
		await installCiDependencies({
			baseCwd: repoRoot,
			env: {},
			runCommand: async (command, args, cwd) => {
				calls.push({ command, args, cwd });
				return 0;
			},
			log: () => undefined,
		});
		expect(calls).toEqual([{ command: "pnpm", args: ["install", "--frozen-lockfile"], cwd: repoRoot }]);
	});

	it("relinks interrupted installs only in the selected workspace, preserving the shared store", async () => {
		const calls = [];
		const delays = [];
		const exitCodes = [1, 0];
		await installCiDependencies({
			baseCwd: "/repo",
			env: { CI_INSTALL_WORKING_DIRECTORY: "apps/remote-relay" },
			runCommand: async (command, args, cwd) => {
				calls.push({ command, args, cwd });
				return exitCodes.shift();
			},
			delay: async (milliseconds) => delays.push(milliseconds),
			log: () => undefined,
		});
		const cwd = resolve("/repo", "apps/remote-relay");
		expect(calls).toEqual([
			{ command: "pnpm", args: ["install", "--frozen-lockfile"], cwd },
			{ command: "pnpm", args: ["install", "--frozen-lockfile", "--force"], cwd },
		]);
		expect(delays).toEqual([2_000]);
	});

	it("propagates the final error after three frozen attempts with bounded backoff", async () => {
		const commands = [];
		const delays = [];
		await expect(
			installCiDependencies({
				cwd: "/repo",
				runCommand: async (command, args) => {
					commands.push([command, ...args]);
					return 17;
				},
				delay: async (milliseconds) => delays.push(milliseconds),
				log: () => undefined,
			}),
		).rejects.toThrow("failed after 3 attempts (exit 17)");
		expect(commands).toEqual([
			["pnpm", "install", "--frozen-lockfile"],
			["pnpm", "install", "--frozen-lockfile", "--force"],
			["pnpm", "install", "--frozen-lockfile", "--force"],
		]);
		expect(delays).toEqual([2_000, 4_000]);
	});
});
