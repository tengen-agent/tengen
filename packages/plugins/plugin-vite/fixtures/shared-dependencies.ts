import { mkdir, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const presetRequire = createRequire(new URL("../../presets/content-creation/package.json", import.meta.url));

/** 临时插件与真实预设一样，在自己的 node_modules 中解析共享模块，不依赖根目录提升。 */
export async function installSharedDependencies(root: string, hostUi = false): Promise<void> {
	const modules = join(root, "node_modules");
	const scope = join(modules, "@tengen-agent");
	await mkdir(scope, { recursive: true });
	for (const name of ["react", "react-dom"]) {
		await symlink(dirname(presetRequire.resolve(`${name}/package.json`)), join(modules, name), "junction");
	}
	await symlink(fileURLToPath(new URL("../../plugin-sdk", import.meta.url)), join(scope, "plugin-sdk"), "junction");
	if (hostUi) await symlink(fileURLToPath(new URL("../../../ui", import.meta.url)), join(scope, "ui"), "junction");
}
