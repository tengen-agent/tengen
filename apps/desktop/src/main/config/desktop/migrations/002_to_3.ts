import type { VersionedConfigMigration } from "@tengen/toolkit/versioned-config";
import { chromiumHttp3Enabled } from "../preferences.js";

export const migrateDesktopConfigV2ToV3: VersionedConfigMigration = {
	fromVersion: 2,
	toVersion: 3,
	migrate(config) {
		const { modelHttp3: _legacy, ...rest } = config;
		return { ...rest, chromiumHttp3: chromiumHttp3Enabled(config) };
	},
};
