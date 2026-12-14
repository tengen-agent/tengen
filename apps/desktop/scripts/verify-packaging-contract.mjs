import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { DESKTOP_BUILD_OUTPUTS, DESKTOP_REQUIRED_SOURCE_FILES } from "./desktop-packaging-layout.mjs";
import { resolveMainBundleExternals, resolvePackagedNativeDependencies } from "./packaged-native-dependencies.mjs";

const desktopRoot = join(import.meta.dirname, "..");
const repoRoot = join(desktopRoot, "..", "..");
const desktopBundleSourceDirectories = ["src/main", "src/preload"];
const sourceFilePattern = /\.(?:[cm]?[jt]sx?)$/;
const unsupportedBundleAliasPattern =
	/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)["']@\/[^"']+["']/;

export function usesUnsupportedDesktopBundleAlias(source) {
	return unsupportedBundleAliasPattern.test(source);
}

// 默认打包链路（ADR-0164、ADR-0165）：不准备语音模型，也不准备 Node.js / Python vendor。
// `prepare:speech-models[:dev]` 只作为开发与实模型 smoke 的显式入口保留。
const DEFAULT_PACKAGE_SCRIPT_PATTERN = /^(?:build|dist|package|pack|prepare:desktop-pack)(?::|$)/;
const FORBIDDEN_DEFAULT_PACKAGE_COMMANDS = [
	{ pattern: /\bprepare:speech-models\b/, label: "prepare:speech-models" },
	{ pattern: /fetch-speech-models/, label: "fetch-speech-models" },
	{ pattern: /(?:prepare:ocr-models|fetch-ocr-models)/, label: "the build-time OCR model download" },
	{ pattern: /fetch-vendor-runtimes/, label: "fetch-vendor-runtimes" },
];

function collectScriptChain(scripts, entry, seen) {
	if (seen.has(entry) || typeof scripts[entry] !== "string") return;
	seen.add(entry);
	for (const match of scripts[entry].matchAll(/\bpnpm run\s+([\w:.-]+)/g)) collectScriptChain(scripts, match[1], seen);
}

/** 检查 build / dist / package / pack 入口及其递归调用的 `pnpm run` 脚本。 */
export function findDefaultPackageScriptViolations(scripts) {
	const reachable = new Set();
	for (const name of Object.keys(scripts)) {
		if (DEFAULT_PACKAGE_SCRIPT_PATTERN.test(name)) collectScriptChain(scripts, name, reachable);
	}
	const violations = [];
	for (const name of [...reachable].sort()) {
		for (const { pattern, label } of FORBIDDEN_DEFAULT_PACKAGE_COMMANDS) {
			if (pattern.test(scripts[name])) {
				violations.push(`default packaging script "${name}" must not run ${label}`);
			}
		}
	}
	return violations;
}

export function findPreparePackSourceViolations(source) {
	const violations = [];
	if (!source.includes('from "./desktop-packaging-layout.mjs"')) {
		violations.push("prepare-pack.js does not consume the shared Desktop packaging layout");
	}
	for (const { pattern, label } of FORBIDDEN_DEFAULT_PACKAGE_COMMANDS) {
		if (pattern.test(source)) violations.push(`prepare-pack.js must not use ${label}`);
	}
	if (!/\bassertDefaultPackageExtraResources\s*\(\s*extraResources\s*\)/.test(source)) {
		violations.push("prepare-pack.js must assert the default package extraResources contract");
	}
	if (!/afterPack:\s*join\([^)]*["']after-pack\.mjs["']\)/.test(source)) {
		violations.push("prepare-pack.js must use scripts/after-pack.mjs to verify packaged resources");
	}
	return violations;
}

function* walkSourceFiles(directory) {
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) yield* walkSourceFiles(path);
		else if (entry.isFile() && sourceFilePattern.test(entry.name)) yield path;
	}
}

export function findDesktopPackagingContractViolations(rootDirectory = repoRoot) {
	const violations = [];
	const packageRoot = join(rootDirectory, "apps", "desktop");

	for (const relativePath of DESKTOP_REQUIRED_SOURCE_FILES) {
		if (!existsSync(join(packageRoot, relativePath))) {
			violations.push(`missing Desktop source entry: ${relativePath}`);
		}
	}

	for (const relativeDirectory of desktopBundleSourceDirectories) {
		const sourceDirectory = join(packageRoot, relativeDirectory);
		for (const sourcePath of walkSourceFiles(sourceDirectory)) {
			if (!usesUnsupportedDesktopBundleAlias(readFileSync(sourcePath, "utf8"))) continue;
			const relativePath = relative(packageRoot, sourcePath).replaceAll("\\", "/");
			violations.push(`Desktop bundle source must not use the TypeScript-only @/ alias: ${relativePath}`);
		}
	}

	const targets = new Set();
	for (const { source, target } of DESKTOP_BUILD_OUTPUTS) {
		if (targets.has(target)) violations.push(`duplicate Desktop staging target: ${target}`);
		targets.add(target);
		if (!source.startsWith("dist/")) violations.push(`Desktop build output must come from dist/: ${source}`);
	}

	const preparePack = readFileSync(join(packageRoot, "scripts", "prepare-pack.js"), "utf8");
	violations.push(...findPreparePackSourceViolations(preparePack));

	const remoteHost = readFileSync(
		join(packageRoot, "src", "main", "remote-control", "desktop-remote-desktop-host.ts"),
		"utf8",
	);
	if (/options\.appRoot[^\n]*["']dist\/(?:preload|renderer)/.test(remoteHost)) {
		violations.push("packaged remote desktop host resolves a resource through appRoot/dist");
	}

	const desktopPackage = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
	const declaredDependencies = new Set([
		...Object.keys(desktopPackage.dependencies ?? {}),
		...Object.keys(desktopPackage.optionalDependencies ?? {}),
		...Object.keys(desktopPackage.devDependencies ?? {}),
	]);
	violations.push(...findDefaultPackageScriptViolations(desktopPackage.scripts ?? {}));
	for (const dependency of resolveMainBundleExternals()) {
		if (!declaredDependencies.has(dependency)) {
			violations.push(`main external dependency is not declared by apps/desktop: ${dependency}`);
		}
	}

	const stagedDependencies = new Set();
	for (const platform of ["darwin", "win32", "linux"]) {
		const result = resolvePackagedNativeDependencies(new Set([platform]));
		for (const dependency of [...result.required, ...result.optional]) stagedDependencies.add(dependency);
	}
	for (const dependency of resolveMainBundleExternals()) {
		if (!stagedDependencies.has(dependency)) {
			violations.push(`main external dependency is never staged: ${dependency}`);
		}
	}

	return violations;
}

export function main() {
	const violations = findDesktopPackagingContractViolations();
	if (violations.length > 0) {
		console.error(`[desktop-packaging-contract] ${violations.length} violation(s)`);
		for (const violation of violations) console.error(`- ${violation}`);
		process.exitCode = 1;
	} else {
		console.log("[desktop-packaging-contract] ok");
	}
	return violations;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
