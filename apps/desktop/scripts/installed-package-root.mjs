import { createRequire } from "node:module";
import { dirname, join, sep } from "node:path";

const require = createRequire(import.meta.url);

export function resolveInstalledPackageRoot(dep, fromDir) {
	let entry;
	try {
		entry = require.resolve(dep, { paths: [fromDir] });
	} catch (entryError) {
		try {
			entry = require.resolve(`${dep}/package.json`, { paths: [fromDir] });
		} catch {
			throw entryError;
		}
	}

	const marker = `${join("node_modules", dep)}${sep}`;
	const idx = entry.lastIndexOf(marker);
	if (idx >= 0) return entry.slice(0, idx + marker.length - 1);

	// pnpm 会把 npm: 别名还原到真实包名的目录；仍从依赖所有者解析，
	// 不能按真实名称重查，否则可能选中根工作区的另一版本。
	const manifest = require.resolve(`${dep}/package.json`, { paths: [fromDir] });
	const root = dirname(manifest);
	if (!entry.startsWith(`${root}${sep}`)) throw new Error(`prepare-pack: inconsistent package root for ${dep}`);
	return root;
}
