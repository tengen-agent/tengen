import { resolveMacSigningConfig } from "./mac-signing-config.mjs";
import { resolveSpeechInputBuildConfig } from "./speech-input-build-config.js";
import { resolveSystemPluginSelection } from "./stage-system-plugins.mjs";
import { resolveUpdatePublishConfig } from "./resolve-update-publish-config.mjs";

export const OPEN_SOURCE_BUILD_DEFAULTS = Object.freeze({
	TENGEN_BUILD_ENV: "opensource",
	TENGEN_UPDATE_PROVIDER: "github",
	TENGEN_UPDATE_GITHUB_OWNER: "tengen-agent",
	TENGEN_UPDATE_GITHUB_REPO: "tengen",
});

const SUPPORTED_PLATFORM_TAGS = new Set([
	"darwin-arm64",
	"darwin-x64",
	"linux-arm64",
	"linux-x64",
	"win32-arm64",
	"win32-x64",
]);
const OPTIONAL_BOOLEAN_KEYS = ["TENGEN_MAIN_SOURCEMAP", "TENGEN_SHOW_UI_THEME"];
const OPTIONAL_ZERO_ONE_KEYS = ["TENGEN_REQUIRE_MAC_SIGNATURE"];
const REMOVED_INTEGRATION_KEYS = [
	"TENGEN_POSTHOG_KEY",
	"TENGEN_POSTHOG_HOST",
	"TENGEN_POSTHOG_REPLAY_ENABLED",
	"TENGEN_POSTHOG_REPLAY_SAMPLE_RATE",
	"TENGEN_SENTRY_DSN",
	"TENGEN_SENTRY_RELEASE",
	"TENGEN_SENTRY_TRACES_SAMPLE_RATE",
	"TENGEN_SENTRY_AUTH_TOKEN",
	"TENGEN_SENTRY_ORG",
	"TENGEN_SENTRY_PROJECT",
	"TENGEN_SENTRY_URL",
	"TENGEN_TELEMETRY_ENVIRONMENT",
];
const MARKETPLACE_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
const GITHUB_COORDINATE_PATTERN = /^[A-Za-z0-9_.-]+$/;

function readValue(env, key) {
	const value = env[key];
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function validateExactFlag(env, key, allowed, errors, { required = false } = {}) {
	const value = readValue(env, key);
	if (value === undefined) {
		if (required) errors.push(`${key} must be explicitly set to ${allowed.join(" or ")}`);
		return undefined;
	}
	if (!allowed.includes(value)) {
		errors.push(`${key} must be ${allowed.map((item) => JSON.stringify(item)).join(" or ")}`);
		return undefined;
	}
	return value;
}

function validateHttpUrl(
	env,
	key,
	errors,
	{ required = false, httpsOnly = false } = {},
) {
	const value = readValue(env, key);
	if (value === undefined) {
		if (required) errors.push(`${key} is required`);
		return undefined;
	}
	try {
		const url = new URL(value);
		if ((httpsOnly && url.protocol !== "https:") || (!httpsOnly && !["http:", "https:"].includes(url.protocol))) {
			errors.push(`${key} must use ${httpsOnly ? "https" : "http or https"}`);
		}
		if (url.username || url.password) {
			errors.push(`${key} must not contain credentials`);
		}
		return url;
	} catch {
		errors.push(`${key} must be a valid URL`);
		return undefined;
	}
}

function validateMarketplaceRepository(env, errors) {
	const repository = readValue(env, "TENGEN_OPEN_MARKETPLACE_REPOSITORY");
	if (repository && !/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.test(repository)) {
		try {
			const url = new URL(repository.replace(/\.git$/i, "").replace(/\/$/, ""));
			const segments = url.pathname.split("/").filter(Boolean);
			if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "github.com" || segments.length !== 2) {
				errors.push(
					"TENGEN_OPEN_MARKETPLACE_REPOSITORY must be a GitHub owner/repo or https://github.com/owner/repo",
				);
			}
		} catch {
			errors.push(
				"TENGEN_OPEN_MARKETPLACE_REPOSITORY must be a GitHub owner/repo or https://github.com/owner/repo",
			);
		}
	}

	const ref = readValue(env, "TENGEN_OPEN_MARKETPLACE_REF");
	if (ref && (!MARKETPLACE_REF_PATTERN.test(ref) || ref.includes("..") || ref.startsWith("/") || ref.endsWith("/"))) {
		errors.push("TENGEN_OPEN_MARKETPLACE_REF is invalid");
	}
	if (readValue(env, "TENGEN_OPEN_MARKETPLACE_ARCHIVE_URL")) {
		validateHttpUrl(env, "TENGEN_OPEN_MARKETPLACE_ARCHIVE_URL", errors, { httpsOnly: true });
	}
}

