import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { dependencyGraph, scheduleRelease } from "./npm-scheduler.mjs";
import { resolvePnpmCommand } from "../quality/lib.mjs";

// 白名单只限定可发布范围，实际放行顺序由归档依赖决定。
export const packages = {
	"capability-sdk": "packages/capability-sdk",
	ui: "packages/ui",
	"theme-sdk": "packages/theme-sdk",
	"plugin-sdk": "packages/plugins/plugin-sdk",
	"theme-ui": "packages/theme-ui",
	"plugin-vite": "packages/plugins/plugin-vite",
	"plugin-cli": "packages/plugins/plugin-cli",
	cli: "apps/cli-host",
};
const registry = "https://registry.npmjs.org/";
const repo = "tengen-agent/tengen";
const workflow = `${repo}/.github/workflows/npm-release.yml@refs/heads/main`;
const directory = resolve(".turbo/npm-release");
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const manifest = (id) => readJson(join(packages[id], "package.json"));

export function selectPackages(input) {
	if (input === "all") return Object.keys(packages);
	if (!Object.hasOwn(packages, input)) throw new Error(`未授权的 npm 包：${input}`);
	return [input];
}

function run(command, args, cwd) {
	const invocation = command === "pnpm" ? resolvePnpmCommand(args) : { command, args };
	return execFileSync(invocation.command, invocation.args, { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

function pack(id) {
	const file = join(directory, `${id}.tgz`);
	if (id === "cli") {
		// Turbo 构建可能恢复旧 dist/npm；发布必须从本次提交重新生成临时发行目录。
		const output = mkdtempSync(join(directory, "cli-"));
		try {
			run(process.execPath, ["apps/cli-host/scripts/compile-standalone.mjs", "--package", output]);
			const [artifact] = JSON.parse(run("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", directory], output));
			renameSync(join(directory, artifact.filename), file);
		} finally {
			rmSync(output, { recursive: true, force: true });
		}
	} else {
		// 由 pnpm 转写 workspace: 和 catalog:，不直接把源码清单交给 npm。
		run("pnpm", ["pack", "--out", file], packages[id]);
	}
}

function targets(value) {
	return typeof value === "string" ? [value] : Object.values(value ?? {}).flatMap(targets);
}

export function inspectArtifact(id, folder = directory) {
	const name = `@tengen-agent/${id}`;
	const { version } = manifest(id);
	const file = `${id}.tgz`;
	const files = run("tar", ["-tzf", file], folder).trim().split(/\r?\n/u);
	if (new Set(files).size !== files.length || files.some((path) => !path.startsWith("package/") || /(?:^|\/)(?:\.\.|\.git|\.npmrc|\.env|node_modules)(?:\/|$)/u.test(path))) {
		throw new Error(`${name}: 非法、重复或私有文件`);
	}
	const pkg = JSON.parse(run("tar", ["-xOf", file, "package/package.json"], folder));
	if (pkg.private || pkg.name !== name || pkg.version !== version || !/^\d+\.\d+\.\d+$/u.test(version)) throw new Error(`${name}: 名称、版本或可见性错误`);
	if (pkg.publishConfig?.registry !== registry || pkg.publishConfig.access !== "public" || pkg.repository?.url?.replace(/^git\+/u, "") !== `https://github.com/${repo}.git` || pkg.repository.directory !== packages[id]) throw new Error(`${name}: 仓库或发布目标错误`);
	for (const target of targets([pkg.main, pkg.types, pkg.exports, pkg.bin])) {
		if (!files.includes(`package/${target.replace(/^\.\//u, "")}`)) throw new Error(`${name}: 缺少入口 ${target}`);
	}
	for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
		for (const [dep, spec] of Object.entries(pkg[field] ?? {})) {
			if (dep.startsWith("@tengen/") || /^(workspace|catalog|link|file):/u.test(spec)) throw new Error(`${name}: 不可发布的依赖 ${dep}@${spec}`);
		}
	}
	const integrity = `sha512-${createHash("sha512").update(readFileSync(join(folder, file))).digest("base64")}`;
	return { name, version, file, integrity };
}

export function checkPublisher(env) {
	if (env.GITHUB_ACTIONS !== "true" || env.GITHUB_REPOSITORY !== repo || env.GITHUB_REF !== "refs/heads/main" || env.GITHUB_EVENT_NAME !== "workflow_dispatch" || env.GITHUB_WORKFLOW_REF !== workflow || !env.ACTIONS_ID_TOKEN_REQUEST_URL || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN || env.NODE_AUTH_TOKEN || env.NPM_TOKEN) {
		throw new Error("只允许 main 上的 npm-release 工作流通过 OIDC 上传");
	}
}

function requestSignal(signal) {
	const timeout = AbortSignal.timeout(30_000);
	return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function metadata(name, signal) {
	const response = await fetch(registry + name.replace("/", "%2f") + "?write=true", { signal: requestSignal(signal) });
	if (!response.ok) throw new Error(`${name}: npm 元数据查询失败 HTTP ${response.status}`);
	const data = await response.json();
	if (data.name !== name || !data.versions) throw new Error(`${name}: Registry 响应无效`);
	return data;
}

export function publicationState(item, data, allowProcessing = false) {
	const latest = data["dist-tags"]?.latest;
	if (!/^\d+\.\d+\.\d+$/u.test(latest)) throw new Error(`${item.name}: latest 不是稳定版本`);
	const target = item.version.split(".").map(Number);
	const difference = latest
		.split(".")
		.map((n, i) => Number(n) - target[i])
		.find((n) => n !== 0);
	if (difference > 0) throw new Error(`${item.name}: 拒绝回退 latest ${latest}`);
	const version = data.versions[item.version];
	if (!version) return "pending";
	if (version.dist?.integrity !== item.integrity) throw new Error(`${item.name}: 已发布版本与候选制品不同`);
	if (latest !== item.version || !version.dist.attestations?.provenance) {
		if (allowProcessing) return "processing";
		throw new Error(`${item.name}: 尚未确认 latest 或来源证明`);
	}
	return "verified";
}

// 对照 npm 提供的 SLSA 声明，不能仅因为相同版本存在就认为本轮已发布。
export function checkProvenance(item, statement, sha) {
	const definition = statement.predicate?.buildDefinition;
	const source = definition?.externalParameters?.workflow;
	const digest = Buffer.from(item.integrity.slice(7), "base64").toString("hex");
	if (source?.repository !== `https://github.com/${repo}` || source.ref !== "refs/heads/main" || source.path !== ".github/workflows/npm-release.yml" || !sha || !definition.resolvedDependencies?.some((d) => d.digest?.gitCommit === sha) || !statement.subject?.some((s) => s.digest?.sha512 === digest)) {
		throw new Error(`${item.name}: 来源工作流、提交或摘要不一致`);
	}
}

async function verifySource(item, data, signal) {
	const url = new URL(data.versions[item.version].dist.attestations.url);
	if (url.origin !== new URL(registry).origin) throw new Error("非 npm 官方来源证明");
	const response = await fetch(url, { signal: requestSignal(signal), redirect: "error" });
	if (signal && response.status === 404) return false;
	if (!response.ok) throw new Error(`读取来源证明失败 HTTP ${response.status}`);
	const { attestations } = await response.json();
	const att = attestations.find((a) => a.predicateType === "https://slsa.dev/provenance/v1");
	const statement = JSON.parse(Buffer.from(att.bundle.dsseEnvelope.payload, "base64").toString());
	checkProvenance(item, statement, process.env.GITHUB_SHA);
	return true;
}

async function check(item, signal) {
	const data = await metadata(item.name, signal);
	const state = publicationState(item, data, Boolean(signal));
	if (state === "verified" && !(await verifySource(item, data, signal))) return "processing";
	return state;
}

// 同一次 Actions 运行的回执只允许阻止重传，不能代替 Registry 和 SLSA 验证。
export function acceptedPackages(items, folder, runId, sha) {
	const accepted = new Set();
	if (!existsSync(folder)) return accepted;
	for (const file of readdirSync(folder)) {
		const receipt = readJson(join(folder, file));
		const item = items.find((candidate) => candidate.name === receipt.name);
		if (
			!item ||
			receipt.runId !== runId ||
			receipt.sha !== sha ||
			receipt.version !== item.version ||
			receipt.integrity !== item.integrity
		) {
			throw new Error(`发布回执与本轮制品不符：${file}`);
		}
		accepted.add(item.name);
	}
	return accepted;
}

async function publish(items, graph) {
	const { GITHUB_RUN_ID: runId, GITHUB_SHA: sha, GITHUB_STEP_SUMMARY: summary } = process.env;
	const receipts = join(directory, "receipts");
	mkdirSync(receipts, { recursive: true });
	const accepted = acceptedPackages(items, receipts, runId, sha);
	const start = Date.now();
	const status = new Map(items.map((item) => [item.name, { state: "waiting", seconds: 0 }]));
	const report = (item, state) => {
		const seconds = Math.round((Date.now() - start) / 1000);
		status.set(item.name, { state, seconds });
		console.log(`[${seconds}s] ${item.name}@${item.version} ${state}`);
	};
	try {
		await scheduleRelease(items, graph, {
			check,
			accepted,
			report,
			async upload(item) {
				// 不能用同步子进程，否则一个上传就会阻塞所有回验。已发出的请求要等到返回后记账。
				await promisify(execFile)(
					"npm",
					["publish", item.file, "--access=public", "--ignore-scripts", "--provenance", `--registry=${registry}`],
					{ cwd: directory, timeout: 120_000 },
				);
				writeFileSync(join(receipts, `${item.file}.json`), JSON.stringify({ ...item, runId, sha }));
			},
		});
	} finally {
		const rows = items.map(({ name, version }) => {
			const { state, seconds } = status.get(name);
			return `| ${name}@${version} | ${state} | ${seconds} 秒 |`;
		});
		if (summary)
			appendFileSync(
				summary,
				["## npm 发布", "| 包 | 最后状态 | 自调度开始 |", "| --- | --- | --- |", ...rows, ""].join("\n"),
			);
	}
}

async function main([mode, input]) {
	const ids = selectPackages(input);
	if (!["prepare", "publish", "verify"].includes(mode)) throw new Error("必须指定 prepare、publish 或 verify");
	if (mode === "publish") checkPublisher(process.env);
	const planFile = join(directory, "plan.json");
	if (mode === "prepare") {
		mkdirSync(directory, { recursive: true });
		// 即使只发布一个包，仍独立安装整套候选，确保消费方合同完整。
		for (const id of Object.keys(packages)) pack(id);
	}
	const items = ids.map((id) => inspectArtifact(id));
	const plan = { sha: process.env.GITHUB_SHA, items };
	if (mode === "prepare") writeFileSync(planFile, JSON.stringify(plan, null, 2));
	else if (JSON.stringify(readJson(planFile)) !== JSON.stringify(plan)) throw new Error("来源提交或制品摘要不一致");
	const manifests = new Map(
		Object.keys(packages).map((id) => [
			`@tengen-agent/${id}`,
			JSON.parse(run("tar", ["-xOf", `${id}.tgz`, "package/package.json"], directory)),
		]),
	);
	const graph = dependencyGraph(manifests);
	// 单包模式不得顺带发布依赖；未选中的直接上游必须已在公共仓库上线。
	if (items.length === 1) {
		await Promise.all(
			graph.get(items[0].name).map(async (name) => {
				const version = manifests.get(name).version;
				const data = await metadata(name);
				if (!data.versions[version]?.dist?.integrity) throw new Error(`上游尚未发布：${name}@${version}`);
			}),
		);
	}
	if (mode === "publish") return publish(items, graph);
	// 构建预检和线上安装核验均没有写权限；任一冲突都要在首次写入前失败。
	await Promise.all(
		items.map(async (item) => {
			const state = await check(item);
			console.log(
				`${item.name}@${item.version} ${state} ${item.integrity} 依赖: ${graph.get(item.name).join(", ") || "无"}`,
			);
			if (mode === "verify" && state !== "verified") throw new Error(`${item.name}: 尚未发布`);
		}),
	);
	if (mode === "prepare") {
		for (const item of items)
			run(
				"npm",
				["publish", item.file, "--access=public", "--ignore-scripts", "--dry-run", `--registry=${registry}`],
				directory,
			);
	}
	if (mode === "verify") {
		const root = mkdtempSync(join(tmpdir(), "tengen-public-install-"));
		try {
			writeFileSync(join(root, "package.json"), '{"private":true}');
			run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", `--registry=${registry}`, ...items.map((item) => `${item.name}@${item.version}`)], root);
			const lock = readJson(join(root, "package-lock.json"));
			for (const item of items) {
				if (lock.packages[`node_modules/${item.name}`]?.integrity !== item.integrity) throw new Error(`${item.name}: 安装摘要错误`);
			}
			if (ids.includes("cli") && run(process.execPath, ["node_modules/@tengen-agent/cli/dist/cli.mjs", "--version"], root).trim() !== manifest("cli").version) throw new Error("线上 CLI 版本不符");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}
	}

if (import.meta.main) await main(process.argv.slice(2));
