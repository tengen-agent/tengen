import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { resolvePnpmCommand } from "../quality/lib.mjs";

// 按消费顺序列出允许发布的包。禁止通过工作区发现或用户提供的目录扩大发布范围。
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

async function metadata(name) {
	const response = await fetch(registry + name.replace("/", "%2f"), { signal: AbortSignal.timeout(30_000) });
	if (!response.ok) throw new Error(`${name}: npm 元数据查询失败 HTTP ${response.status}`);
	const data = await response.json();
	if (data.name !== name || !data.versions) throw new Error(`${name}: Registry 响应无效`);
	return data;
}

export function publicationState(item, data) {
	const latest = data["dist-tags"]?.latest;
	if (!/^\d+\.\d+\.\d+$/u.test(latest)) throw new Error(`${item.name}: latest 不是稳定版本`);
	const target = item.version.split(".").map(Number);
	const difference = latest.split(".").map((n, i) => Number(n) - target[i]).find((n) => n !== 0);
	if (difference > 0) throw new Error(`${item.name}: 拒绝回退 latest ${latest}`);
	const version = data.versions[item.version];
	if (!version) return "pending";
	if (version.dist?.integrity !== item.integrity) throw new Error(`${item.name}: 已发布版本与候选制品不同`);
	if (latest !== item.version || !version.dist.attestations?.provenance) throw new Error(`${item.name}: 尚未确认 latest 或来源证明`);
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

async function verifySource(item, data) {
	const url = new URL(data.versions[item.version].dist.attestations.url);
	if (url.origin !== new URL(registry).origin) throw new Error("非 npm 官方来源证明");
	const response = await fetch(url, { signal: AbortSignal.timeout(30_000), redirect: "error" });
	if (!response.ok) throw new Error(`读取来源证明失败 HTTP ${response.status}`);
	const { attestations } = await response.json();
	const att = attestations.find((a) => a.predicateType === "https://slsa.dev/provenance/v1");
	const statement = JSON.parse(Buffer.from(att.bundle.dsseEnvelope.payload, "base64").toString());
	checkProvenance(item, statement, process.env.GITHUB_SHA);
}

async function verify(item) {
	// Registry 边缘节点的版本、标签和证明可能短暂不同步。只重读，不重发。
	for (let i = 0; i < 7; i++) {
		const data = await metadata(item.name);
		const v = data.versions[item.version];
		if (v && v.dist.integrity !== item.integrity) throw new Error(`${item.name}: 上传后完整性不符`);
		if (v?.dist.attestations?.provenance && data["dist-tags"]?.latest === item.version) return verifySource(item, data);
		if (i < 6) await delay(5000);
	}
	throw new Error(`${item.name}: 未能确认发布，核对 Registry 后重跑失败作业`);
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
	// 任一已占用版本冲突，必须在第一次写入前失败。
	for (const item of items) {
		const data = await metadata(item.name);
		const state = publicationState(item, data);
		if (state === "verified") await verifySource(item, data);
		console.log(`${item.name}@${item.version} ${state} ${item.integrity}`);
		if (mode === "verify" && state !== "verified") throw new Error(`${item.name}: 尚未发布`);
		if (mode === "prepare") run("npm", ["publish", item.file, "--access=public", "--ignore-scripts", "--dry-run", `--registry=${registry}`], directory);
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
	if (mode !== "publish") return;
	for (const item of items) {
		const data = await metadata(item.name);
		if (publicationState(item, data) === "verified") {
			await verifySource(item, data);
			continue;
		}
		run("npm", ["publish", item.file, "--access=public", "--ignore-scripts", "--provenance", `--registry=${registry}`], directory);
		await verify(item);
		console.log(`已验证 ${item.name}@${item.version}`);
	}
}

if (import.meta.main) await main(process.argv.slice(2));
