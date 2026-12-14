// CI 安装前入口也依赖 lib.mjs；工作区发现需要 YAML，因此只由安装后的质量命令加载。
import { existsSync, globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { repoRoot } from "./lib.mjs";

function workspaceKey(directory) {
	const parts = directory.replaceAll("\\", "/").split("/");
	if (parts[0] === "packages" && parts[1] === "plugins") {
		if ((parts[2] === "presets" || parts[2] === "externals") && parts[3]) {
			return `${parts[2]}/${parts[3]}`;
		}
		return parts[2];
	}
	if (parts[0] === "packages" && parts[1] === "themes" && parts[2] === "builtin" && parts[3]) {
		return `themes/${parts[3]}`;
	}
	return parts.length > 2 ? parts.slice(1).join("/") : parts[1];
}

/** Workspace manifests are the single source of truth for package discovery and dependency propagation. */
export function discoverWorkspacePackages(root = repoRoot) {
	const { packages: patterns } = parse(readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"));
	if (!Array.isArray(patterns) || !patterns.length || patterns.some((pattern) => typeof pattern !== "string")) {
		throw new Error("pnpm-workspace.yaml must list workspace packages");
	}
	const exclude = patterns.filter((pattern) => pattern.startsWith("!")).map((pattern) => pattern.slice(1));
	const packages = [];
	const keys = new Set();
	for (const pattern of patterns) {
		if (pattern.startsWith("!")) continue;
		for (const match of globSync(pattern, { cwd: root, exclude }).sort()) {
			const dir = match.replaceAll("\\", "/");
			const packagePath = join(root, dir, "package.json");
			if (!existsSync(packagePath)) continue;
			const manifest = JSON.parse(readFileSync(packagePath, "utf8"));
			const key = workspaceKey(dir);
			if (!key || keys.has(key)) throw new Error(`duplicate or invalid workspace key for ${dir}: ${key ?? ""}`);
			keys.add(key);
			packages.push({
				key,
				dir,
				name: manifest.name,
				scripts: manifest.scripts ?? {},
				dependencies: {
					...manifest.dependencies,
					...manifest.devDependencies,
					...manifest.optionalDependencies,
					...manifest.peerDependencies,
				},
			});
		}
	}
	return packages;
}

export const WORKSPACE_PACKAGES = discoverWorkspacePackages();

/** Every workspace that declares a `test` script, derived rather than manually registered. */
export const TESTABLE_PACKAGES = Object.fromEntries(
	WORKSPACE_PACKAGES.filter((pkg) => Boolean(pkg.scripts.test)).map((pkg) => [pkg.key, pkg.dir]),
);

/** Short name → directory for common workspace packages. */
export const PACKAGE_DIRS = {
	...Object.fromEntries(WORKSPACE_PACKAGES.map((pkg) => [pkg.key, pkg.dir])),
	"im-gateway": "apps/im-gateway",
};

export function packagesFromPaths(paths) {
	const found = new Set();
	const workspacesBySpecificity = [...WORKSPACE_PACKAGES].sort((left, right) => right.dir.length - left.dir.length);
	for (const file of paths) {
		const norm = file.replaceAll("\\", "/");
		if (!norm.startsWith("packages/") && !norm.startsWith("apps/")) continue;
		const workspace = workspacesBySpecificity.find(({ dir }) => norm === dir || norm.startsWith(`${dir}/`));
		if (workspace) found.add(workspace.key);
	}
	return [...found].sort();
}

/** Include testable packages that transitively depend on any selected workspace package. */
export function expandTestablePackages(names) {
	const metadata = Object.fromEntries(WORKSPACE_PACKAGES.map((pkg) => [pkg.key, pkg]));
	const selected = new Set(names.filter((name) => name in metadata));

	let changed = true;
	while (changed) {
		changed = false;
		const selectedPackageNames = new Set([...selected].map((name) => metadata[name].name));
		for (const [name, pkg] of Object.entries(metadata)) {
			if (selected.has(name)) continue;
			if (Object.keys(pkg.dependencies).some((dependency) => selectedPackageNames.has(dependency))) {
				selected.add(name);
				changed = true;
			}
		}
	}

	return Object.keys(TESTABLE_PACKAGES).filter((name) => selected.has(name));
}

/** Buildable workspace dependencies whose package exports may be consumed by the selected tests. */
export function buildableTestDependencies(names, packages = WORKSPACE_PACKAGES) {
	const byKey = new Map(packages.map((pkg) => [pkg.key, pkg]));
	const byPackageName = new Map(packages.map((pkg) => [pkg.name, pkg]));
	const queue = names.map((name) => byKey.get(name)).filter(Boolean);
	const traversed = new Set(queue.map((pkg) => pkg.key));
	const required = new Set();

	for (let index = 0; index < queue.length; index += 1) {
		const pkg = queue[index];
		for (const dependencyName of Object.keys(pkg.dependencies)) {
			const dependency = byPackageName.get(dependencyName);
			if (!dependency) continue;
			required.add(dependency.key);
			if (traversed.has(dependency.key)) continue;
			traversed.add(dependency.key);
			queue.push(dependency);
		}
	}

	return packages.filter((pkg) => required.has(pkg.key) && Boolean(pkg.scripts.build)).map((pkg) => pkg.name);
}
