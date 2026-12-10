import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	firstExplicit,
	replaceLastPathSegment,
	resolveDesktopReleaseConfig,
	toGithubEnv,
	toGithubOutput,
} from "./resolve-desktop-release-config.mjs";

const WINDOWS_IDS = ["windows", "windows-arm64"];
const MAC_IDS = ["macos-arm64", "macos-x64"];

function workflowOutput(env, mode = "--github-output") {
	return spawnSync(process.execPath, [join(import.meta.dirname, "resolve-desktop-release-config.mjs"), mode], {
		encoding: "utf8",
		env,
	});
}

function successfulOutputs(result) {
	expect(result.status, result.stderr).toBe(0);
	return Object.fromEntries(result.stdout.trimEnd().split("\n").map((line) => {
		const separator = line.indexOf("=");
		return [line.slice(0, separator), line.slice(separator + 1)];
	}));
}

function matrixFrom(outputs) {
	return JSON.parse(outputs.matrix).include;
}

const ids = (outputs) => matrixFrom(outputs).map((entry) => entry.platform);

describe("GitHub Actions release and promotion inputs", () => {
	it("runs both Windows and both ad-hoc macOS architectures as artifacts by default", () => {
		const outputs = successfulOutputs(workflowOutput({ EVENT_NAME: "workflow_dispatch" }));
		expect(outputs).toMatchObject({
			client_build_profile: "desktop-only", should_publish: "false", publish_macos_adhoc: "false",
		});
		expect(ids(outputs)).toEqual([...WINDOWS_IDS, ...MAC_IDS]);
		expect(matrixFrom(outputs).map((entry) => entry.macSigningMode)).toEqual(["", "", "adhoc", "adhoc"]);
	});

	it.each(["stable", "test"])("artifacts_only overrides the repository %s channel without a test-version override", (channel) => {
		const outputs = successfulOutputs(workflowOutput({
			EVENT_NAME: "workflow_dispatch", INPUT_ARTIFACTS_ONLY: "true", INPUT_CHANNEL: "default",
			VAR_RELEASE_CHANNEL: channel, VAR_RELEASE_TARGET: "r2", VAR_TEST_BUILD_VERSION: "9.9.9",
		}));
		expect(outputs).toMatchObject({
			channel: "default", should_publish: "false", publish_macos_adhoc: "false", build_version: "",
		});
		expect(ids(outputs)).toEqual([...WINDOWS_IDS, ...MAC_IDS]);
	});

	it("builds exactly two ad-hoc Mac artifacts for an independent GitHub pre-release", () => {
		const outputs = successfulOutputs(workflowOutput({
			EVENT_NAME: "workflow_dispatch", INPUT_PUBLISH_MACOS_ADHOC: "true", VAR_RELEASE_CHANNEL: "stable",
			VAR_RELEASE_TARGET: "r2", VAR_R2_BUCKET: "stable", VAR_R2_PREFIX: "stable/desktop",
		}));
		expect(outputs).toMatchObject({
			channel: "default", release_target: "github", should_publish: "false", publish_macos_adhoc: "true",
			r2_bucket: "", r2_prefix: "", update_provider: "github",
		});
		expect(ids(outputs)).toEqual(MAC_IDS);
		expect(matrixFrom(outputs).every((entry) => entry.macSigningMode === "adhoc")).toBe(true);
	});

	it.each([
		{ INPUT_CHANNEL: "stable" },
		{ EVENT_NAME: "push", REF_TYPE: "tag", INPUT_PUBLISH_MACOS_ADHOC: "true", INPUT_ARTIFACTS_ONLY: "true" },
	])("routes %j to parallel Windows and ad-hoc macOS release jobs by default", (env) => {
		const outputs = successfulOutputs(workflowOutput({ EVENT_NAME: "workflow_dispatch", ...env }));
		expect(outputs).toMatchObject({ should_publish: "true", publish_macos_adhoc: "false", promotion_platforms: "windows" });
		expect(ids(outputs)).toEqual([...WINDOWS_IDS, ...MAC_IDS]);
		expect(matrixFrom(outputs).map((entry) => entry.macSigningMode)).toEqual(["", "", "adhoc", "adhoc"]);
	});

	it("keeps the R2 test channel on Windows only in the desktop-only profile", () => {
		const outputs = successfulOutputs(workflowOutput({
			EVENT_NAME: "workflow_dispatch", INPUT_CHANNEL: "test", INPUT_RELEASE_TARGET: "r2",
		}));
		expect(outputs).toMatchObject({
			channel: "test", should_publish: "true", publish_macos_adhoc: "false", promotion_platforms: "windows",
		});
		expect(ids(outputs)).toEqual(WINDOWS_IDS);
	});

	it("full restores the former publication matrix and normal macOS signing", () => {
		const outputs = successfulOutputs(workflowOutput({
			EVENT_NAME: "push", REF_TYPE: "tag", VAR_CLIENT_BUILD_PROFILE: "full",
		}));
		expect(outputs).toMatchObject({
			client_build_profile: "full", should_publish: "true", publish_macos_adhoc: "false",
			promotion_platforms: "windows,mac,linux",
		});
		expect(ids(outputs)).toEqual([...WINDOWS_IDS, ...MAC_IDS, "linux"]);
		expect(matrixFrom(outputs).every((entry) => entry.macSigningMode === "")).toBe(true);
	});

	it.each([
		[{ INPUT_ARTIFACTS_ONLY: "true", INPUT_PUBLISH_MACOS_ADHOC: "true" }, /cannot be combined/],
		[{ INPUT_PUBLISH_MACOS_ADHOC: "true", VAR_CLIENT_BUILD_PROFILE: "full" }, /requires the desktop-only/],
		[{ INPUT_ARTIFACTS_ONLY: "true", INPUT_CHANNEL: "stable" }, /explicit release channel/],
		[{ INPUT_PUBLISH_MACOS_ADHOC: "true", INPUT_RELEASE_TARGET: "r2" }, /only to GitHub/],
		[{ INPUT_ARTIFACTS_ONLY: "enable" }, /artifacts_only must be true, false/],
		[{ VAR_CLIENT_BUILD_PROFILE: "typo" }, /TENGEN_CLIENT_BUILD_PROFILE/],
		[{ INPUT_TENANT: "name\nshould_publish=true" }, /tenant must not contain line breaks/],
	])("rejects incompatible or unsafe GitHub inputs %j before writing outputs", (env, error) => {
		const result = workflowOutput(env);
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(error);
		expect(result.stdout).toBe("");
	});

	it("keeps R2 promotion on Windows by default and validates requested platforms before promotion", () => {
		const promotion = "--promotion-output";
		expect(successfulOutputs(workflowOutput({ VAR_RELEASE_CHANNEL: "test", INPUT_RELEASE_TARGET: "r2" }, promotion)))
			.toEqual({ channel: "test", platforms: "windows" });
		expect(successfulOutputs(workflowOutput({ VAR_CLIENT_BUILD_PROFILE: "full", INPUT_RELEASE_TARGET: "r2" }, promotion)))
			.toEqual({ channel: "default", platforms: "windows,mac,linux" });
		const result = workflowOutput({ INPUT_RELEASE_TARGET: "r2", INPUT_PROMOTE_PLATFORMS: "windows,mac,linux" }, promotion);
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/requires a platform list drawn from windows in/);
	});
});

