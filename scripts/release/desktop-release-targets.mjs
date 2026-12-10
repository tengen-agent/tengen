import { resolveClientBuildProfile } from "./client-build-profile.mjs";

// Native dependencies and bundled runtimes use the runner's architecture.
const WINDOWS = [
	{ platform: "windows", runner: "windows-latest", command: "dist:win", macArch: "", winArch: "x64" },
	{ platform: "windows-arm64", runner: "windows-11-arm", command: "dist:win:arm64", macArch: "", winArch: "arm64" },
];
const MAC = [
	{ platform: "macos-arm64", runner: "macos-26", command: "dist:mac:arm64", macArch: "arm64", winArch: "" },
	{ platform: "macos-x64", runner: "macos-26-intel", command: "dist:mac:x64", macArch: "x64", winArch: "" },
];
const LINUX = { platform: "linux", runner: "ubuntu-latest", command: "dist:linux", macArch: "", winArch: "" };
const PROMOTION_PLATFORMS = ["windows", "mac", "linux"];

export function desktopReleaseMatrix({
	clientBuildProfile,
	shouldPublish,
	channel = "default",
	publishMacosAdhoc = false,
}) {
	const full = clientBuildProfile === "full";
	const includeMac = full || !shouldPublish || channel !== "test";
	const mac = includeMac ? MAC : [];
	const targets = publishMacosAdhoc ? MAC : [...WINDOWS, ...mac, ...(full ? [LINUX] : [])];
	return {
		include: targets.map((entry) => ({
			...entry,
			macSigningMode: !full && entry.macArch ? "adhoc" : "",
		})),
	};
}

export function resolveDesktopPromotePlatforms(clientBuildProfile, requested = "") {
	const full = resolveClientBuildProfile(clientBuildProfile) === "full";
	const allowed = full ? PROMOTION_PLATFORMS : ["windows"];
	const platforms = requested.trim()
		? [...new Set(requested.split(",").map((platform) => platform.trim().toLowerCase()).filter(Boolean))]
		: allowed;
	if (platforms.length === 0 || platforms.some((platform) => !allowed.includes(platform))) {
		throw new Error(`Promotion requires a platform list drawn from ${allowed.join(", ")} in the current build profile.`);
	}
	return platforms.join(",");
}
