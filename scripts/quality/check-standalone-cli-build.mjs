import { readdir, readFile } from "node:fs/promises";
import { extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const canonicalCompilerPath = "apps/cli-host/scripts/compile-standalone.mjs";
const governedConsumers = ["apps/desktop/scripts/prepare-pack.js", "apps/desktop/src/main/dev-cli-shim.ts"];
const scanRoots = ["apps/cli-host/src", "apps/desktop/scripts", "apps/desktop/src/main"];
const sourceExtensions = new Set([".js", ".mjs", ".ts", ".tsx"]);

function normalizePath(value) {
	return value.replaceAll("\\", "/");
}

export function findStandaloneCliBuildViolations(filePath, source) {
	const normalizedFilePath = normalizePath(filePath);
	if (
		normalizedFilePath === canonicalCompilerPath ||
		normalizedFilePath.includes(".test.") ||
		normalizedFilePath.includes("/dist/") ||
		normalizedFilePath.includes("/release/")
	) {
		return [];
	}

	const compactSource = source.replace(/\s+/g, " ");
	if (!/(?:--compile|\b(?:build|pack|tsdown|rolldown)\b)/u.test(compactSource)) {
		return [];
	}

	const referencesCliEntry =
		/cli-host[\\/]+src[\\/]+(?:agent-(?:rpc-)?)?cli\.ts/i.test(compactSource) ||
		/(?:cliAppDir|cliAppRoot|cliAppPackageDir).{0,160}["']src["'].{0,120}["'](?:agent-(?:rpc-)?)?cli\.ts["']/i.test(
			compactSource,
		);
	if (!referencesCliEntry) {
		return [];
	}

	return [`${normalizedFilePath}: 不得直接编译 cli-host CLI 源入口；请调用 ${canonicalCompilerPath}`];
}

async function collectSourceFiles(directoryPath) {
	const entries = await readdir(directoryPath, { withFileTypes: true });
	const files = [];
	for (const entry of entries) {
		const entryPath = join(directoryPath, entry.name);
		if (entry.isDirectory()) {
			files.push(...(await collectSourceFiles(entryPath)));
		} else if (sourceExtensions.has(extname(entry.name))) {
			files.push(entryPath);
		}
	}
	return files;
}

export async function checkStandaloneCliBuild(rootPath = repositoryRoot) {
	const violations = [];
	for (const scanRoot of scanRoots) {
		const absoluteRoot = join(rootPath, scanRoot);
		for (const absoluteFilePath of await collectSourceFiles(absoluteRoot)) {
			const filePath = normalizePath(relative(rootPath, absoluteFilePath));
			const source = await readFile(absoluteFilePath, "utf8");
			violations.push(...findStandaloneCliBuildViolations(filePath, source));
		}
	}

	const manifest = JSON.parse(await readFile(join(rootPath, "apps/cli-host/package.json"), "utf8"));
	const distributor = await readFile(join(rootPath, "scripts/build-binaries.sh"), "utf8");
	if (
		!manifest.scripts["build:npm"]?.includes("scripts/compile-standalone.mjs --package") ||
		!manifest.scripts["pack:npm"]?.includes("run build:npm") ||
		!distributor.includes("@tengen/cli-host run pack:npm")
	) {
		violations.push(`npm CLI 产物必须通过 ${canonicalCompilerPath} 构建`);
	}
	for (const consumerPath of governedConsumers) {
		const source = await readFile(join(rootPath, consumerPath), "utf8");
		if (!source.includes("compile-standalone.mjs")) {
			violations.push(`${consumerPath}: Desktop CLI 产物必须通过 ${canonicalCompilerPath} 构建`);
		}
	}

	return violations;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const violations = await checkStandaloneCliBuild();
	if (violations.length > 0) {
		console.error(violations.join("\n"));
		process.exitCode = 1;
	} else {
		console.log("[standalone-cli-build] ok");
	}
}
