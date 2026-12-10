import { beforeEach, describe, expect, it, vi } from "vitest";

const files = vi.hoisted(() => ({ manifest: "{}" }));
const catalog = vi.hoisted(() => ({ entries: {} as Record<string, string> }));
const electronState = vi.hoisted(() => ({
	app: { isPackaged: false, getAppPath: () => "/repo/apps/desktop" } as
		| { isPackaged?: boolean; getAppPath?: () => string }
		| undefined,
}));

vi.mock("electron", () => ({
	get app() {
		return electronState.app;
	},
}));

// 复刻 i18next 行为：缺 key 时回吐的是去掉 ns 前缀的 key。
vi.mock("./i18n/index.js", () => ({
	mainT: (key: string) => catalog.entries[key] ?? key.replace(/^[^:]+:/, ""),
}));

vi.mock("node:fs", () => ({
	existsSync: () => true,
	readFileSync: () => files.manifest,
}));

import { builtinSkillText, getBuiltinSkillsDir, readBuiltinSkillsManifest } from "./builtin-skills.js";

const MANIFEST = {
	"create-skill": {
		name: "create-skill",
		version: "1.0.0",
		source: "builtin",
		enabled: true,
		type: "skill",
	},
	"install-ability": {
		name: "install-ability",
		version: "1.0.0",
		source: "builtin",
		enabled: true,
		type: "skill",
	},
	"plugin-dev": {
		name: "plugin-dev",
		version: "1.0.0",
		source: "builtin",
		enabled: true,
		type: "skill",
	},
};

describe("getBuiltinSkillsDir", () => {
	beforeEach(() => {
		electronState.app = { isPackaged: false, getAppPath: () => "/repo/apps/desktop" };
	});

	it("在非 Electron 宿主（app 缺失或缺少 getAppPath）下不抛异常并回退到 cwd 候选目录", () => {
		electronState.app = undefined;
		expect(() => getBuiltinSkillsDir()).not.toThrow();
		expect(getBuiltinSkillsDir()).toBeTruthy();

		electronState.app = { isPackaged: false };
		expect(() => getBuiltinSkillsDir()).not.toThrow();
		expect(getBuiltinSkillsDir()).toBeTruthy();
	});
});

describe("readBuiltinSkillsManifest", () => {
	beforeEach(() => {
		electronState.app = { isPackaged: false, getAppPath: () => "/repo/apps/desktop" };
		files.manifest = JSON.stringify(MANIFEST);
	});

	it("返回清单里的全部内置技能", () => {
		expect(Object.keys(readBuiltinSkillsManifest())).toEqual(["create-skill", "install-ability", "plugin-dev"]);
	});
});

describe("builtinSkillText", () => {
	beforeEach(() => {
		catalog.entries = {};
	});

	it("命中 catalog 时返回译文", () => {
		catalog.entries["skills:builtin.install-ability.name"] = "安装能力";
		expect(builtinSkillText("install-ability", "name", "fallback")).toBe("安装能力");
	});

	it("缺译时回退清单文案，而不是把 key 当文案吐给 UI", () => {
		expect(builtinSkillText("install-ability", "name", "安装能力")).toBe("安装能力");
		expect(builtinSkillText("install-ability", "description")).toBeUndefined();
	});
});
