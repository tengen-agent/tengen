import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveClientBuildProfile } from "./client-build-profile.mjs";
import { desktopReleaseMatrix, resolveDesktopPromotePlatforms } from "./desktop-release-targets.mjs";

/**
 * Resolve desktop-release configuration.
 *
 * Precedence for a workflow_dispatch run:
 *   form input (when not empty / not "default") → Environment/repo vars → built-in default
 * Tag / other events ignore form inputs so a production tag cannot be steered by stale UI state.
 *
 * Secrets never belong here. This module only resolves non-secret build and publish settings.
 */

const RELEASE_TARGETS = new Set(["github", "r2"]);
const CHANNELS = new Set(["default", "stable", "test"]);
const FLAGS = new Set(["true", "false"]);
const CHANNEL_SEGMENTS = new Set(["stable", "test", "beta", "prod", "production"]);
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

/**
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeToken(value) {
	if (value == null) return "";
	if (typeof value === "boolean") return value ? "true" : "false";
	return String(value).trim();
}

/**
 * @param {...unknown} values
 * @returns {string}
 */
export function firstExplicit(...values) {
	for (const value of values) {
		const token = normalizeToken(value);
		if (token && token !== "default") return token;
	}
	return "";
}

/**
 * @param {string} value
 * @param {string} nextSegment
 */
export function replaceLastPathSegment(value, nextSegment) {
	const trimmed = normalizeToken(value);
	if (!trimmed) return "";
	try {
		const url = new URL(trimmed);
		const parts = url.pathname.split("/").filter(Boolean);
		if (parts.length === 0) return trimmed;
		const last = parts.at(-1) ?? "";
		if (!CHANNEL_SEGMENTS.has(last.toLowerCase())) return trimmed;
		parts[parts.length - 1] = nextSegment;
		url.pathname = `/${parts.join("/")}`;
		return url.toString().replace(/\/$/, "");
	} catch {
		const parts = trimmed.split("/").filter((part, index) => part.length > 0 || index === 0);
		if (parts.length === 0) return trimmed;
		const last = parts.at(-1) ?? "";
		if (!CHANNEL_SEGMENTS.has(last.toLowerCase())) return trimmed;
		parts[parts.length - 1] = nextSegment;
		return parts.join("/");
	}
}

/**
 * @param {string} flag
 * @param {string} name
 */
function parseFlag(flag, name) {
	if (!flag) return "";
	if (!FLAGS.has(flag)) {
		throw new Error(`${name} must be true, false, or default (received ${JSON.stringify(flag)})`);
	}
	return flag;
}

/**
 * @param {object} request
 * @param {string} [request.eventName]
 * @param {string} [request.refType]
 * @param {Record<string, unknown>} [request.inputs]
 * @param {Record<string, unknown>} [request.vars]
 */
