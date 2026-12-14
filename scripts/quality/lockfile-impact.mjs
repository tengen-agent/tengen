import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import ts from "@typescript/typescript6";
import { parseAllDocuments } from "yaml";
import { git, repoRoot } from "./lib.mjs";
import { WORKSPACE_PACKAGES } from "./test-impact-workspaces.mjs";

const DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
const PROJECT_LOCK = "pnpm-lock.yaml";
const HISTORICAL_LOCK = "bun.lock";

function isMapping(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function canonicalize(value) {
	if (Array.isArray(value)) return value.map(canonicalize);
	if (!isMapping(value)) return value;
	return Object.fromEntries(
		Object.keys(value)
			.sort()
			.map((key) => [key, canonicalize(value[key])]),
	);
}

function dependencies(record, resolve) {
	const edges = [];
	for (const section of DEPENDENCY_SECTIONS) {
		if (!Object.hasOwn(record, section)) continue;
		if (!isMapping(record[section])) throw new Error(`invalid ${section} map`);
		for (const [name, spec] of Object.entries(record[section])) {
			edges.push({ name, section, spec, target: resolve(name, spec) });
		}
	}
	return edges;
}

// pnpm 12 前置的 boot 文档只描述包管理器及配置依赖，不能当作工作区依赖图。
function pnpmGraph(text) {
	const docs = parseAllDocuments(text, { logLevel: "error" });
	if (docs.length < 1 || docs.length > 2) throw new Error("expected one or two YAML documents");
	for (const doc of docs) {
		if (doc.errors.length) throw doc.errors[0];
	}
	if (docs.length === 2) {
		const boot = docs[0].toJS();
		const root = boot?.importers?.["."];
		if (
			boot?.lockfileVersion !== "9.0" ||
			(!isMapping(root?.configDependencies) && !isMapping(root?.packageManagerDependencies))
		) {
			throw new Error("invalid pnpm boot document");
		}
	}
	const lock = docs.at(-1).toJS();
	if (String(lock?.lockfileVersion) !== "9.0" || !isMapping(lock.importers)) {
		throw new Error("expected pnpm v9 lockfile with an importers map");
	}
	const { packages = {}, snapshots = {} } = lock;
	if (!isMapping(packages) || !isMapping(snapshots)) throw new Error("invalid packages or snapshots map");
	const workspaces = new Map();
	const resolve = (name, spec, dir) => {
		const version = isMapping(spec) ? spec.version : spec;
		if (typeof version !== "string" || !version) throw new Error(`invalid dependency ${name} in ${dir}`);
		if (version.startsWith("link:")) {
			// importer 中相对项目，snapshot 中相对锁文件。外部 link 无快照，路径本身就是身份。
			const path = posix.join(dir, version.slice(5));
			if (spec.specifier?.startsWith("workspace:") && !Object.hasOwn(lock.importers, path)) {
				throw new Error(`missing linked workspace ${path}`);
			}
			return Object.hasOwn(lock.importers, path) ? `workspace:${path}` : `link:${path}`;
		}
		// 别名版本（如 @scope/core@8.4.2000）本身就是完整的 snapshot key。
		const key = Object.hasOwn(snapshots, `${name}@${version}`) ? `${name}@${version}` : version;
		if (!Object.hasOwn(snapshots, key)) throw new Error(`missing snapshot for ${name}@${version}`);
		return key;
	};
	for (const [dir, importer] of Object.entries(lock.importers)) {
		if (!isMapping(importer)) throw new Error(`invalid importer ${dir}`);
		workspaces.set(
			dir,
			dependencies(importer, (name, spec) => resolve(name, spec, dir)),
		);
	}
	const nodes = new Map();
	for (const [key, snapshot] of Object.entries(snapshots)) {
		const identity = Object.hasOwn(packages, key) ? key : key.split("(", 1)[0];
		const metadata = packages[identity];
		if (!isMapping(metadata) || !isMapping(snapshot)) throw new Error(`invalid package or snapshot ${key}`);
		nodes.set(key, {
			identity,
			integrity: metadata.resolution?.integrity,
			metadata: [metadata, snapshot],
			edges: dependencies(snapshot, (name, spec) => resolve(name, spec, ".")),
		});
	}
	return { workspaces, nodes };
}

// 只读历史提交；Bun 的嵌套键是提升位置而非包身份，比较时使用实际解析后的描述符。
function historicalGraph(text) {
	const parsed = ts.parseConfigFileTextToJson(HISTORICAL_LOCK, text);
	if (parsed.error) throw new Error(ts.flattenDiagnosticMessageText(parsed.error.messageText, " "));
	const { packages, workspaces: records } = parsed.config;
	if (!isMapping(packages) || !isMapping(records)) throw new Error("workspaces or packages map is missing");
	const workspaces = new Map();
	const nodes = new Map();
	function resolve(name, parent) {
		let context = parent;
		while (context) {
			if (Object.hasOwn(packages, `${context}/${name}`)) {
				name = `${context}/${name}`;
				break;
			}
			const slash = context.lastIndexOf("/");
			if (slash < 0) break;
			context = context.slice(0, slash);
		}
		const descriptor = packages[name]?.[0];
		if (!descriptor) return `unresolved:${name}`;
		const workspace = descriptor.split("@workspace:")[1];
		return workspace ? `workspace:${workspace.replaceAll("\\", "/")}` : name;
	}
	for (const [dir, importer] of Object.entries(records)) {
		workspaces.set(
			dir || ".",
			dependencies(importer, (name) => resolve(name, importer.name)),
		);
	}
	for (const [key, entry] of Object.entries(packages)) {
		if (!Array.isArray(entry) || typeof entry[0] !== "string") throw new Error(`invalid package ${key}`);
		const meta = entry.find(isMapping) ?? {};
		nodes.set(key, {
			identity: entry[0],
			integrity: entry.length > 2 && typeof entry.at(-1) === "string" ? entry.at(-1) : undefined,
			metadata: entry,
			edges: dependencies(meta, (name) => resolve(name, key)),
		});
	}
	return { workspaces, nodes };
}

function readGraph(text, historical, label) {
	try {
		return historical ? historicalGraph(text) : pnpmGraph(text);
	} catch (error) {
		throw new Error(`cannot parse ${historical ? HISTORICAL_LOCK : PROJECT_LOCK} (${label}): ${error.message}`, {
			cause: error,
		});
	}
}

function closureFingerprints(graph, crossFormat) {
	const cache = new Map();
	const identity = (key) => graph.nodes.get(key)?.identity ?? key;
	const edgeSignature = ({ name, target, section, spec }) =>
		crossFormat ? [name, identity(target)] : [name, identity(target), section, spec];
	const signatures = new Map();
	for (const [key, node] of graph.nodes) {
		// 跨格式只比较共有的实际解析信息，不把 catalog:、提升位置或 YAML 表达方式算成升级。
		const metadata = crossFormat ? node.integrity : node.metadata;
		const children = node.edges.map(edgeSignature).sort();
		signatures.set(key, JSON.stringify(canonicalize([node.identity, metadata, children])));
	}
	function closure(root) {
		if (cache.has(root)) return cache.get(root);
		const seen = new Set([root]);
		const records = new Set();
		for (const key of seen) {
			let edges;
			if (key.startsWith("workspace:")) {
				edges = graph.workspaces.get(key.slice("workspace:".length));
				if (!edges) throw new Error(`missing linked workspace ${key}`);
				records.add(JSON.stringify(canonicalize([key, edges.map(edgeSignature).sort()])));
			} else {
				edges = graph.nodes.get(key)?.edges ?? [];
				records.add(signatures.get(key) ?? key);
			}
			for (const edge of edges) seen.add(edge.target);
		}
		const result = [...records].sort().join("\n");
		cache.set(root, result);
		return result;
	}
	return (dir) => {
		const result = new Map();
		for (const edge of graph.workspaces.get(dir) ?? []) {
			const signature = JSON.stringify(canonicalize(edgeSignature(edge)));
			result.set(edge.name, `${result.get(edge.name) ?? ""}${signature}\0${closure(edge.target)}`);
		}
		return result;
	};
}

export function changedLockfileWorkspaceImpacts(beforeText, afterText, workspaces, options = {}) {
	const legacyBefore = options.legacyBefore ?? beforeText.trimStart().startsWith("{");
	const legacyAfter = options.legacyAfter ?? afterText.trimStart().startsWith("{");
	const before = readGraph(beforeText, legacyBefore, "base");
	const after = readGraph(afterText, legacyAfter, "current");
	const previous = closureFingerprints(before, legacyBefore !== legacyAfter);
	const current = closureFingerprints(after, legacyBefore !== legacyAfter);
	return workspaces.flatMap(({ key, dir }) => {
		if (!after.workspaces.has(dir)) throw new Error(`current lockfile is missing workspace ${dir}`);
		const from = previous(dir);
		const to = current(dir);
		const names = new Set([...from.keys(), ...to.keys()]);
		const dependencies = [...names].filter((name) => from.get(name) !== to.get(name)).sort();
		return dependencies.length ? [{ key, dependencies }] : [];
	});
}

export function changedLockfileWorkspaceKeys(beforeText, afterText, workspaces) {
	return changedLockfileWorkspaceImpacts(beforeText, afterText, workspaces).map(({ key }) => key);
}

export function changedDependencyImpacts(files, base) {
	if (!files.some((file) => file === PROJECT_LOCK || file === HISTORICAL_LOCK)) return [];
	const mergeBase = git(["merge-base", "HEAD", base]);
	const paths = git(["ls-tree", "--name-only", mergeBase, "--", PROJECT_LOCK, HISTORICAL_LOCK]).split("\n");
	const baseline = paths.includes(PROJECT_LOCK) ? PROJECT_LOCK : HISTORICAL_LOCK;
	const before = git(["show", `${mergeBase}:${baseline}`]);
	const after = readFileSync(join(repoRoot, PROJECT_LOCK), "utf8");
	return changedLockfileWorkspaceImpacts(before, after, WORKSPACE_PACKAGES, {
		legacyBefore: baseline === HISTORICAL_LOCK,
		legacyAfter: false,
	});
}