function parsePlatformList(env, key, errors) {
	const raw = readValue(env, key);
	if (!raw) return undefined;
	const values = raw.split(",").map((value) => value.trim()).filter(Boolean);
	if (values.length === 0) {
		errors.push(`${key} must contain at least one platform tag`);
		return [];
	}
	if (key === "TENGEN_VENDOR_PLATFORM" && values.length !== 1) {
		errors.push("TENGEN_VENDOR_PLATFORM must contain exactly one platform tag");
	}
	for (const value of new Set(values)) {
		if (!SUPPORTED_PLATFORM_TAGS.has(value)) {
			errors.push(`${key} contains unsupported platform ${JSON.stringify(value)}`);
		}
	}
	if (new Set(values).size !== values.length) errors.push(`${key} contains duplicate platform tags`);
	return values;
}

function resolveTargetPlatformTags(env, platform, arch, errors) {
	const vendor = parsePlatformList(env, "TENGEN_VENDOR_PLATFORM", errors);
	const cli = parsePlatformList(env, "TENGEN_CLI_TARGET_PLATFORMS", errors);
	const gateway = parsePlatformList(env, "TENGEN_IM_GATEWAY_TARGET_PLATFORMS", errors);
	const effective = gateway ?? cli ?? vendor ?? [`${platform}-${arch}`];
	for (const value of effective) {
		if (!SUPPORTED_PLATFORM_TAGS.has(value)) {
			errors.push(`build host resolves to unsupported platform ${JSON.stringify(value)}`);
		}
	}
	if (vendor) {
		const target = vendor[0];
		if (target && cli && !cli.includes(target)) errors.push("TENGEN_CLI_TARGET_PLATFORMS must include TENGEN_VENDOR_PLATFORM");
		if (target && gateway && !gateway.includes(target)) {
			errors.push("TENGEN_IM_GATEWAY_TARGET_PLATFORMS must include TENGEN_VENDOR_PLATFORM");
		}
	}
	return effective;
}

function validateUpdateConfiguration(updateConfig, productionUrls, errors) {
	if (!updateConfig) return;
	if (updateConfig.provider === "generic") {
		const url = new URL(updateConfig.url);
		if (productionUrls && url.protocol !== "https:") {
			errors.push("TENGEN_UPDATE_URL must use https for a production build");
		}
		if (url.username || url.password) errors.push("TENGEN_UPDATE_URL must not contain credentials");
		if (url.search || url.hash) errors.push("TENGEN_UPDATE_URL must not contain a query or fragment");
		return;
	}
	if (!GITHUB_COORDINATE_PATTERN.test(updateConfig.owner)) {
		errors.push("TENGEN_UPDATE_GITHUB_OWNER must be a valid GitHub owner");
	}
	if (!GITHUB_COORDINATE_PATTERN.test(updateConfig.repo)) {
		errors.push("TENGEN_UPDATE_GITHUB_REPO must be a valid GitHub repository name");
	}
}

