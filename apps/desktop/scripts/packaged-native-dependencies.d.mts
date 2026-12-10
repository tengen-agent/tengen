export interface PackagedNativeDependencies {
	required: string[];
	optional: string[];
	asarUnpack: string[];
}

export const ON_DEMAND_NATIVE_DEPENDENCIES: readonly string[];

export function resolvePackagedNativeDependencies(platformFamilies: Set<string>): PackagedNativeDependencies;

export function resolveMainBundleExternals(): string[];
