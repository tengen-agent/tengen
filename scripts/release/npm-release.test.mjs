import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { checkProvenance, checkPublisher, inspectArtifact, packages, publicationState, selectPackages } from "./npm-release.mjs";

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
	it("只允许八个公开制品，并且排在依赖之后", () => {
		expect(selectPackages("all")).toEqual(ids);
		for (const id of ids) {
			const pkg = JSON.parse(read(`${packages[id]}/package.json`));
			expect(selectPackages(id)).toEqual([id]);
			if (id === "cli") expect(pkg.private).toBe(true);
			else expect(pkg.name).toBe(`@tengen-agent/${id}`);
			for (const dep of Object.keys(pkg.dependencies ?? {})) {
				if (dep.startsWith("@tengen-agent/")) expect(ids.slice(0, ids.indexOf(id))).toContain(dep.split("/")[1]);
			}
		}
		for (const input of ["../ai", "constructor", "@tengen/cli-host", "all; exit 1"]) expect(() => selectPackages(input)).toThrow(/未授权/);
	});

	it("校验真实压缩包的 manifest、公开入口、内部依赖和版本", () => {
		const dir = mkdtempSync(join(tmpdir(), "npm-candidate-"));
		try {
			const manifest = JSON.parse(read("packages/ui/package.json"));
			const pkg = { name: manifest.name, version: manifest.version, publishConfig: manifest.publishConfig, repository: manifest.repository, main: "./entry.js" };
			mkdirSync(join(dir, "package"));
			writeFileSync(join(dir, "package/entry.js"), "export default 1;");
			function pack(overrides) {
				writeFileSync(join(dir, "package/package.json"), JSON.stringify({ ...pkg, ...overrides }));
				execFileSync("tar", ["-czf", "ui.tgz", "package/package.json", "package/entry.js"], { cwd: dir });
				return inspectArtifact("ui", dir);
			}
			expect(pack({})).toMatchObject({ name: manifest.name, version: manifest.version, integrity: expect.stringMatching(/^sha512-/u) });
			expect(() => pack({ main: "./missing.js" })).toThrow(/缺少入口/);
			expect(() => pack({ dependencies: { x: "workspace:*" } })).toThrow(/不可发布/);
			expect(() => pack({ private: true })).toThrow(/可见性/);
			expect(() => pack({ version: "0.0.0-stage" })).toThrow(/版本/);
			expect(() => pack({ repository: { url: "https://example.invalid" } })).toThrow(/仓库/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("部分成功后只恢复同一制品，拒绝回退、覆盖或缺少证明的版本", () => {
		const data = { "dist-tags": { latest: "0.1.0" }, versions: {} };
		expect(publicationState(cli, data)).toBe("pending");
		data["dist-tags"].latest = cli.version;
		const dist = { integrity: cli.integrity };
		data.versions[cli.version] = { dist };
		expect(() => publicationState(cli, data)).toThrow(/来源证明/);
		dist.attestations = { provenance: { predicateType: "https://slsa.dev/provenance/v1" } };
		expect(publicationState(cli, data)).toBe("verified");
		expect(() => publicationState({ ...cli, integrity: "different" }, data)).toThrow(/不同/);
		data["dist-tags"].latest = "0.1.10";
		expect(() => publicationState(cli, data)).toThrow(/回退/);
	});

	it("验证 npm SLSA 指向同一内容、提交、仓库与工作流", () => {
		const source = { repository: "https://github.com/tengen-agent/tengen", ref: "refs/heads/main", path: ".github/workflows/npm-release.yml" };
		const buildDefinition = { externalParameters: { workflow: source }, resolvedDependencies: [{ digest: { gitCommit: "sha" } }] };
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
		expect(publish).toMatchObject({ environment: "npm-production", needs: "build", permissions: { contents: "read", "id-token": "write" } });
		expect(publish.if).toContain("inputs.dry_run == false");
		expect(publish.if).toContain("refs/heads/main");
		expect(verify.needs).toBe("publish");
		const upload = build.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
		const download = publish.steps.find((step) => step.uses?.startsWith("actions/download-artifact@"));
		expect(download.with.name).toBe(upload.with.name);
		expect(build.steps.some((step) => step.run?.includes("npm-consumer.mjs"))).toBe(true);
		const commands = publish.steps.map((step) => step.run).join("\n");
		expect(commands).toContain("sha256sum");
		expect(commands).not.toMatch(/\binstall\b|pnpm|npm run/u);
		expect(commands).toContain('npm-release.mjs publish "$TARGET_PACKAGE"');
	});
});
