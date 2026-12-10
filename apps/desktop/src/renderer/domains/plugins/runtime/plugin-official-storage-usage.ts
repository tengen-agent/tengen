import type { PluginOfficialApi } from "@tengen-agent/plugin-sdk";

export function createOfficialStorageUsageApi(
	assertOfficial: () => void,
	capabilitySessionId: string,
): PluginOfficialApi["storageUsage"] {
	const storageUsage = window.tengen.plugins.internalCapabilities.storageUsage;
	return {
		scan: async () => {
			assertOfficial();
			return storageUsage.scan(capabilitySessionId);
		},
		getLastScan: async () => {
			assertOfficial();
			return storageUsage.getLastScan(capabilitySessionId);
		},
		clean: async (ids) => {
			assertOfficial();
			return storageUsage.clean(capabilitySessionId, ids);
		},
	};
}
