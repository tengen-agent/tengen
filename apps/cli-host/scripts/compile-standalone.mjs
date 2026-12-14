import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { build } from "tsdown";
import { createStandaloneEntry, photonWasm } from "./compile-standalone-entry.mjs";

const cliRoot = resolve(import.meta.dirname, "..");
const repositoryRoot = resolve(cliRoot, "../..");
const { values } = parseArgs({
	options: {
		entry: { type: "string" },
		runtime: { type: "string", default: "node" },
		outfile: { type: "string" },
		package: { type: "string" },
		metafile: { type: "string" },
	},
});
if (values.runtime !== "node") throw new Error(`Unsupported standalone runtime: ${values.runtime}`);
if (Boolean(values.package) === Boolean(values.outfile)) throw new Error("Specify either --outfile or --package");
if (values.package && values.entry) throw new Error("--package includes all CLI entries; omit --entry");
const npmDir = values.package && resolve(values.package);
const outDir = npmDir ? join(npmDir, "dist") : dirname(resolve(values.outfile));
const agent = JSON.parse(await readFile(join(repositoryRoot, "packages/coding-agent/package.json"), "utf8"));
const { version, optionalDependencies } = JSON.parse(await readFile(join(cliRoot, "package.json"), "utf8"));
if (typeof agent.name !== "string" || typeof version !== "string") throw new Error("Invalid CLI metadata");
const temporaryRoot = await mkdtemp(join(cliRoot, ".standalone-entry-"));
const outputs = {};
try {
	const entry = {};
	for (const name of npmDir ? ["cli", "agent", "rpc"] : [values.entry ?? "cli"]) {
		const source = createStandaloneEntry(name);
		entry[name] = join(temporaryRoot, `${name}.mjs`);
		await writeFile(entry[name], source);
	}
	await build({
		cwd: cliRoot,
		config: false,
		tsconfig: join(repositoryRoot, "tsconfig.json"),
		entry,
		outDir,
		// Desktop 目标目录同时存放其他入口和资源，禁止清空它。
		clean: false,
		dts: false,
		platform: "node",
		target: "node24",
		format: "esm",
		shims: true,
		deps: { alwaysBundle: [/.*/] },
		define: {
			TENGEN_COMPILED_PACKAGE_METADATA: JSON.stringify({
				name: agent.name,
				version,
				piConfig: agent.piConfig?.name ? { name: agent.piConfig.name } : undefined,
			}),
		},
		outputOptions: {
			codeSplitting: Boolean(npmDir),
			entryFileNames: npmDir ? "[name].mjs" : basename(values.outfile),
			chunkFileNames: "[name]-[hash].mjs",
		},
		plugins: [
			{
				name: "cli-artifact-imports",
				generateBundle(_, bundle) {
					for (const file of Object.values(bundle)) {
						if (file.type !== "chunk") continue;
						outputs[file.fileName] = {
							imports: [
								...file.imports.map((path) => ({ path, kind: "import", external: !Object.hasOwn(bundle, path) })),
								...file.dynamicImports.map((path) => ({ path, kind: "dynamic-import", external: !Object.hasOwn(bundle, path) })),
							],
						};
					}
				},
			},
		],
	});
	await copyFile(photonWasm, join(outDir, "photon_rs_bg.wasm"));
	if (values.metafile) await writeFile(values.metafile, JSON.stringify({ outputs }, null, 2));
	if (npmDir) await writeNpmPackage(npmDir);
} finally {
	await rm(temporaryRoot, { force: true, recursive: true });
}

async function writeNpmPackage(directory) {
	const bin = {
		tengen: "dist/cli.mjs",
		"tengen-agent": "dist/agent.mjs",
		"tengen-cli-app": "dist/cli.mjs",
		"tengen-agent-rpc": "dist/rpc.mjs",
	};
	const manifest = {
		name: "@tengen-agent/cli",
		publishConfig: { access: "public", registry: "https://registry.npmjs.org/" },
		version,
		repository: { type: "git", url: "git+https://github.com/tengen-agent/tengen.git", directory: "apps/cli-host" },
		license: "Apache-2.0",
		type: "module",
		engines: { node: ">=24" },
		bin,
		// 限定本轮构建输出，避免上次构建的哈希分片进入发行包。
		files: [...Object.keys(outputs).map((file) => `dist/${file}`), "dist/photon_rs_bg.wasm"],
		optionalDependencies,
	};
	await mkdir(directory, { recursive: true });
	for (const file of new Set(Object.values(bin))) await chmod(join(directory, file), 0o755);
	await copyFile(join(repositoryRoot, "LICENSE"), join(directory, "LICENSE"));
	await copyFile(join(cliRoot, "README.md"), join(directory, "README.md"));
	await writeFile(join(directory, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}
