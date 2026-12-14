export function resolveMacReleaseTargets(adhoc = false) {
	return adhoc ? ["dmg"] : ["dmg", "zip"];
}

export function resolveMacPackagingConfig(macSigning, updateConfig, repairHelperPath) {
	const adhoc = macSigning.mode === "adhoc";
	const includeRepairHelper = macSigning.mode === "unsigned";
	return {
		includeRepairHelper,
		// null also disables electron-builder's automatic CI/repository provider detection.
		publish: adhoc ? null : [updateConfig],
		mac: {
			minimumSystemVersion: "13.0.0",
			target: resolveMacReleaseTargets(adhoc),
			...(macSigning.mode === "developer-id"
				? {
						hardenedRuntime: true,
						gatekeeperAssess: false,
						entitlements: "build/entitlements.mac.plist",
						entitlementsInherit: "build/entitlements.mac.inherit.plist",
						notarize: macSigning.notarize,
					}
				: { identity: adhoc ? "-" : null, notarize: false, hardenedRuntime: false }),
		},
		dmg: {
			// The DMG target builds its blockmap even when publishing is disabled.
			...(adhoc ? { writeUpdateInfo: false } : {}),
			contents: includeRepairHelper
				? [
						{ x: 100, y: 200, type: "file" },
						{ x: 330, y: 200, type: "link", path: "/Applications" },
						{ x: 560, y: 200, type: "file", path: repairHelperPath },
					]
				: [
						{ x: 180, y: 200, type: "file" },
						{ x: 480, y: 200, type: "link", path: "/Applications" },
					],
		},
	};
}