export function resolveDesktopReleaseConfig(request = {}) {
	const eventName = normalizeToken(request.eventName) || "workflow_dispatch";
	const refType = normalizeToken(request.refType);
	const inputs = request.inputs ?? {};
	const vars = request.vars ?? {};
	const acceptInputs = eventName === "workflow_dispatch";

	const pick = (inputKey, varKeys, fallback = "") => {
		const inputValue = acceptInputs ? inputs[inputKey] : "";
		const varValues = (Array.isArray(varKeys) ? varKeys : [varKeys]).map((key) => vars[key]);
		return firstExplicit(inputValue, ...varValues) || fallback;
	};

	const clientBuildProfile = resolveClientBuildProfile(vars.TENGEN_CLIENT_BUILD_PROFILE);
	const input = (key) => (acceptInputs ? firstExplicit(inputs[key]) : "");
	const artifactsOnly = parseFlag(input("artifacts_only"), "artifacts_only") === "true";
	const publishMacosAdhoc = parseFlag(input("publish_macos_adhoc"), "publish_macos_adhoc") === "true";
	if (artifactsOnly && publishMacosAdhoc) {
		throw new Error("artifacts_only and publish_macos_adhoc cannot be combined");
	}
	if (publishMacosAdhoc && clientBuildProfile !== "desktop-only") {
		throw new Error("publish_macos_adhoc requires the desktop-only build profile");
	}
	const manualMode = artifactsOnly || publishMacosAdhoc;
	if (manualMode && input("channel")) {
		throw new Error("artifacts_only and publish_macos_adhoc cannot be combined with an explicit release channel");
	}
	if (publishMacosAdhoc && input("release_target") && input("release_target") !== "github") {
		throw new Error("publish_macos_adhoc publishes only to GitHub");
	}

	const releaseTarget = publishMacosAdhoc ? "github" : pick("release_target", "TENGEN_RELEASE_TARGET", "github");
	if (!RELEASE_TARGETS.has(releaseTarget)) {
		throw new Error(`release_target must be github or r2 (received ${JSON.stringify(releaseTarget)})`);
	}
	const speechInput = parseFlag(pick("speech_input", "TENGEN_SPEECH_INPUT_ENABLED"), "speech_input");

	const channel = manualMode ? "default" : pick("channel", "TENGEN_RELEASE_CHANNEL", "default");
	if (!CHANNELS.has(channel)) {
		throw new Error(`channel must be default, stable, or test (received ${JSON.stringify(channel)})`);
	}
	if (channel === "test" && releaseTarget !== "r2") {
		throw new Error("the test channel must publish to R2");
	}
	if (eventName !== "workflow_dispatch" && channel === "test") {
		throw new Error("the test channel is only available through workflow_dispatch");
	}
	const buildVersion = manualMode ? input("build_version") : pick("build_version", "TENGEN_TEST_BUILD_VERSION");
	if (buildVersion && channel !== "test") {
		throw new Error("build_version is only allowed for the test channel");
	}
	if (buildVersion && !VERSION_PATTERN.test(buildVersion)) {
		throw new Error(`build_version must be a semantic desktop version (received ${JSON.stringify(buildVersion)})`);
	}
	const shouldPublish =
		(eventName === "push" && refType === "tag") ||
		(eventName === "workflow_dispatch" && (channel === "test" || channel === "stable"));

	const marketplaceRepository = pick("marketplace_repository", "TENGEN_OPEN_MARKETPLACE_REPOSITORY");
	const marketplaceRef = pick("marketplace_ref", "TENGEN_OPEN_MARKETPLACE_REF");
	const tenant = pick("tenant", "TENGEN_TENANT");
	const notes = acceptInputs ? normalizeToken(inputs.notes).replaceAll(/\s+/g, " ") : "";

	let updateUrl = pick("update_url", "TENGEN_UPDATE_URL");
	let r2Bucket = pick("r2_bucket", "TENGEN_R2_BUCKET");
	let r2Prefix = pick("r2_prefix", "TENGEN_R2_PREFIX");

	if (channel === "test") {
		updateUrl = firstExplicit(acceptInputs ? inputs.update_url : "", vars.TENGEN_UPDATE_URL_TEST, replaceLastPathSegment(updateUrl, "test"), updateUrl);
		r2Prefix = firstExplicit(acceptInputs ? inputs.r2_prefix : "", vars.TENGEN_R2_PREFIX_TEST, replaceLastPathSegment(r2Prefix, "test"), r2Prefix);
	} else if (channel === "stable") {
		updateUrl = firstExplicit(acceptInputs ? inputs.update_url : "", vars.TENGEN_UPDATE_URL_STABLE, updateUrl);
		r2Prefix = firstExplicit(acceptInputs ? inputs.r2_prefix : "", vars.TENGEN_R2_PREFIX_STABLE, r2Prefix);
	}
	if (releaseTarget === "github") updateUrl = "";

	return {
		buildVersion,
		channel,
		clientBuildProfile,
		marketplaceRepository,
		marketplaceRef,
		notes,
		publishMacosAdhoc,
		r2Bucket: publishMacosAdhoc ? "" : r2Bucket,
		r2Prefix: publishMacosAdhoc ? "" : r2Prefix,
		releaseTarget,
		shouldPublish,
		speechInput,
		tenant,
		// 内置更新源固定为 GitHub Release（ADR-0155：不再有读取 R2 的商业版），
		// 发布目标仍可选 R2，用于让旧客户端升级到内置 GitHub 源的过渡版本。
		updateProvider: "github",
		updateUrl,
	};
}

function githubLines(entries) {
	return entries.map(([key, value]) => {
		if (/[\r\n]/.test(String(value))) throw new Error(`${key} must not contain line breaks`);
		return `${key}=${value}`;
	}).join("\n");
}

