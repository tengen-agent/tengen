import { describe, expect, it } from "vitest";
import { findDurablePackageBoundaryViolations } from "./check-package-boundaries.mjs";

const findPackageBoundaryViolations = findDurablePackageBoundaryViolations;

describe("platform Runtime package boundary", () => {
	it.each([
		["runtime-pi-durable", "@tengen/desktop/config"],
		["runtime-pi-durable", "electron"],
		["runtime-core", "@tengen/runtime-pi-durable"],
		["plugins/plugin-sdk", "@earendil-works/pi-durable/storage/sqlite"],
	])("keeps %s independent of %s", (pkg, specifier) => {
		const path = `packages/${pkg}/src/interface.ts`;
		expect(findPackageBoundaryViolations(path, `import "${specifier}";`)).toHaveLength(1);
	});

	it("rejects Node imports and globals in runtime-core", () => {
		const importFindings = findPackageBoundaryViolations(
			"packages/runtime-core/src/runtime-host/file-store.ts",
			'import { readFile } from "node:fs/promises";',
		);
		const globalFindings = findPackageBoundaryViolations(
			"packages/runtime-core/src/kernel/bytes.ts",
			'export const size = Buffer.byteLength("value");',
		);

		expect(importFindings).toContainEqual(expect.stringContaining("runtime-core must use host ports"));
		expect(globalFindings).toContainEqual(expect.stringContaining("runtime-core must not depend on platform global"));
	});

	it("allows runtime-core to use platform-neutral Web APIs", () => {
		expect(
			findPackageBoundaryViolations(
				"packages/runtime-core/src/id-generator.ts",
				"export const id = globalThis.crypto.randomUUID();",
			),
		).toEqual([]);
	});

	it("allows runtime-desktop to consume stable product and protocol packages", () => {
		const findings = findPackageBoundaryViolations(
			"packages/runtime-desktop/src/composition.ts",
			[
				'import { createCodingAgentRuntimeComposition } from "@tengen/coding-agent/composition";',
				'import { RuntimeHost } from "@tengen/runtime-core";',
			].join("\n"),
		);

		expect(findings).toEqual([]);
	});

	it("rejects a runtime-desktop back edge into desktop-app", () => {
		const findings = findPackageBoundaryViolations(
			"packages/runtime-desktop/src/composition.ts",
			'import { getDesktopConfig } from "@tengen/desktop/config";',
		);

		expect(findings).toContain(
			"packages/runtime-desktop/src/composition.ts: libs/plugins must not import app package (@tengen/desktop)",
		);
	});

	it("rejects Desktop Renderer value imports from Node-backed @tengen/ssh-transport root entry", () => {
		expect(
			findPackageBoundaryViolations(
				"apps/desktop/src/renderer/domains/abilities/components/AbilitiesManagePage.tsx",
				'import { isSshProjectUri } from "@tengen/ssh-transport";',
			),
		).toContainEqual(
			expect.stringContaining("desktop renderer must not value-import Node-backed root entry @tengen/ssh-transport"),
		);
		expect(
			findPackageBoundaryViolations(
				"apps/desktop/src/renderer/domains/abilities/components/AbilitiesManagePage.tsx",
				'import { isSshProjectUri } from "@tengen/ssh-transport/project-uri";',
			),
		).toEqual([]);
		expect(
			findPackageBoundaryViolations(
				"apps/desktop/src/renderer/shared/hooks/useSshHost.ts",
				'import type { SshHost } from "@tengen/ssh-transport";',
			),
		).toEqual([]);
	});
});