describe("firstExplicit", () => {
	it("skips empty, default, and whitespace tokens", () => {
		expect(firstExplicit("", "default", "  ", "true")).toBe("true");
	});
});

describe("replaceLastPathSegment", () => {
	it("rewrites a URL channel segment", () => {
		expect(replaceLastPathSegment("https://releases.example.com/desktop/stable", "test")).toBe(
			"https://releases.example.com/desktop/test",
		);
	});

	it("rewrites a plain prefix", () => {
		expect(replaceLastPathSegment("desktop/stable", "test")).toBe("desktop/test");
	});

	it("leaves unrelated paths alone", () => {
		expect(replaceLastPathSegment("desktop/artifacts", "test")).toBe("desktop/artifacts");
	});
});

describe("resolveDesktopReleaseConfig", () => {
	it("defaults a fork-style tag run to GitHub Releases", () => {
		expect(resolveDesktopReleaseConfig({ eventName: "push", refType: "tag", vars: {} })).toMatchObject({
			channel: "default",
			marketplaceRepository: "",
			marketplaceRef: "",
			releaseTarget: "github",
			shouldPublish: true,
			updateProvider: "github",
		});
		expect(toGithubEnv(resolveDesktopReleaseConfig({ eventName: "push", refType: "tag", vars: {} }))).not.toContain(
			"TENGEN_OPEN_MARKETPLACE_REF=",
		);
	});

	it("passes the selected marketplace ref through release outputs and build environment", () => {
		const fromVars = resolveDesktopReleaseConfig({
			eventName: "push",
			refType: "tag",
			vars: { TENGEN_OPEN_MARKETPLACE_REF: "marketplace-v3" },
		});
		expect(fromVars.marketplaceRef).toBe("marketplace-v3");
		expect(toGithubOutput(fromVars)).toContain("marketplace_ref=marketplace-v3");
		expect(toGithubEnv(fromVars)).toContain("TENGEN_OPEN_MARKETPLACE_REF=marketplace-v3");
		expect(resolveDesktopReleaseConfig({
			vars: { TENGEN_OPEN_MARKETPLACE_REF: "main" },
			inputs: { marketplace_ref: "marketplace-v3" },
		}).marketplaceRef).toBe("marketplace-v3");
		expect(resolveDesktopReleaseConfig({
			eventName: "push",
			vars: { TENGEN_OPEN_MARKETPLACE_REF: "main" },
			inputs: { marketplace_ref: "marketplace-v3" },
		}).marketplaceRef).toBe("main");
	});

	it.each(["github", "r2"])("uses only explicit marketplace configuration for %s releases", (releaseTarget) => {
		const vars = { TENGEN_RELEASE_TARGET: releaseTarget };
		expect(resolveDesktopReleaseConfig({ vars }).marketplaceRepository).toBe("");
		const configured = { ...vars, TENGEN_OPEN_MARKETPLACE_REPOSITORY: "example/catalog" };
		const fromVars = resolveDesktopReleaseConfig({ vars: configured });
		expect(fromVars.marketplaceRepository).toBe("example/catalog");
		expect(toGithubEnv(fromVars)).toContain("TENGEN_OPEN_MARKETPLACE_REPOSITORY=example/catalog");
		expect(resolveDesktopReleaseConfig({
			vars: configured,
			inputs: { marketplace_repository: "example/override" },
		}).marketplaceRepository).toBe("example/override");
		expect(resolveDesktopReleaseConfig({
			eventName: "push",
			vars: configured,
			inputs: { marketplace_repository: "example/ignored" },
		}).marketplaceRepository).toBe("example/catalog");
	});

	it("uses Environment/repo vars on a tag and ignores leftover form inputs", () => {
		const config = resolveDesktopReleaseConfig({
			eventName: "push",
			inputs: { channel: "test" },
			vars: {
				TENGEN_RELEASE_TARGET: "r2",
				TENGEN_UPDATE_URL: "https://releases.example.com/desktop/stable",
			},
		});
		expect(config).toMatchObject({
			channel: "default",
			releaseTarget: "r2",
			updateProvider: "github",
			updateUrl: "https://releases.example.com/desktop/stable",
		});
	});

	it("lets workflow_dispatch inputs override vars", () => {
		const config = resolveDesktopReleaseConfig({
			eventName: "workflow_dispatch",
			inputs: {
				channel: "test",
				release_target: "r2",
			},
			vars: {
				TENGEN_R2_PREFIX: "desktop/stable",
				TENGEN_UPDATE_URL: "https://releases.example.com/desktop/stable",
			},
		});
		expect(config.channel).toBe("test");
		expect(config.updateUrl).toBe("https://releases.example.com/desktop/test");
		expect(config.r2Prefix).toBe("desktop/test");
	});

	it("marks only explicit stable/test dispatches and matching tags for publication", () => {
		expect(
			resolveDesktopReleaseConfig({
				eventName: "workflow_dispatch",
				inputs: { channel: "stable" },
			}),
		).toMatchObject({ shouldPublish: true });
		expect(
			resolveDesktopReleaseConfig({
				eventName: "workflow_dispatch",
				inputs: { channel: "default" },
			}),
		).toMatchObject({ shouldPublish: false });
		expect(
			resolveDesktopReleaseConfig({
				eventName: "push",
				refType: "branch",
				vars: {},
			}),
		).toMatchObject({ shouldPublish: false });
	});

	it("prefers dedicated test vars over last-segment rewrite", () => {
		const config = resolveDesktopReleaseConfig({
			eventName: "workflow_dispatch",
			inputs: { channel: "test", release_target: "r2" },
			vars: {
				TENGEN_R2_PREFIX: "desktop/stable",
				TENGEN_R2_PREFIX_TEST: "desktop/nightly",
				TENGEN_UPDATE_URL: "https://releases.example.com/desktop/stable",
				TENGEN_UPDATE_URL_TEST: "https://releases.example.com/desktop/nightly",
			},
		});
		expect(config.updateUrl).toBe("https://releases.example.com/desktop/nightly");
		expect(config.r2Prefix).toBe("desktop/nightly");
	});

	it("allows an explicit monotonic test build version only on the test channel", () => {
		const config = resolveDesktopReleaseConfig({
			eventName: "workflow_dispatch",
			inputs: { channel: "test", build_version: "0.5.47", release_target: "r2" },
			vars: {},
		});
		expect(config.buildVersion).toBe("0.5.47");
		expect(toGithubEnv(config)).toContain("TENGEN_DESKTOP_BUILD_VERSION=0.5.47");
		expect(toGithubEnv(config)).toContain("TENGEN_RELEASE_PUBLISH=true");
		expect(toGithubOutput(config)).toContain("build_version=0.5.47");
	});

	it("rejects a test build version on stable or with an invalid version", () => {
		expect(() =>
			resolveDesktopReleaseConfig({
				eventName: "workflow_dispatch",
				inputs: { channel: "stable", build_version: "0.5.47" },
			}),
		).toThrow(/only allowed for the test channel/);
		expect(() =>
			resolveDesktopReleaseConfig({
				eventName: "workflow_dispatch",
				inputs: { channel: "test", build_version: "0.5", release_target: "r2" },
			}),
		).toThrow(/semantic desktop version/);
		expect(() =>
			resolveDesktopReleaseConfig({
				eventName: "workflow_dispatch",
				inputs: { channel: "test", release_target: "github" },
			}),
		).toThrow(/test channel must publish to R2/);
		expect(() =>
			resolveDesktopReleaseConfig({
				eventName: "push",
				vars: {
					TENGEN_RELEASE_CHANNEL: "test",
					TENGEN_RELEASE_TARGET: "r2",
				},
			}),
		).toThrow(/only available through workflow_dispatch/);
	});

	it("publishes to R2 while embedding the GitHub update source", () => {
		const config = resolveDesktopReleaseConfig({
			eventName: "workflow_dispatch",
			inputs: { release_target: "r2" },
			vars: {
				TENGEN_R2_PREFIX: "desktop/stable",
				TENGEN_UPDATE_URL: "https://releases.example.com/desktop/stable",
			},
		});
		expect(config).toMatchObject({
			releaseTarget: "r2",
			updateProvider: "github",
			updateUrl: "https://releases.example.com/desktop/stable",
		});
	});

	it("omits empty optional keys from GITHUB_ENV", () => {
		const env = toGithubEnv(
			resolveDesktopReleaseConfig({
				eventName: "workflow_dispatch",
				inputs: { release_target: "r2" },
				vars: {
					TENGEN_UPDATE_URL: "https://releases.example.com/desktop/stable",
				},
			}),
		);
		expect(env).toContain("TENGEN_UPDATE_PROVIDER=github");
		expect(env).toContain("TENGEN_UPDATE_URL=https://releases.example.com/desktop/stable");
		expect(env).not.toContain("TENGEN_TENANT=");
	});

	it("writes GitHub output lines for the workflow", () => {
		const output = toGithubOutput(
			resolveDesktopReleaseConfig({
				eventName: "workflow_dispatch",
				inputs: { release_target: "github", notes: "rehearsal" },
			}),
		);
		expect(output).toContain("release_target=github");
		expect(output).toContain("notes=rehearsal");
		expect(output).toContain("update_provider=github");
	});
});
