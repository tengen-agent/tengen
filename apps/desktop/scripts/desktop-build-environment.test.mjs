import assert from "node:assert/strict";
import test from "node:test";
import {
	createOpenSourceBuildEnvironment,
	validateDesktopBuildEnvironment,
} from "./desktop-build-environment.mjs";
import { resolveMacSigningConfig } from "./mac-signing-config.mjs";

const windowsEnv = {
	TENGEN_UPDATE_PROVIDER: "generic",
	TENGEN_VENDOR_PLATFORM: "win32-x64",
};

const openSourceEnv = createOpenSourceBuildEnvironment({
	TENGEN_VENDOR_PLATFORM: "linux-x64",
});

test("accepts a Windows build with a generic updater", () => {
	const config = validateDesktopBuildEnvironment({ env: windowsEnv, platform: "win32", arch: "x64" });
	assert.equal(config.updateConfig.provider, "generic");
	assert.deepEqual(config.platformTags, ["win32-x64"]);
});

test("creates deterministic open-source defaults while preserving fork coordinates", () => {
	const env = createOpenSourceBuildEnvironment({
		TENGEN_SERVER_URL: "https://commercial.example.com",
		TENGEN_UPDATE_GITHUB_OWNER: "example",
		TENGEN_UPDATE_GITHUB_REPO: "example-desktop",
		TENGEN_OPEN_MARKETPLACE_REPOSITORY: "example/marketplace",
	});
	assert.equal(env.TENGEN_CLOUD_ENABLED, undefined);
	assert.equal(env.TENGEN_SERVER_URL, "");
	assert.equal(env.TENGEN_UPDATE_PROVIDER, "github");
	assert.equal(env.TENGEN_UPDATE_GITHUB_OWNER, "example");
	assert.equal(env.TENGEN_OPEN_MARKETPLACE_REPOSITORY, "example/marketplace");
});

test("accepts an open-source Linux build", () => {
	const config = validateDesktopBuildEnvironment({ env: openSourceEnv, platform: "linux", arch: "x64" });
	assert.equal(config.updateConfig.provider, "github");
	assert.deepEqual(config.platformTags, ["linux-x64"]);
});

test("does not supply a hard-coded marketplace in open-source build environments", () => {
	assert.equal(createOpenSourceBuildEnvironment({}).TENGEN_OPEN_MARKETPLACE_REPOSITORY, undefined);
	assert.equal(createOpenSourceBuildEnvironment({ TENGEN_OPEN_MARKETPLACE_REPOSITORY: "" }).TENGEN_OPEN_MARKETPLACE_REPOSITORY, "");
});

test("validates GitHub source overrides", () => {
	for (const env of [windowsEnv, openSourceEnv]) {
		assert.doesNotThrow(() => validateDesktopBuildEnvironment({ env: { ...env, TENGEN_OPEN_MARKETPLACE_REPOSITORY: "example/catalog" } }));
		assert.throws(() => validateDesktopBuildEnvironment({ env: { ...env, TENGEN_OPEN_MARKETPLACE_REPOSITORY: "https://invalid.example/catalog" } }), /TENGEN_OPEN_MARKETPLACE_REPOSITORY/);
		assert.doesNotThrow(() => validateDesktopBuildEnvironment({ env: { ...env, TENGEN_OPEN_MARKETPLACE_REPOSITORY: "" } }));
	}
});

test("rejects removed server urls and reports all independent problems", () => {
	assert.throws(
		() =>
			validateDesktopBuildEnvironment({
				env: {
					TENGEN_SERVER_URL: "https://api.example.com/api/v1",
					TENGEN_SHOW_UI_THEME: "yes",
					TENGEN_VENDOR_PLATFORM: "win32-ia32",
				},
			}),
		(error) => {
			assert.match(error.message, /TENGEN_SERVER_URL is no longer supported/);
			assert.match(error.message, /TENGEN_SHOW_UI_THEME/);
			assert.match(error.message, /win32-ia32/);
			return true;
		},
	);
});

test("rejects server urls in any build", () => {
	for (const env of [windowsEnv, openSourceEnv]) {
		assert.throws(
			() => validateDesktopBuildEnvironment({ env: { ...env, TENGEN_SERVER_URL: "https://api.example.com" } }),
			/TENGEN_SERVER_URL is no longer supported/,
		);
		assert.throws(
			() => validateDesktopBuildEnvironment({ env: { ...env, TENGEN_SITE_URL: "https://www.example.com" } }),
			/TENGEN_SITE_URL is no longer supported/,
		);
	}
});

