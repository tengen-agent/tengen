import { describe, expect, it } from "vitest";
import { parseTengenNpmPluginPackage } from "../src/npm-package.js";

const validPackage = {
	name: "@example/tengen-plugin-demo",
	version: "1.2.3",
	tengen: {
		schemaVersion: 1,
		type: "desktop-plugin",
		pluginId: "demo",
		archive: "release/tengen-plugin.tengenpkg",
	},
};

describe("parseTengenNpmPluginPackage", () => {
	it("parses a valid npm plugin distribution envelope", () => {
		expect(parseTengenNpmPluginPackage(validPackage)).toEqual(validPackage);
	});

	it("rejects archive paths that escape the npm package", () => {
		expect(() =>
			parseTengenNpmPluginPackage({
				...validPackage,
				tengen: { ...validPackage.tengen, archive: "../plugin.zip" },
			}),
		).toThrow("npm archive");
	});

	it("rejects unsupported metadata versions and extra fields", () => {
		expect(() =>
			parseTengenNpmPluginPackage({
				...validPackage,
				tengen: { ...validPackage.tengen, schemaVersion: 2 },
			}),
		).toThrow("schema version 1");
		expect(() =>
			parseTengenNpmPluginPackage({
				...validPackage,
				tengen: { ...validPackage.tengen, unexpected: true },
			}),
		).toThrow("schema version 1");
	});
});
