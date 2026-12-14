import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const repositoryRoot = dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const compileScript = join(repositoryRoot, "apps", "cli-host", "scripts", "compile-standalone.mjs");
const packageDir = join(repositoryRoot, "packages", "coding-agent");
const imGatewayDir = join(repositoryRoot, "apps", "im-gateway");

const suites = [
	{
		name: "coding-agent functional suite",
		command: process.execPath,
		args: ["--run", "test", "--", "--silent"],
		cwd: join(repositoryRoot, "packages", "coding-agent"),
	},
	{
		name: "CLI host functional suite",
		command: process.execPath,
		args: ["--run", "test", "--", "--silent"],
		cwd: join(repositoryRoot, "apps", "cli-host"),
	},
	{
		name: "Desktop host functional suite",
		command: process.execPath,
		args: ["--run", "test", "--", "--silent"],
		cwd: join(repositoryRoot, "apps", "desktop"),
	},
];


const artifactRoot = await mkdtemp(join(tmpdir(), "tengen-agent-host-acceptance-"));
const bundlePath = join(artifactRoot, "tengen.mjs");
try {
	await run(
		"Tengen CLI Bundle",
		process.execPath,
		[compileScript, "--runtime", "node", "--outfile", bundlePath],
		repositoryRoot,
	);
	await run("IM Gateway and real Agent suite", "go", ["test", "./...", "-count=1"], imGatewayDir, {
		TENGEN_TEST_AGENT_BIN: process.execPath,
		TENGEN_TEST_AGENT_BUNDLE: bundlePath,
		TENGEN_TEST_PACKAGE_DIR: packageDir,
	});
} finally {
	await rm(artifactRoot, { force: true, recursive: true });
}

for (const suite of suites) {
	await run(suite.name, suite.command, suite.args, suite.cwd);
}

console.log("[coding-agent-hosts] ok (coding-agent, CLI, Desktop, IM)");

async function run(name, command, args, cwd, extraEnv = {}) {
	console.log(`[coding-agent-hosts] ${name}`);
	await new Promise((resolve, reject) => {
		const child = spawn(command, args, {
			cwd,
			env: { ...process.env, ...extraEnv },
			stdio: "inherit",
			windowsHide: true,
		});
		child.once("error", reject);
		child.once("exit", (code, signal) => {
			if (code === 0) {
				resolve();
				return;
			}
			reject(new Error(`${name} failed (code=${code ?? "null"}, signal=${signal ?? "null"})`));
		});
	});
}
