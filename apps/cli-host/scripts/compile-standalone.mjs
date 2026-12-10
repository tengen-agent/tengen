import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createStandaloneEntry } from "./compile-standalone-entry.mjs";

const cliAppRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const repositoryRoot = resolve(cliAppRoot, "../..");
const codingAgentPackagePath = join(repositoryRoot, "packages", "coding-agent", "package.json");

const options = parseArgs(process.argv.slice(2));
const packageJson = JSON.parse(await readFile(codingAgentPackagePath, "utf8"));
if (typeof packageJson.name !== "string" || typeof packageJson.version !== "string") {
	throw new Error(`Invalid coding-agent package metadata: ${codingAgentPackagePath}`);
}

const compiledPackageMetadata = {
	name: packageJson.name,
	version: packageJson.version,
	piConfig:
		typeof packageJson.piConfig?.name === "string"
			? {
					name: packageJson.piConfig.name,
				}
			: undefined,
};
const temporaryRoot = await mkdtemp(join(cliAppRoot, ".standalone-entry-"));
try {
	const entryPath = join(temporaryRoot, "standalone-entry.mjs");
	await writeFile(entryPath, createStandaloneEntry(options.entry, { runtime: options.runtime }), "utf8");
	const buildArgs = [
		"build",
		entryPath,
		"--define",
		`TENGEN_COMPILED_PACKAGE_METADATA=${JSON.stringify(compiledPackageMetadata)}`,
		...(options.runtime === "node"
			? // 桌面包用 Electron 自带的 Node 运行这份 bundle，不再随包分发一份 Bun 运行时。
				// Photon wasm 以固定文件名输出到 bundle 旁，由入口按 import.meta.url 解析。
				[
					"--target",
					"node",
					"--format",
					"esm",
					"--outdir",
					dirname(options.outfile),
					"--entry-naming",
					basename(options.outfile),
					"--asset-naming",
					"[name].[ext]",
				]
			: ["--compile", "--outfile", options.outfile]),
	];
	if (options.target) buildArgs.push("--target", options.target);
	if (options.metafile) buildArgs.push(`--metafile=${options.metafile}`);
	await run(process.platform === "win32" ? "bun.exe" : "bun", buildArgs);
} finally {
	await rm(temporaryRoot, { force: true, recursive: true });
}


function parseArgs(args) {
	let outfile;
	let target;
	let metafile;
	let entry = "cli";
	let runtime = "bun";
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === "--runtime") {
			runtime = readValue(args, ++index, arg);
			if (runtime !== "bun" && runtime !== "node") {
				throw new Error(`Unsupported standalone runtime: ${runtime}`);
			}
			continue;
		}
		if (arg === "--outfile") {
			outfile = readValue(args, ++index, arg);
			continue;
		}
		if (arg === "--target") {
			target = readValue(args, ++index, arg);
			continue;
		}
		if (arg === "--metafile") {
			metafile = readValue(args, ++index, arg);
			continue;
		}
		if (arg === "--entry") {
			entry = readValue(args, ++index, arg);
			if (entry !== "cli" && entry !== "agent") {
				throw new Error(`Unsupported standalone entry: ${entry}`);
			}
			continue;
		}
		throw new Error(`Unknown compile-standalone option: ${arg}`);
	}
	if (!outfile) throw new Error("compile-standalone requires --outfile <path>");
	if (runtime === "node" && target) throw new Error("--target selects a Bun executable target; omit it with --runtime node");
	return { entry, metafile, outfile: resolve(outfile), runtime, target };
}

function readValue(args, index, option) {
	const value = args[index];
	if (!value) throw new Error(`${option} requires a value`);
	return value;
}

async function run(command, args) {
	await new Promise((resolvePromise, rejectPromise) => {
		const child = spawn(command, args, {
			cwd: repositoryRoot,
			stdio: "inherit",
			windowsHide: true,
		});
		child.once("error", rejectPromise);
		child.once("exit", (code, signal) => {
			if (code === 0) {
				resolvePromise();
				return;
			}
			rejectPromise(new Error(`Standalone CLI compile failed (code=${code ?? "null"}, signal=${signal ?? "null"})`));
		});
	});
}
