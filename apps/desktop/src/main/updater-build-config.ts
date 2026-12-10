export type UpdaterMode = "in-app" | "external" | "development" | "manual";

export function resolveUpdaterMode({
	isPackaged,
	platform,
	macSigningMode,
	isUpdaterActive,
	hasUpdateSource = true,
}: {
	isPackaged: boolean;
	platform: NodeJS.Platform;
	macSigningMode: string | undefined;
	isUpdaterActive: () => boolean;
	hasUpdateSource?: boolean;
}): UpdaterMode {
	if (!isPackaged) return "development";
	if (platform === "darwin" && macSigningMode === "adhoc") return "manual";
	return isUpdaterActive() && hasUpdateSource ? "in-app" : "external";
}

function releasePageSegment(value: string | undefined, fallback: string): string {
	const segment = value?.trim();
	return segment && /^[A-Za-z0-9_.-]+$/.test(segment) && segment !== "." && segment !== ".." ? segment : fallback;
}

/** The browser destination is independent from the installer's feed provider. */
export function resolveReleasePageUrl(owner?: string, repo?: string): string {
	return `https://github.com/${releasePageSegment(owner, "tengen-agent")}/${releasePageSegment(repo, "tengen")}/releases`;
}
