import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import {
	acceptedPackages,
	checkProvenance,
	checkPublisher,
	inspectArtifact,
	packages,
	publicationState,
	selectPackages,
} from "./npm-release.mjs";
import { dependencyGraph, scheduleRelease } from "./npm-scheduler.mjs";

const read = (path) => readFileSync(path, "utf8");
const ids = ["capability-sdk", "ui", "theme-sdk", "plugin-sdk", "theme-ui", "plugin-vite", "plugin-cli", "cli"];
const workflow = parse(read(".github/workflows/npm-release.yml"));
const cli = { name: "@tengen-agent/cli", version: "0.1.1", integrity: "sha512-YWJj" };
const github = {
	GITHUB_ACTIONS: "true",
	GITHUB_REPOSITORY: "tengen-agent/tengen",
	GITHUB_REF: "refs/heads/main",
	GITHUB_EVENT_NAME: "workflow_dispatch",
	GITHUB_WORKFLOW_REF: "tengen-agent/tengen/.github/workflows/npm-release.yml@refs/heads/main",
	ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid",
	ACTIONS_ID_TOKEN_REQUEST_TOKEN: "fixture",
};

describe("npm 正式发布", () => {
	it("只允许八个公开制品，按实际依赖而非清单排列发布", () => {
		expect(selectPackages("all")).toEqual(ids);
		for (const id of ids) {
			const pkg = JSON.parse(read(`${packages[id]}/package.json`));
			expect(selectPackages(id)).toEqual([id]);
			if (id === "cli") expect(pkg.private).toBe(true);
			else expect(pkg.name).toBe(`@tengen-agent/${id}`);
		}
		for (const input of ["../ai", "constructor", "@tengen/cli-host", "all; exit 1"])
			expect(() => selectPackages(input)).toThrow(/未授权/);
	});

	it("校验真实压缩包的 manifest、公开入口、内部依赖和版本", () => {
		const dir = mkdtempSync(join(tmpdir(), "npm-candidate-"));
		try {
			const manifest = JSON.parse(read("packages/ui/package.json"));
			const pkg = {
				name: manifest.name,
				version: manifest.version,
				publishConfig: manifest.publishConfig,
				repository: manifest.repository,
				main: "./entry.js",
			};
			mkdirSync(join(dir, "package"));
			writeFileSync(join(dir, "package/entry.js"), "export default 1;");
			function pack(overrides) {
				writeFileSync(join(dir, "package/package.json"), JSON.stringify({ ...pkg, ...overrides }));
				execFileSync("tar", ["-czf", "ui.tgz", "package/package.json", "package/entry.js"], { cwd: dir });
				return inspectArtifact("ui", dir);
			}
			expect(pack({})).toMatchObject({
				name: manifest.name,
				version: manifest.version,
				integrity: expect.stringMatching(/^sha512-/u),
			});
			expect(() => pack({ main: "./missing.js" })).toThrow(/缺少入口/);
			expect(() => pack({ dependencies: { x: "workspace:*" } })).toThrow(/不可发布/);
			expect(() => pack({ private: true })).toThrow(/可见性/);
			expect(() => pack({ version: "0.0.0-stage" })).toThrow(/版本/);
			expect(() => pack({ repository: { url: "https://example.invalid" } })).toThrow(/仓库/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("同次运行的受理回执可防止重传，拒绝跨运行、跨提交或不同制品", () => {
		const folder = mkdtempSync(join(tmpdir(), "npm-receipts-"));
		try {
			expect(acceptedPackages([cli], folder, "run", "sha").size).toBe(0);
			writeFileSync(join(folder, "cli.tgz.json"), JSON.stringify({ ...cli, runId: "run", sha: "sha" }));
			expect(acceptedPackages([cli], folder, "run", "sha")).toEqual(new Set([cli.name]));
			expect(() => acceptedPackages([cli], folder, "other", "sha")).toThrow(/回执/);
			expect(() => acceptedPackages([cli], folder, "run", "other")).toThrow(/回执/);
			expect(() => acceptedPackages([{ ...cli, integrity: "other" }], folder, "run", "sha")).toThrow(/回执/);
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	});

	it("部分成功后只恢复同一制品，拒绝回退、覆盖或缺少证明的版本", () => {
		const data = { "dist-tags": { latest: "0.1.0" }, versions: {} };
		expect(publicationState(cli, data)).toBe("pending");
		data["dist-tags"].latest = cli.version;
		const dist = { integrity: cli.integrity };
		data.versions[cli.version] = { dist };
		expect(() => publicationState(cli, data)).toThrow(/来源证明/);
		expect(publicationState(cli, data, true)).toBe("processing");
		expect(() => publicationState({ ...cli, integrity: "other" }, data, true)).toThrow(/不同/);
		dist.attestations = { provenance: { predicateType: "https://slsa.dev/provenance/v1" } };
		expect(publicationState(cli, data)).toBe("verified");
		expect(() => publicationState({ ...cli, integrity: "different" }, data)).toThrow(/不同/);
		data["dist-tags"].latest = "0.1.10";
		expect(() => publicationState(cli, data)).toThrow(/回退/);
	});

	it("验证 npm SLSA 指向同一内容、提交、仓库与工作流", () => {
		const source = {
			repository: "https://github.com/tengen-agent/tengen",
			ref: "refs/heads/main",
			path: ".github/workflows/npm-release.yml",
		};
		const buildDefinition = {
			externalParameters: { workflow: source },
			resolvedDependencies: [{ digest: { gitCommit: "sha" } }],
		};
		const statement = { predicate: { buildDefinition }, subject: [{ digest: { sha512: "616263" } }] };
		expect(() => checkProvenance(cli, statement, "sha")).not.toThrow();
		expect(() => checkProvenance(cli, statement, "other")).toThrow(/不一致/);
		expect(() => checkProvenance({ ...cli, integrity: "sha512-ZA==" }, statement, "sha")).toThrow(/不一致/);
		source.ref = "refs/heads/dev";
		expect(() => checkProvenance(cli, statement, "sha")).toThrow(/不一致/);
	});

	it("仅允许指定工作流在主分支用 OIDC 发布", () => {
		expect(() => checkPublisher(github)).not.toThrow();
		for (const key of Object.keys(github)) expect(() => checkPublisher({ ...github, [key]: "" })).toThrow(/OIDC/);
		expect(() => checkPublisher({ ...github, NPM_TOKEN: "fixture" })).toThrow(/OIDC/);
	});

	it("默认只模拟，生产环境只下载和发布已核验的同一份制品", () => {
		expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
		const { inputs } = workflow.on.workflow_dispatch;
		expect(inputs.package.options).toEqual(["all", ...ids]);
		expect(inputs.dry_run.default).toBe(true);
		expect(workflow.permissions).toEqual({ contents: "read" });
		const { build, publish, verify } = workflow.jobs;
		expect(build.permissions).toBeUndefined();
		expect(publish).toMatchObject({
			environment: "npm-production",
			needs: "build",
			permissions: { contents: "read", "id-token": "write" },
		});
		expect(publish.if).toContain("inputs.dry_run == false");
		expect(publish.if).toContain("refs/heads/main");
		expect(verify.needs).toBe("publish");
		const upload = build.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
		const download = publish.steps.find((step) => step.uses?.startsWith("actions/download-artifact@"));
		expect(download.with.name).toBe(upload.with.name);
		const save = publish.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
		const restore = publish.steps.find((step) => step.with?.pattern);
		expect(save.if).toBe("always()");
		expect(save.with.name).toBe("npm-receipts-${{ github.run_id }}-${{ github.run_attempt }}");
		expect(restore.with.pattern).toBe("npm-receipts-${{ github.run_id }}-*");
		expect(save.with.path).toBe(`${restore.with.path}/*.json`);
		expect(verify.permissions).toBeUndefined();
		expect(build.steps.some((step) => step.run?.includes("npm-consumer.mjs"))).toBe(true);
		const commands = publish.steps.map((step) => step.run).join("\n");
		expect(commands).toContain("sha256sum");
		expect(commands).not.toMatch(/\binstall\b|pnpm|npm run/u);
		expect(commands).toContain('npm-release.mjs publish "$TARGET_PACKAGE"');
	});
});

describe("有依赖的 npm 调度", () => {
	const pkg = (id) => "@tengen-agent/" + id;
	const items = [...ids].reverse().map((id) => ({ name: pkg(id), version: "0.1.1" }));
	const manifests = new Map(ids.map((id) => [pkg(id), JSON.parse(read(packages[id] + "/package.json"))]));
	const graph = dependencyGraph(manifests);
	it("推导真实强依赖、peer 与脚手架依赖，拒绝未知节点和环", () => {
		expect(graph.get(pkg("theme-ui")).sort()).toEqual([pkg("theme-sdk"), pkg("ui")]);
		expect(graph.get(pkg("plugin-sdk"))).toEqual([pkg("capability-sdk")]);
		expect(graph.get(pkg("plugin-vite"))).toEqual([pkg("plugin-sdk")]);
		expect(graph.get(pkg("plugin-cli")).sort()).toEqual([pkg("plugin-sdk"), pkg("plugin-vite")]);
		for (const dep of ["missing", "cli"]) {
			const invalid = new Map(manifests).set(pkg("cli"), { dependencies: { [pkg(dep)]: "^0.1.1" } });
			expect(() => dependencyGraph(invalid)).toThrow(/未知|循环/);
		}
	});

	it("首批四包独立上传、并行回验，单个依赖通过即放行，不等待无关慢包", async () => {
		vi.useFakeTimers();
		try {
			const uploads = new Set();
			const readbacks = new Set();
			const visible = new Set();
			const slow = Promise.withResolvers();
			const run = scheduleRelease(items, graph, {
				check: async ({ name }) => {
					if (uploads.has(name)) readbacks.add(name);
					return visible.has(name) ? "verified" : "pending";
				},
				upload: async ({ name }) => {
					expect(uploads.has(name)).toBe(false);
					uploads.add(name);
					if (name === pkg("cli")) await slow.promise;
				},
			});
			await vi.advanceTimersByTimeAsync(0);
			expect([...uploads].sort()).toEqual(["capability-sdk", "cli", "theme-sdk", "ui"].map(pkg));
			expect([...readbacks].sort()).toEqual(["capability-sdk", "theme-sdk", "ui"].map(pkg));
			visible.add(pkg("capability-sdk")).add(pkg("ui"));
			await vi.advanceTimersByTimeAsync(6000);
			expect(uploads.has(pkg("plugin-sdk"))).toBe(true);
			expect(uploads.has(pkg("theme-ui"))).toBe(false);
			visible.add(pkg("plugin-sdk")).add(pkg("theme-sdk"));
			await vi.advanceTimersByTimeAsync(60000);
			expect(uploads.has(pkg("theme-ui"))).toBe(true);
			expect(uploads.has(pkg("plugin-vite"))).toBe(true);
			expect(uploads.has(pkg("plugin-cli"))).toBe(false);
			slow.resolve();
			for (const id of ids) if (id !== "plugin-cli") visible.add(pkg(id));
			await vi.advanceTimersByTimeAsync(60000);
			expect(uploads.size).toBe(8);
			visible.add(pkg("plugin-cli"));
			await vi.advanceTimersByTimeAsync(60000);
			await run;
			expect(readbacks.size).toBe(8);
		} finally {
			vi.useRealTimers();
		}
	});

	it("已受理的包即使十分钟未公开也只读不重传；多个包共用一个期限", async () => {
		vi.useFakeTimers();
		try {
			const start = Date.now();
			const published = [];
			const verified = [];
			const run = scheduleRelease(items, graph, {
				check: async ({ name }) => (name === pkg("cli") && Date.now() - start >= 600000 ? "verified" : "pending"),
				upload: async ({ name }) => published.push(name),
				report: ({ name }, state) => {
					if (state === "verified") verified.push(name);
				},
				accepted: new Set([pkg("cli")]),
			});
			const outcome = expect(run).rejects.toThrow(/超时/);
			await vi.advanceTimersByTimeAsync(900000);
			await outcome;
			expect(published.sort()).toEqual(["capability-sdk", "theme-sdk", "ui"].map(pkg));
			expect(verified).toEqual([pkg("cli")]);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("既有处理中的制品不上传，首个成功结果只唤醒本身的下游", async () => {
		const sent = [];
		const checks = new Map();
		await scheduleRelease(items, graph, {
			check: async ({ name }) => {
				checks.set(name, (checks.get(name) ?? 0) + 1);
				if (name === pkg("plugin-sdk") && checks.get(name) === 1) return "processing";
				if (name === pkg("plugin-vite") && !sent.includes(name)) return "pending";
				return "verified";
			},
			upload: async ({ name }) => {
				expect(checks.get(pkg("plugin-sdk"))).toBe(2);
				sent.push(name);
			},
		});
		expect(sent).toEqual([pkg("plugin-vite")]);
	});

	it("任一预检冲突时不上传；部分失败时不放行依赖方", async () => {
		const sent = [];
		await expect(
			scheduleRelease(items, graph, {
				check: async ({ name }) => {
					if (name === pkg("theme-ui")) throw Error("摘要不符");
					return "pending";
				},
				upload: async ({ name }) => sent.push(name),
			}),
		).rejects.toThrow("摘要不符");
		expect(sent).toEqual([]);
		await expect(
			scheduleRelease(items, graph, {
				check: async () => "pending",
				upload: async ({ name }) => {
					sent.push(name);
					if (name === pkg("capability-sdk")) throw Error("拒绝发布");
				},
			}),
		).rejects.toThrow("拒绝发布");
		expect(sent).not.toContain(pkg("plugin-sdk"));
	});
});
