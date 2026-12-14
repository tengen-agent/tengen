import { describe, expect, it } from "vitest";
import {
	findDefaultPackageScriptViolations,
	findDesktopPackagingContractViolations,
	findPreparePackSourceViolations,
	usesUnsupportedDesktopBundleAlias,
} from "./verify-packaging-contract.mjs";

const compliantPreparePack = [
	'import { DESKTOP_BUILD_OUTPUTS } from "./desktop-packaging-layout.mjs";',
	"const extraResources = resolveExtraResources();",
	"assertDefaultPackageExtraResources(extraResources);",
	'const builderConfig = { afterPack: join(projectRoot, "scripts", "after-pack.mjs") };',
].join("\n");

describe("Desktop packaging contract", () => {
	it("passes the repository packaging layout", () => {
		expect(findDesktopPackagingContractViolations()).toEqual([]);
	});

	it("rejects TypeScript-only aliases from main and preload bundle sources", () => {
		expect(usesUnsupportedDesktopBundleAlias('import { value } from "@/shared/example.js";')).toBe(true);
		expect(usesUnsupportedDesktopBundleAlias('const value = await import("@/shared/example.js");')).toBe(true);
		expect(usesUnsupportedDesktopBundleAlias('import { value } from "../../shared/example.js";')).toBe(false);
	});

	it("rejects default build and package scripts that prepare speech models or vendor runtimes", () => {
		const scripts = {
			build: "pnpm run build:main",
			"build:main": "vp build",
			"prepare:desktop-pack": "pnpm run build:pack && pnpm run prepare:pack",
			"build:pack": "pnpm run prepare:speech-models && pnpm run build",
			"prepare:pack": "node scripts/prepare-pack.js",
			"prepare:speech-models": "node scripts/fetch-speech-models.mjs",
			"dist:desktop": "pnpm run prepare:desktop-pack && node scripts/run-electron-builder.js",
			"package:win": "pnpm run dist:desktop --platform win",
			"package:legacy": "node scripts/fetch-vendor-runtimes.mjs && pnpm run dist:desktop",
		};
		// 递归跟随 `pnpm run`：被默认链路调用的模型准备脚本本身也算违规。
		expect(findDefaultPackageScriptViolations(scripts)).toEqual([
			'default packaging script "build:pack" must not run prepare:speech-models',
			'default packaging script "package:legacy" must not run fetch-vendor-runtimes',
			'default packaging script "prepare:speech-models" must not run fetch-speech-models',
		]);
	});

	it("keeps OCR download out of the build and packaging script chain", () => {
		expect(findDefaultPackageScriptViolations({
			"build:ocr-runner:dev": "pnpm run prepare:ocr-models && pnpm run build:ocr-runner",
			"prepare:ocr-models": "node scripts/fetch-ocr-models.js",
		})).toEqual([
			'default packaging script "build:ocr-runner:dev" must not run the build-time OCR model download',
			'default packaging script "prepare:ocr-models" must not run the build-time OCR model download',
		]);
	});

	it("keeps the explicit speech model preparation entries outside the default chain", () => {
		expect(
			findDefaultPackageScriptViolations({
				build: "pnpm run build:main",
				"build:main": "vp build",
				"prepare:speech-models": "node scripts/fetch-speech-models.mjs",
				"prepare:speech-models:dev": "cross-env TENGEN_BUILD_ENV=development node scripts/fetch-speech-models.mjs",
				"verify:speech-host": "electron scripts/verify-speech-input-host.cjs",
			}),
		).toEqual([]);
	});

	it("requires prepare-pack to enforce the resource contract without model or vendor staging", () => {
		expect(findPreparePackSourceViolations(compliantPreparePack)).toEqual([]);
		expect(
			findPreparePackSourceViolations(
				`${compliantPreparePack}\nimport { prepareVendorRuntimes } from "./fetch-vendor-runtimes.mjs";\nimport { prepareSpeechModels } from "./fetch-speech-models.mjs";`,
			),
		).toEqual(["prepare-pack.js must not use fetch-speech-models", "prepare-pack.js must not use fetch-vendor-runtimes"]);
		expect(
			findPreparePackSourceViolations(
				compliantPreparePack
					.replace("assertDefaultPackageExtraResources(extraResources);", "")
					.replace("after-pack.mjs", "windows-version-layout.mjs"),
			),
		).toEqual([
			"prepare-pack.js must assert the default package extraResources contract",
			"prepare-pack.js must use scripts/after-pack.mjs to verify packaged resources",
		]);
	});
});