/**
 * @param {ReturnType<typeof resolveDesktopReleaseConfig>} config
 */
export function toGithubOutput(config) {
	return githubLines([
		["build_version", config.buildVersion],
		["channel", config.channel],
		["client_build_profile", config.clientBuildProfile],
		["matrix", JSON.stringify(desktopReleaseMatrix(config))],
		["marketplace_repository", config.marketplaceRepository],
		["marketplace_ref", config.marketplaceRef],
		["notes", config.notes],
		["promotion_platforms", resolveDesktopPromotePlatforms(config.clientBuildProfile)],
		["publish_macos_adhoc", config.publishMacosAdhoc],
		["r2_bucket", config.r2Bucket],
		["r2_prefix", config.r2Prefix],
		["release_target", config.releaseTarget],
		["should_publish", config.shouldPublish],
		["speech_input", config.speechInput],
		["tenant", config.tenant],
		["update_provider", config.updateProvider],
		["update_url", config.updateUrl],
	]);
}

/**
 * @param {ReturnType<typeof resolveDesktopReleaseConfig>} config
 */
export function toGithubEnv(config) {
	const entries = [
		["TENGEN_DESKTOP_BUILD_VERSION", config.buildVersion],
		["TENGEN_RELEASE_PUBLISH", config.shouldPublish ? "true" : "false"],
		["TENGEN_OPEN_MARKETPLACE_REPOSITORY", config.marketplaceRepository],
		["TENGEN_OPEN_MARKETPLACE_REF", config.marketplaceRef],
		["TENGEN_TENANT", config.tenant],
		["TENGEN_SPEECH_INPUT_ENABLED", config.speechInput],
		["TENGEN_UPDATE_PROVIDER", config.updateProvider],
		["TENGEN_UPDATE_URL", config.updateUrl],
		["TENGEN_R2_BUCKET", config.r2Bucket],
		["TENGEN_R2_PREFIX", config.r2Prefix],
	];
	return githubLines(entries.filter(([, value]) => value !== ""));
}

/**
 * @param {ReturnType<typeof resolveDesktopReleaseConfig>} config
 */
export function toSummaryMarkdown(config) {
	const rows = [
		["build_version", config.buildVersion || "(package version)"],
		["channel", config.channel],
		["client_build_profile", config.clientBuildProfile],
		["publish_macos_adhoc", String(config.publishMacosAdhoc)],
		["marketplace_repository", config.marketplaceRepository || "(unset)"],
		["marketplace_ref", config.marketplaceRef],
		["tenant", config.tenant || "(unset)"],
		["speech_input", config.speechInput || "(unset)"],
		["release_target", config.releaseTarget],
		["should_publish", config.shouldPublish ? "true" : "false"],
		["update_provider", config.updateProvider],
		["update_url", config.updateUrl || "(unset)"],
		["r2_bucket", config.r2Bucket || "(unset)"],
		["r2_prefix", config.r2Prefix || "(unset)"],
	];
	const body = rows.map(([key, value]) => `| ${key} | \`${value}\` |`).join("\n");
	const notes = config.notes ? `\n\nNotes: ${config.notes}` : "";
	return `### Desktop release config\n\n| Key | Value |\n| --- | --- |\n${body}${notes}\n`;
}

