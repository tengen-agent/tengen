import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "../..");
const require = createRequire(join(root, "apps/desktop/package.json"));
const { parse } = require("yaml");
const workflow = (name) => parse(readFileSync(join(root, `.github/workflows/${name}.yml`), "utf8"));
const actionExpression = (source) => `\${{ ${source} }}`;
const profileVar = actionExpression("vars.TENGEN_CLIENT_BUILD_PROFILE");
const fullOnly = "vars.TENGEN_CLIENT_BUILD_PROFILE == 'full'";

function runMatrixStep(step, profile) {
	const dir = mkdtempSync(join(tmpdir(), "client-build-profile-"));
	try {
		const output = join(dir, "output");
		const [command, ...args] = step.run.split(" ");
		expect(command).toBe("node");
		expect(step.env.TENGEN_CLIENT_BUILD_PROFILE).toBe(profileVar);
		const run = spawnSync(process.execPath, args, {
			cwd: root,
			encoding: "utf8",
			env: { ...process.env, GITHUB_OUTPUT: output, TENGEN_CLIENT_BUILD_PROFILE: profile },
		});
		if (run.status !== 0) return { status: run.status, stderr: run.stderr };
		const value = readFileSync(output, "utf8").trim();
		expect(value).toMatch(/^matrix=\{.*\}$/);
		return { status: run.status, matrix: JSON.parse(value.slice("matrix=".length)) };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("temporary client build profile in auxiliary workflows", () => {
	it("keeps portable packaging contracts and uses the resolved smoke matrix", () => {
		const { contract, scope, smoke } = workflow("desktop-packaged").jobs;
		expect(contract.steps.some((step) => step.run?.includes("node --test"))).toBe(true);
		expect(smoke.if).toBe("needs.scope.outputs.packaged-smoke == 'true'");
		expect(smoke.strategy.matrix).toBe(actionExpression("fromJSON(needs.scope.outputs.matrix)"));
		expect(scope.outputs.matrix).toBe(actionExpression("steps.matrix.outputs.matrix"));
		const resolve = scope.steps.find((step) => step.id === "matrix");
		const windows = { platform: "Windows", runner: "windows-latest", "build-command": "pack:win:test" };
		const mac = { platform: "macOS", runner: "macos-latest", "build-command": "dist:mac:test" };
		const linux = { platform: "Linux", runner: "ubuntu-latest", "build-command": "dist:linux:test" };
		for (const profile of ["", "desktop-only"]) {
			expect(runMatrixStep(resolve, profile)).toEqual({ status: 0, matrix: { include: [windows, mac] } });
		}
		expect(runMatrixStep(resolve, "full")).toEqual({ status: 0, matrix: { include: [windows, mac, linux] } });
		expect(runMatrixStep(resolve, "typo")).toMatchObject({
			status: 1,
			stderr: expect.stringContaining("TENGEN_CLIENT_BUILD_PROFILE"),
		});
	});

	it("builds the Toolkit workspace export before running the Git SSH bridge test", () => {
		const { steps } = workflow("desktop-packaged").jobs.smoke;
		const installIndex = steps.findIndex((step) => step.uses === "./.github/actions/install-pnpm-dependencies");
		const testIndex = steps.findIndex((step) => step.run?.includes("src/main/ssh/git-ssh-transport.test.ts"));
		expect(installIndex).toBeGreaterThanOrEqual(0);
		expect(testIndex).toBeGreaterThan(installIndex);
		expect(steps.slice(installIndex + 1, testIndex).map((step) => step.run)).toContain(
			"pnpm --filter @tengen/toolkit run build",
		);
	});

	it("runs real upgrades only on Windows by default, restoring macOS and Linux in full mode", () => {
		const { scope, upgrade } = workflow("desktop-upgrade-e2e").jobs;
		expect(upgrade.needs).toBe("scope");
		expect(upgrade.strategy.matrix).toBe(actionExpression("fromJSON(needs.scope.outputs.matrix)"));
		expect(scope.outputs.matrix).toBe(actionExpression("steps.matrix.outputs.matrix"));
		const resolve = scope.steps.find((step) => step.id === "matrix");
		const windows = { platform: "windows", runner: "windows-latest" };
		expect(runMatrixStep(resolve, "")).toEqual({ status: 0, matrix: { include: [windows] } });
		expect(runMatrixStep(resolve, "full")).toEqual({
			status: 0,
			matrix: {
				include: [
					windows,
					{ platform: "macos", runner: "macos-latest" },
					{ platform: "linux", runner: "ubuntu-latest" },
				],
			},
		});
	});

	it("keeps mobile tests while making only application and Android device artifacts full-profile jobs", () => {
		const android = workflow("kotlin").jobs;
		const androidSteps = android["build-test"].steps;
		expect(android["build-test"].if).toBeUndefined();
		expect(androidSteps.find((step) => step.run?.includes(":shared:testAndroidHostTest")).if).toBeUndefined();
		expect(androidSteps.find((step) => step.run?.includes(":androidApp:assembleDebug")).if).toBe(fullOnly);
		expect(androidSteps.find((step) => step.run?.includes(":shared:compileAndroidDeviceTest")).if).toBe(fullOnly);
		expect(android["device-tests"].if).toBe(fullOnly);

		const ios = workflow("mobile-apple").jobs["build-test"];
		expect(ios.if).toBeUndefined();
		expect(ios.steps.find((step) => step.run?.includes("swift test")).if).toBeUndefined();
		expect(ios.steps.find((step) => step.run === "scripts/interop.sh").if).toBeUndefined();
		expect(ios.steps.find((step) => step.run?.includes("xcodebuild build")).if).toBe(fullOnly);
	});
});
