import { describe, expect, it } from "vitest";
import { changedLockfileWorkspaceImpacts } from "./lockfile-impact.mjs";

const workspaces = [
	{ key: "ui", dir: "packages/ui" },
	{ key: "app", dir: "apps/app" },
	{ key: "api", dir: "packages/api" },
];
const boot = `---
lockfileVersion: '9.0'
importers:
  .:
    packageManagerDependencies:
      pnpm: { specifier: 12.29.0, version: 12.29.0 }
---
`;
const project = `lockfileVersion: '9.0'
importers:
  packages/ui:
    dependencies:
      vite:
        specifier: 'catalog:'
        version: '@scope/core@1.0.0(react@19.0.0)'
  apps/app:
    dependencies:
      '@test/ui': { specifier: 'workspace:*', version: 'link:../../packages/ui' }
  packages/api:
    dependencies:
      other: { specifier: ^1.0.0, version: 1.0.0 }
packages:
  '@scope/core@1.0.0': { resolution: { integrity: core } }
  other@1.0.0: { resolution: { integrity: other } }
  nested@1.0.0: { resolution: { integrity: nested } }
snapshots:
  '@scope/core@1.0.0(react@19.0.0)':
    optionalDependencies:
      nested: 1.0.0
  nested@1.0.0:
    dependencies:
      core: '@scope/core@1.0.0(react@19.0.0)'
  other@1.0.0: {}
`;
const uiImpact = [
	{ key: "ui", dependencies: ["vite"] },
	{ key: "app", dependencies: ["@test/ui"] },
];

describe("pnpm 12 锁文件影响分析", () => {
	it("只取最后的项目文档，不因工具链升级或键顺序改变触发产品测试", () => {
		const reordered = project.replace("specifier: ^1.0.0, version: 1.0.0", "version: 1.0.0, specifier: ^1.0.0");
		expect(changedLockfileWorkspaceImpacts(boot + project, reordered, workspaces)).toEqual([]);
		expect(changedLockfileWorkspaceImpacts(project, boot + project, workspaces)).toEqual([]);
	});

	it("在环状依赖中跟随别名和可选依赖，将内容变化传播到链接工作区的直接消费者", () => {
		const after = project.replace("integrity: nested", "integrity: new");
		expect(changedLockfileWorkspaceImpacts(boot + project, boot + after, workspaces)).toEqual(uiImpact);
	});

	it("相同包版本的不同 peer 上下文不合并", () => {
		const after = project.replaceAll("react@19.0.0", "react@19.3.1");
		expect(changedLockfileWorkspaceImpacts(project, after, workspaces)).toEqual(uiImpact);
	});

	it("跨格式按解析后的版本与完整性比较，已删除的直接依赖仍可追溯", () => {
		const legacy = JSON.stringify({
			workspaces: { "packages/api": { name: "api", dependencies: { other: "^1.0.0" } } },
			packages: { other: ["other@1.0.0", "", {}, "other"] },
		});
		const api = [workspaces[2]];
		expect(changedLockfileWorkspaceImpacts(legacy, boot + project, api)).toEqual([]);
		const upgraded = project.replace("integrity: other", "integrity: upgraded");
		const impact = [{ key: "api", dependencies: ["other"] }];
		expect(changedLockfileWorkspaceImpacts(legacy, upgraded, api)).toEqual(impact);
		expect(
			changedLockfileWorkspaceImpacts(
				project,
				project.replace("other: { specifier: ^1.0.0, version: 1.0.0 }", "{}"),
				api,
			),
		).toEqual(impact);
	});

	it("损坏的 boot、未知格式和断链直接失败，不静默跳过或回退全仓", () => {
		for (const invalid of [
			boot.replace("lockfileVersion:", "[:") + project,
			boot.replace("packageManagerDependencies", "notABootMap") + project,
			project.replace("link:../../packages/ui", "link:../../packages/unknown"),
			project.replace("'9.0'", "'13.0'"),
			project.replace("nested: 1.0.0", "nested: 2.0.0"),
			project.replace("nested@1.0.0: { resolution", "missing@1.0.0: { resolution"),
		]) {
			expect(() => changedLockfileWorkspaceImpacts(project, invalid, workspaces)).toThrow(
				"cannot parse pnpm-lock.yaml",
			);
		}
	});
});