function readRequestFromEnv(env = process.env) {
	return {
		eventName: env.EVENT_NAME,
		refType: env.REF_TYPE,
		inputs: {
			artifacts_only: env.INPUT_ARTIFACTS_ONLY,
			build_version: env.INPUT_BUILD_VERSION,
			channel: env.INPUT_CHANNEL,
			marketplace_repository: env.INPUT_MARKETPLACE_REPOSITORY,
			marketplace_ref: env.INPUT_MARKETPLACE_REF,
			notes: env.INPUT_NOTES,
			publish_macos_adhoc: env.INPUT_PUBLISH_MACOS_ADHOC,
			r2_bucket: env.INPUT_R2_BUCKET,
			r2_prefix: env.INPUT_R2_PREFIX,
			release_target: env.INPUT_RELEASE_TARGET,
			speech_input: env.INPUT_SPEECH_INPUT,
			tenant: env.INPUT_TENANT,
			update_url: env.INPUT_UPDATE_URL,
		},
		vars: {
			TENGEN_CLIENT_BUILD_PROFILE: env.VAR_CLIENT_BUILD_PROFILE,
			TENGEN_TEST_BUILD_VERSION: env.VAR_TEST_BUILD_VERSION,
			TENGEN_OPEN_MARKETPLACE_REPOSITORY: env.VAR_MARKETPLACE_REPOSITORY,
			TENGEN_OPEN_MARKETPLACE_REF: env.VAR_MARKETPLACE_REF,
			TENGEN_R2_BUCKET: env.VAR_R2_BUCKET,
			TENGEN_R2_PREFIX: env.VAR_R2_PREFIX,
			TENGEN_R2_PREFIX_STABLE: env.VAR_R2_PREFIX_STABLE,
			TENGEN_R2_PREFIX_TEST: env.VAR_R2_PREFIX_TEST,
			TENGEN_RELEASE_CHANNEL: env.VAR_RELEASE_CHANNEL,
			TENGEN_RELEASE_TARGET: env.VAR_RELEASE_TARGET,
			TENGEN_SPEECH_INPUT_ENABLED: env.VAR_SPEECH_INPUT,
			TENGEN_TENANT: env.VAR_TENANT,
			TENGEN_UPDATE_URL: env.VAR_UPDATE_URL,
			TENGEN_UPDATE_URL_STABLE: env.VAR_UPDATE_URL_STABLE,
			TENGEN_UPDATE_URL_TEST: env.VAR_UPDATE_URL_TEST,
		},
	};
}

function readConfigFromOutputs(env = process.env) {
	return {
		buildVersion: normalizeToken(env.OUTPUT_BUILD_VERSION),
		channel: normalizeToken(env.OUTPUT_CHANNEL) || "default",
		clientBuildProfile: resolveClientBuildProfile(env.OUTPUT_CLIENT_BUILD_PROFILE),
		marketplaceRepository: normalizeToken(env.OUTPUT_MARKETPLACE_REPOSITORY),
		marketplaceRef: normalizeToken(env.OUTPUT_MARKETPLACE_REF),
		notes: normalizeToken(env.OUTPUT_NOTES),
		publishMacosAdhoc: normalizeToken(env.OUTPUT_PUBLISH_MACOS_ADHOC) === "true",
		r2Bucket: normalizeToken(env.OUTPUT_R2_BUCKET),
		r2Prefix: normalizeToken(env.OUTPUT_R2_PREFIX),
		releaseTarget: normalizeToken(env.OUTPUT_RELEASE_TARGET) || "github",
		shouldPublish: normalizeToken(env.OUTPUT_SHOULD_PUBLISH) === "true",
		speechInput: normalizeToken(env.OUTPUT_SPEECH_INPUT),
		tenant: normalizeToken(env.OUTPUT_TENANT),
		updateProvider: normalizeToken(env.OUTPUT_UPDATE_PROVIDER),
		updateUrl: normalizeToken(env.OUTPUT_UPDATE_URL),
	};
}

function main(argv = process.argv.slice(2), env = process.env, io = console) {
	const exportEnv = argv.includes("--export-env");
	const githubOutput = argv.includes("--github-output");
	const fromOutputs = argv.includes("--from-outputs");
	const summary = argv.includes("--summary");
	const config = fromOutputs ? readConfigFromOutputs(env) : resolveDesktopReleaseConfig(readRequestFromEnv(env));

	if (argv.includes("--promotion-output")) {
		io.log(githubLines([
			["channel", config.channel],
			["platforms", resolveDesktopPromotePlatforms(config.clientBuildProfile, env.INPUT_PROMOTE_PLATFORMS)],
		]));
		return;
	}
	if (exportEnv) {
		const text = toGithubEnv(config);
		if (text) io.log(text);
		return;
	}
	if (githubOutput) {
		io.log(toGithubOutput(config));
		return;
	}
	if (summary) {
		io.log(toSummaryMarkdown(config));
		return;
	}
	io.log(JSON.stringify(config, null, 2));
}

function isExecutedDirectly() {
	const invoked = process.argv[1];
	if (!invoked) return false;
	return fileURLToPath(import.meta.url).toLowerCase() === resolve(invoked).toLowerCase();
}

if (isExecutedDirectly()) {
	try {
		main();
	} catch (error) {
		console.error(error instanceof Error ? error.message : error);
		process.exitCode = 1;
	}
}