// PostHog / Sentry 接入已移除：残留配置直接报错，避免误以为仍会生效。
function validateRemovedIntegrations(env, errors) {
	for (const key of REMOVED_INTEGRATION_KEYS) {
		if (readValue(env, key)) errors.push(`${key} is no longer supported: the PostHog/Sentry integration was removed`);
	}
}

export function createOpenSourceBuildEnvironment(env = process.env) {
	const next = { ...env, ...OPEN_SOURCE_BUILD_DEFAULTS };
	next.TENGEN_SERVER_URL = "";
	next.TENGEN_SITE_URL = "";
	for (const key of [
		"TENGEN_OPEN_MARKETPLACE_REPOSITORY",
		"TENGEN_OPEN_MARKETPLACE_REF",
		"TENGEN_UPDATE_GITHUB_OWNER",
		"TENGEN_UPDATE_GITHUB_REPO",
	]) {
		const configured = readValue(env, key);
		if (configured) next[key] = configured;
	}
	return next;
}

export function validateDesktopBuildEnvironment({
	env = process.env,
	mode = env.TENGEN_BUILD_ENV?.trim() || "production",
	platform = process.platform,
	arch = process.arch,
} = {}) {
	const errors = [];
	for (const key of OPTIONAL_BOOLEAN_KEYS) validateExactFlag(env, key, ["true", "false"], errors);
	for (const key of OPTIONAL_ZERO_ONE_KEYS) validateExactFlag(env, key, ["0", "1"], errors);

	const platformTags = resolveTargetPlatformTags(env, platform, arch, errors);
	try {
		resolveSpeechInputBuildConfig({ env, platform, arch, platformTags });
	} catch (error) {
		errors.push(error instanceof Error ? error.message : String(error));
	}

	let updateConfig;
	try {
		updateConfig = resolveUpdatePublishConfig(env);
	} catch (error) {
		errors.push(error instanceof Error ? error.message : String(error));
	}

	let pluginSelection;
	try {
		pluginSelection = resolveSystemPluginSelection(env.TENGEN_TENANT, "production");
	} catch (error) {
		errors.push(error instanceof Error ? error.message : String(error));
	}

	const productionUrls = mode === "production";
	validateUpdateConfiguration(updateConfig, productionUrls, errors);
	// tengen-serv 已下线（ADR-0156）：构建环境不再接受服务端地址，避免留下无效配置。
	if (readValue(env, "TENGEN_SERVER_URL")) {
		errors.push("TENGEN_SERVER_URL is no longer supported: tengen-serv was removed");
	}
	if (readValue(env, "TENGEN_SITE_URL")) {
		errors.push("TENGEN_SITE_URL is no longer supported: tengen-serv was removed");
	}
	validateMarketplaceRepository(env, errors);

	validateRemovedIntegrations(env, errors);
	let macSigning;
	try {
		macSigning = resolveMacSigningConfig(env);
		if (macSigning.mode === "adhoc" && (platform !== "darwin" || platformTags.length !== 1 || !platformTags[0].startsWith("darwin-"))) {
			errors.push("TENGEN_MAC_SIGNING_MODE=adhoc requires a macOS host and a single macOS target");
		}
		if (
			readValue(env, "TENGEN_REQUIRE_MAC_SIGNATURE") === "1" &&
			(macSigning.mode === "adhoc" || platformTags.some((tag) => tag.startsWith("darwin-"))) &&
			(macSigning.mode !== "developer-id" || !macSigning.notarize)
		) {
			errors.push("TENGEN_REQUIRE_MAC_SIGNATURE=1 requires macOS signing and notarization");
		}
	} catch (error) {
		errors.push(error instanceof Error ? error.message : String(error));
	}

	if (errors.length > 0) {
		throw new Error(`[desktop-build-env] invalid build environment:\n${errors.map((item) => `- ${item}`).join("\n")}`);
	}

	return {
		mode,
		platformTags,
		pluginSelection,
		updateConfig,
		macSigning,
	};
}