test("requires a secure production updater and valid GitHub coordinates", () => {
	assert.throws(
		() =>
			validateDesktopBuildEnvironment({
				env: { ...windowsEnv, TENGEN_UPDATE_URL: "http://releases.example.com/desktop/stable" },
			}),
		/TENGEN_UPDATE_URL must use https/,
	);
	assert.throws(
		() =>
			validateDesktopBuildEnvironment({
				env: { ...openSourceEnv, TENGEN_UPDATE_GITHUB_OWNER: "invalid/owner" },
			}),
		/TENGEN_UPDATE_GITHUB_OWNER/,
	);
});

test("rejects partial macOS signing credentials and supports signed local iteration", () => {
	assert.throws(() => resolveMacSigningConfig({ CSC_NAME: "Developer ID" }), /APPLE_TEAM_ID/);
	assert.deepEqual(
		resolveMacSigningConfig({
			CSC_NAME: "Developer ID",
			APPLE_TEAM_ID: "TEAM123",
			TENGEN_SKIP_NOTARIZE: "1",
		}),
		{ mode: "developer-id", notarize: false, teamId: "TEAM123" },
	);
});

test("requires notarization when macOS signature verification is mandatory", () => {
	assert.throws(
		() =>
			validateDesktopBuildEnvironment({
				env: {
					...openSourceEnv,
					TENGEN_VENDOR_PLATFORM: "darwin-arm64",
					CSC_NAME: "Developer ID",
					APPLE_TEAM_ID: "TEAM123",
					TENGEN_SKIP_NOTARIZE: "1",
					TENGEN_REQUIRE_MAC_SIGNATURE: "1",
				},
				platform: "darwin",
				arch: "arm64",
			}),
		/requires macOS signing and notarization/,
	);
});

test("allows fork builds to opt into macOS ad-hoc signing without Apple credentials", () => {
	const env = createOpenSourceBuildEnvironment({
		TENGEN_MAC_SIGNING_MODE: "adhoc",
		TENGEN_UPDATE_GITHUB_OWNER: "example",
		TENGEN_UPDATE_GITHUB_REPO: "example-desktop",
	});
	const config = validateDesktopBuildEnvironment({ env, platform: "darwin", arch: "arm64" });
	assert.deepEqual(config.macSigning, { mode: "adhoc", notarize: false });
	assert.deepEqual(config.platformTags, ["darwin-arm64"]);
	assert.equal(config.updateConfig.owner, "example");
	assert.equal(config.updateConfig.repo, "example-desktop");

	assert.throws(
		() => validateDesktopBuildEnvironment({ env: { ...env, TENGEN_REQUIRE_MAC_SIGNATURE: "1" }, platform: "darwin", arch: "arm64" }),
		/requires macOS signing and notarization/,
	);
	assert.throws(
		() => validateDesktopBuildEnvironment({ env, platform: "linux", arch: "x64" }),
		/requires a macOS host and a single macOS target/,
	);
});

test("rejects ambiguous ad-hoc signing requests without printing credential values", () => {
	const env = { TENGEN_MAC_SIGNING_MODE: "adhoc" };
	assert.throws(() => resolveMacSigningConfig({ ...env, APPLE_API_KEY: "do-not-print" }), (error) => {
		assert.match(error.message, /conflicts with macOS signing credentials/);
		assert.doesNotMatch(error.message, /do-not-print/);
		return true;
	});
	assert.throws(() => resolveMacSigningConfig({ ...env, TENGEN_SKIP_NOTARIZE: "1" }), /requires macOS signing credentials/);
	assert.throws(() => resolveMacSigningConfig({ TENGEN_MAC_SIGNING_MODE: "unknown" }), /must be "adhoc" or unset/);
});

test("retains notarized Developer ID builds for formal macOS releases", () => {
	const config = validateDesktopBuildEnvironment({
		env: createOpenSourceBuildEnvironment({
			CSC_NAME: "Developer ID",
			APPLE_TEAM_ID: "TEAM123",
			APPLE_API_KEY: "mock-key-file",
			APPLE_API_KEY_ID: "mock-key-id",
			APPLE_API_ISSUER: "mock-issuer",
			TENGEN_REQUIRE_MAC_SIGNATURE: "1",
		}),
		platform: "darwin",
		arch: "x64",
	});
	assert.deepEqual(config.macSigning, { mode: "developer-id", notarize: true, teamId: "TEAM123" });
	assert.deepEqual(resolveMacSigningConfig({}), { mode: "unsigned", notarize: false });
});

test("rejects removed PostHog and Sentry settings without exposing values", () => {
	for (const key of ["TENGEN_POSTHOG_KEY", "TENGEN_SENTRY_DSN", "TENGEN_SENTRY_AUTH_TOKEN"]) {
		assert.throws(
			() => validateDesktopBuildEnvironment({ env: { ...windowsEnv, [key]: "do-not-print" } }),
			(error) => {
				assert.match(error.message, new RegExp(`${key} is no longer supported`));
				assert.doesNotMatch(error.message, /do-not-print/);
				return true;
			},
		);
	}
});
