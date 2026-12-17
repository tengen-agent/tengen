import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PluginContext } from "@tengen-agent/plugin-sdk";
import { parsePluginManifest } from "@tengen-agent/plugin-sdk/manifest";
import ts from "@typescript/typescript6";
import AdmZip from "adm-zip";
import { build, createServer, type Plugin } from "vite";
import { activate, lifecycle } from "./durable-plugin-bridge.js";

// 只接受 preset 原本公开到 ./plugin 的静态入口，不猜目录结构或引入其它包的内部实现。
async function publicEntry(root: string, remoteName: string) {
	const file = join(root, "vite.config.ts");
	const config = ts.createSourceFile(file, await readFile(file, "utf8"), ts.ScriptTarget.Latest);
	const entries: string[] = [];
	function visit(node: ts.Node) {
		if (
			ts.isCallExpression(node) &&
			ts.isIdentifier(node.expression) &&
			node.expression.text === "tengenPluginFederation"
		) {
			const options = node.arguments[0];
			if (!ts.isObjectLiteralExpression(options)) throw new Error("Expected static federation options");
			const fields = new Map<string, string>();
			for (const p of options.properties) {
				if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && ts.isStringLiteral(p.initializer))
					fields.set(p.name.text, p.initializer.text);
			}
			const entry = fields.get("entry");
			if (fields.get("name") === remoteName && (fields.get("expose") ?? "./plugin") === "./plugin" && entry)
				entries.push(entry);
		}
		ts.forEachChild(node, visit);
	}
	visit(config);
	if (entries.length !== 1) throw new Error(`Expected one plugin entry for ${remoteName}`);
	return entries[0];
}

// 设计原包在 Stop 时按 ?raw 读取历史 runner；直接使用原配置的内存产物，不能依赖其它测试先构建。
async function historyRunner(root: string): Promise<Plugin> {
	const result = await build({
		root,
		configFile: join(root, "vite.runner.config.ts"),
		envFile: false,
		logLevel: "silent",
		build: { write: false },
	});
	const runner = (Array.isArray(result) ? result : [result])
		.flatMap((output) => ("output" in output ? output.output : []))
		.find((file) => file.fileName === "runner.mjs");
	if (runner?.type !== "chunk") throw new Error("Missing history runner");
	const key = "\0design-history-runner";
	return {
		name: "isolated-history-runner",
		enforce: "pre",
		resolveId: (source) => (source.endsWith("/history-runner/dist/runner.mjs?raw") ? key : undefined),
		load: (id) => (id === key ? `export default ${JSON.stringify(runner.code)}` : undefined),
	};
}

export async function preparePreset(id: "tengen-ui-design" | "image-gen" | "content-creation" | "remotion-renderer") {
	const root = resolve(import.meta.dirname, "../../../../../../packages/plugins/presets", id);
	const archive = new AdmZip();
	const bytes = await readFile(join(root, "plugin.json"));
	const manifest = parsePluginManifest(JSON.parse(bytes.toString()));
	const entry = await publicEntry(root, manifest.moduleFederation.remoteName);
	archive.addFile("plugin.json", bytes);
	// 替代浏览器远端资源；插件业务入口、Agent 声明、Prompt、Skill 均来自原包。
	archive.addFile(manifest.entry, Buffer.from("{}"));
	for (const style of manifest.styles ?? []) archive.addFile(style, Buffer.alloc(0));
	for (const dir of ["agent", "locales"])
		if (existsSync(join(root, dir))) archive.addLocalFolder(join(root, dir), dir);
	if (existsSync(join(root, "icon.png"))) archive.addLocalFile(join(root, "icon.png"));
	const archiveBytes = archive.toBuffer();
	const server = await createServer({
		root,
		configFile: false,
		envFile: false,
		logLevel: "silent",
		plugins: id === "tengen-ui-design" ? [await historyRunner(root)] : [],
		resolve: { alias: { "@tengen-agent/ui": fileURLToPath(import.meta.resolve("@tengen-agent/ui")) } },
		optimizeDeps: { noDiscovery: true },
		server: { middlewareMode: true, hmr: false, watch: null, ws: false },
	});
	try {
		const { default: definition } = await server.ssrLoadModule(entry);
		if (typeof definition?.activate !== "function") throw new Error(`Missing activation function: ${id}`);
		return {
			close: () => server.close(),
			async activate(context: PluginContext) {
				const installed = await lifecycle.installArchive(archiveBytes, {
					enable: true,
					grantedPermissions: manifest.permissions,
				});
				try {
					const cleanup = await activate(installed, definition, context);
					return async () => {
						try {
							await cleanup();
						} finally {
							lifecycle.uninstall(id);
						}
					};
				} catch (error) {
					lifecycle.uninstall(id);
					throw error;
				}
			},
		};
	} catch (error) {
		await server.close();
		throw error;
	}
}
