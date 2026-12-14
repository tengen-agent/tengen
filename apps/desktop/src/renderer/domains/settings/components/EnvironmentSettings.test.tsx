// @vitest-environment jsdom
/**
 * 设置 → 应用环境：
 * - 运行时：显示实际生效的 Node.js / Python（来源、版本、路径），可为 Tengen 安装、修复、取消、卸载私有版，并能重新检测。
 * - 开发工具 → Git：没装 Git 时按平台给出安装引导，装好或重新检测后显示版本。
 */
import { confirmDialogAtom } from "@shared/store/atoms";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { getDefaultStore } from "jotai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, values?: Record<string, unknown>) => (values ? `${key} ${Object.values(values).join(" ")}` : key),
	}),
}));
vi.mock("../ai-assist", () => ({ SettingsAiAssist: () => null }));
vi.mock("./recordSettingsUsage", () => ({ recordSettingsUsage: vi.fn() }));

const { EnvironmentSettings } = await import("./EnvironmentSettings");
const { GIT_DOWNLOAD_URL } = await import("./useEnvironmentSettingsModel");

type RuntimeKind = "node" | "python";

type GitStatus = {
	available: boolean;
	source?: "managed" | "system";
	version?: string;
	install:
		| { kind: "xcode-clt" }
		| { kind: "managed-download"; version: string }
		| { kind: "package-manager"; command: string | null }
		| { kind: "manual" };
};

type RuntimeStatus = {
	type: RuntimeKind;
	ready: boolean;
	supported: boolean;
	recommendedVersion: string;
	managedVersion?: string;
	executablePath?: string;
	activeSource?: "managed" | "system";
	activeVersion?: string;
	system?: { path: string; version: string; compatible: boolean };
};

const RECOMMENDED: Record<RuntimeKind, string> = { node: "24.24.0", python: "3.13.12" };
const PRIVATE_PATH: Record<RuntimeKind, string> = {
	node: "/home/.tengen/runtimes/node/24.24.0/bin/node",
	python: "/home/.tengen/runtimes/python/3.13.12/bin/python3",
};

function missing(type: RuntimeKind): RuntimeStatus {
	return { type, ready: false, supported: true, recommendedVersion: RECOMMENDED[type] };
}

function privateOnly(type: RuntimeKind): RuntimeStatus {
	return {
		type,
		ready: true,
		supported: true,
		recommendedVersion: RECOMMENDED[type],
		managedVersion: RECOMMENDED[type],
		executablePath: PRIVATE_PATH[type],
		activeSource: "managed",
		activeVersion: RECOMMENDED[type],
	};
}

const systemNode: RuntimeStatus = {
	type: "node",
	ready: true,
	supported: true,
	recommendedVersion: RECOMMENDED.node,
	executablePath: "/usr/bin/node",
	activeSource: "system",
	activeVersion: "22.14.0",
	system: { path: "/usr/bin/node", version: "22.14.0", compatible: true },
};

const gitReady: GitStatus = { available: true, source: "system", version: "2.45.0", install: { kind: "manual" } };

function deferred<T>() {
	let resolve: (value: T) => void = () => undefined;
	let reject: (reason: unknown) => void = () => undefined;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

/** 假宿主：安装/卸载会改写它持有的状态，随后的 getStatus / redetect 读到的是新结果。 */
function mockHost(initial: { node?: RuntimeStatus; python?: RuntimeStatus; git?: GitStatus }) {
	const state = {
		node: initial.node ?? systemNode,
		python: initial.python ?? privateOnly("python"),
		git: initial.git ?? gitReady,
	};
	const snapshot = () => ({ node: state.node, python: state.python, git: state.git });
	let shellPath: string | null = null;
	const api = {
		runtimes: {
			getStatus: vi.fn(async () => snapshot()),
			getShellPath: async () => shellPath,
			listShellCandidates: async () => [{ path: "/bin/bash", name: "Bash", kind: "posix" }],
			setShellPath: async (path: string | null) => { shellPath = path; },
			redetect: vi.fn(async () => snapshot()),
			reinstall: vi.fn(async (kind: RuntimeKind) => {
				state[kind] = { ...privateOnly(kind), ...(state[kind].system ? { system: state[kind].system } : {}) };
				return state[kind];
			}),
			uninstall: vi.fn(async (kind: RuntimeKind) => {
				state[kind] = missing(kind);
				return state[kind];
			}),
			cancelInstall: vi.fn(async (_kind: RuntimeKind) => undefined),
			installGit: vi.fn(async () => state.git),
		},
		shell: { openExternal: vi.fn(async () => undefined) },
	};
	(window as unknown as { tengen: unknown }).tengen = api;
	return { api, state };
}

const store = getDefaultStore();

beforeEach(() => {
	store.set(confirmDialogAtom, null);
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
});

async function runtimeCard(name: "Node.js" | "Python") {
	return within(await screen.findByRole("group", { name }));
}

describe("EnvironmentSettings · runtimes", () => {
	it("选择命令 shell 后重新打开设置，仍可查看选择并复位", async () => {
		const { api } = mockHost({});
		const user = userEvent.setup();
		const first = render(<EnvironmentSettings />);
		await screen.findByText("shellAuto");
		await user.click(screen.getByRole("button", { name: "shellChange" }));
		await user.click(await screen.findByRole("button", { name: /Bash/ }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(await api.runtimes.getShellPath()).toBe("/bin/bash");
		first.unmount();
		render(<EnvironmentSettings />);
		await screen.findByText("/bin/bash");
		await user.click(screen.getByRole("button", { name: "shellAuto" }));
		expect(await api.runtimes.getShellPath()).toBeNull();
	});
	it("shows the system Node.js in use with source, version and path; a private copy is only a fallback", async () => {
		mockHost({ node: systemNode });
		render(<EnvironmentSettings />);

		const node = await runtimeCard("Node.js");
		expect(node.getByText("ready · 22.14.0 · environmentRuntime.sourceSystem")).toBeTruthy();
		expect(node.getByText("/usr/bin/node")).toBeTruthy();
		expect(node.getByText("22.14.0 · /usr/bin/node")).toBeTruthy();
		expect(node.getByText("environmentRuntime.notInstalled · environmentRuntime.recommended 24.24.0")).toBeTruthy();
		expect(node.getByText("environmentRuntime.systemPreferredHint Node.js")).toBeTruthy();
		expect(node.getByRole("button", { name: "environmentRuntime.install" })).toBeTruthy();
		expect(node.queryByRole("button", { name: "environmentRuntime.uninstall" })).toBeNull();
		expect(screen.queryByText("section_environment-mirrors")).toBeNull();
	});

	it("missing Python: installs a private copy, then uninstalls it only after confirming", async () => {
		const user = userEvent.setup();
		const { api, state } = mockHost({ python: missing("python") });
		const download = deferred<void>();
		api.runtimes.reinstall.mockImplementationOnce(async (kind: RuntimeKind) => {
			await download.promise;
			state[kind] = privateOnly(kind);
			return state[kind];
		});
		render(<EnvironmentSettings />);

		const python = await runtimeCard("Python");
		expect(python.getByText("environmentRuntime.notDetected", { selector: "span" })).toBeTruthy();
		expect(python.getByText("environmentRuntime.missingHint Python")).toBeTruthy();

		await user.click(python.getByRole("button", { name: "environmentRuntime.install" }));
		expect(python.getByRole("button", { name: "environmentRuntime.installing" }).hasAttribute("disabled")).toBe(true);
		expect(python.getByRole("button", { name: "environmentRuntime.cancel" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "environmentRuntime.redetect" }).hasAttribute("disabled")).toBe(true);

		await act(async () => download.resolve());

		expect(await python.findByText("environmentRuntime.installed Python 3.13.12")).toBeTruthy();
		expect(python.getByText("ready · 3.13.12 · environmentRuntime.sourceManaged")).toBeTruthy();
		expect(python.getByText(PRIVATE_PATH.python)).toBeTruthy();
		expect(python.queryByRole("button", { name: "environmentRuntime.cancel" })).toBeNull();
		expect(python.getByRole("button", { name: "environmentRuntime.repair" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "environmentRuntime.redetect" }).hasAttribute("disabled")).toBe(false);

		await user.click(python.getByRole("button", { name: "environmentRuntime.uninstall" }));
		const confirm = store.get(confirmDialogAtom);
		expect(confirm?.variant).toBe("danger");
		expect(confirm?.message).toBe("environmentRuntime.uninstallMessage Python 3.13.12");
		expect(state.python.managedVersion).toBe("3.13.12");

		await act(async () => store.get(confirmDialogAtom)?.onConfirm(false));

		expect(await python.findByText("environmentRuntime.uninstalled Python")).toBeTruthy();
		expect(python.getByText("environmentRuntime.notDetected", { selector: "span" })).toBeTruthy();
		expect(python.getByRole("button", { name: "environmentRuntime.install" })).toBeTruthy();
	});

	it("dismissing the uninstall confirmation keeps the private copy", async () => {
		const user = userEvent.setup();
		const { state } = mockHost({ python: privateOnly("python") });
		render(<EnvironmentSettings />);

		const python = await runtimeCard("Python");
		await user.click(python.getByRole("button", { name: "environmentRuntime.uninstall" }));
		act(() => {
			store.get(confirmDialogAtom)?.onCancel?.();
			store.set(confirmDialogAtom, null);
		});

		expect(state.python.managedVersion).toBe("3.13.12");
		expect(python.getByText("ready · 3.13.12 · environmentRuntime.sourceManaged")).toBeTruthy();
	});

	it("system Node.js becomes incompatible: checking again switches to the Tengen private copy", async () => {
		const user = userEvent.setup();
		const { state } = mockHost({
			node: { ...systemNode, managedVersion: RECOMMENDED.node },
		});
		render(<EnvironmentSettings />);

		const node = await runtimeCard("Node.js");
		expect(node.getByText("ready · 22.14.0 · environmentRuntime.sourceSystem")).toBeTruthy();

		state.node = {
			...privateOnly("node"),
			system: { path: "/usr/bin/node", version: "18.19.0", compatible: false },
		};
		await user.click(screen.getByRole("button", { name: "environmentRuntime.redetect" }));

		expect(await node.findByText("ready · 24.24.0 · environmentRuntime.sourceManaged")).toBeTruthy();
		expect(node.getByText(PRIVATE_PATH.node)).toBeTruthy();
		expect(node.getByText("18.19.0 · /usr/bin/node · environmentRuntime.incompatibleSuffix")).toBeTruthy();
	});

	it("explains an incompatible system install when there is no private fallback", async () => {
		mockHost({
			node: { ...missing("node"), system: { path: "/usr/bin/node", version: "16.20.0", compatible: false } },
		});
		render(<EnvironmentSettings />);

		const node = await runtimeCard("Node.js");
		expect(node.getByText("environmentRuntime.incompatible")).toBeTruthy();
		expect(node.getByText("environmentRuntime.incompatibleHint Node.js 16.20.0")).toBeTruthy();
		expect(node.getByRole("button", { name: "environmentRuntime.install" })).toBeTruthy();
	});

	it("cancelling an install reports it as cancelled, not as an error", async () => {
		const user = userEvent.setup();
		const { api } = mockHost({ node: missing("node") });
		const install = deferred<RuntimeStatus>();
		api.runtimes.reinstall.mockImplementationOnce(() => install.promise);
		api.runtimes.cancelInstall.mockImplementationOnce(async () => {
			install.reject(new Error("Install aborted"));
		});
		render(<EnvironmentSettings />);

		const node = await runtimeCard("Node.js");
		await user.click(node.getByRole("button", { name: "environmentRuntime.install" }));
		await user.click(node.getByRole("button", { name: "environmentRuntime.cancel" }));

		expect(await node.findByText("environmentRuntime.cancelled")).toBeTruthy();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(
			(await node.findByRole("button", { name: "environmentRuntime.install" })).hasAttribute("disabled"),
		).toBe(false);
		expect(node.queryByRole("button", { name: "environmentRuntime.cancel" })).toBeNull();
	});

	it("surfaces a failed install and lets the user retry", async () => {
		const user = userEvent.setup();
		const { api } = mockHost({ node: missing("node") });
		api.runtimes.reinstall.mockRejectedValueOnce(new Error("SHA-256 mismatch"));
		render(<EnvironmentSettings />);

		const node = await runtimeCard("Node.js");
		await user.click(node.getByRole("button", { name: "environmentRuntime.install" }));

		expect((await screen.findByRole("alert")).textContent).toBe("SHA-256 mismatch");
		expect(node.getByText("environmentRuntime.notDetected", { selector: "span" })).toBeTruthy();

		await user.click(node.getByRole("button", { name: "environmentRuntime.install" }));
		expect(await node.findByText("ready · 24.24.0 · environmentRuntime.sourceManaged")).toBeTruthy();
		expect(screen.queryByRole("alert")).toBeNull();
	});

	it("unsupported platform: only detection and self-install guidance, no install button", async () => {
		mockHost({ python: { type: "python", ready: false, supported: false, recommendedVersion: "3.13.12" } });
		render(<EnvironmentSettings />);

		const python = await runtimeCard("Python");
		expect(python.getByText("environmentRuntime.unsupportedHint Python")).toBeTruthy();
		expect(python.queryByRole("button", { name: "environmentRuntime.install" })).toBeNull();
		expect(python.queryByRole("button", { name: "environmentRuntime.repair" })).toBeNull();
		expect(screen.getByRole("button", { name: "environmentRuntime.redetect" }).hasAttribute("disabled")).toBe(false);
	});
});

describe("EnvironmentSettings · Git", () => {
	it("macOS: opens the system installer, then shows the version after checking again", async () => {
		const user = userEvent.setup();
		const { api } = mockHost({ git: { available: false, install: { kind: "xcode-clt" } } });
		render(<EnvironmentSettings />);

		expect(await screen.findByText("environmentGit.missing")).toBeTruthy();
		expect(screen.getByText("environmentGit.xcodeHint")).toBeTruthy();

		await user.click(screen.getByRole("button", { name: "environmentGit.installXcode" }));
		expect(api.runtimes.installGit).toHaveBeenCalledOnce();
		expect(await screen.findByText("environmentGit.xcodeLaunched")).toBeTruthy();

		api.runtimes.redetect.mockResolvedValueOnce({
			node: systemNode,
			python: privateOnly("python"),
			git: { available: true, source: "system", version: "2.39.5", install: { kind: "xcode-clt" } },
		});
		await user.click(screen.getByRole("button", { name: "environmentGit.redetect" }));

		expect(await screen.findByText("ready · 2.39.5")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "environmentGit.installXcode" })).toBeNull();
	});

	it("Windows: installs MinGit for Tengen and marks it as Tengen-only", async () => {
		const user = userEvent.setup();
		const { api } = mockHost({
			git: { available: false, install: { kind: "managed-download", version: "2.55.0.5" } },
		});
		const install = deferred<GitStatus>();
		api.runtimes.installGit.mockImplementationOnce(() => install.promise);
		render(<EnvironmentSettings />);

		await user.click(await screen.findByRole("button", { name: "environmentGit.installManaged" }));
		expect(screen.getByText("environmentGit.installing")).toBeTruthy();
		expect(screen.getByRole("button", { name: /environmentGit.installManaged/ }).hasAttribute("disabled")).toBe(true);

		install.resolve({
			available: true,
			source: "managed",
			version: "2.55.0.5",
			install: { kind: "managed-download", version: "2.55.0.5" },
		});
		expect(await screen.findByText("ready · 2.55.0.5 · environmentGit.managedSuffix")).toBeTruthy();
	});

	it("Windows: links to the official installer for a system-wide Git", async () => {
		const user = userEvent.setup();
		const { api } = mockHost({
			git: { available: false, install: { kind: "managed-download", version: "2.55.0.5" } },
		});
		render(<EnvironmentSettings />);

		await user.click(await screen.findByRole("button", { name: "environmentGit.download" }));
		expect(api.shell.openExternal).toHaveBeenCalledWith(GIT_DOWNLOAD_URL);
	});

	it("Linux: shows the package manager command and copies it", async () => {
		const user = userEvent.setup();
		const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
		mockHost({ git: { available: false, install: { kind: "package-manager", command: "sudo apt install git" } } });
		render(<EnvironmentSettings />);

		expect(await screen.findByText("sudo apt install git")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "environmentGit.installXcode" })).toBeNull();

		await user.click(screen.getByRole("button", { name: "environmentGit.copy" }));
		expect(writeText).toHaveBeenCalledWith("sudo apt install git");
		expect(await screen.findByRole("button", { name: "environmentGit.copied" })).toBeTruthy();
	});

	it("surfaces a failed install instead of swallowing it", async () => {
		const user = userEvent.setup();
		const { api } = mockHost({
			git: { available: false, install: { kind: "managed-download", version: "2.55.0.5" } },
		});
		api.runtimes.installGit.mockRejectedValueOnce(new Error("HTTP 404"));
		render(<EnvironmentSettings />);

		await user.click(await screen.findByRole("button", { name: "environmentGit.installManaged" }));
		await waitFor(() => expect(screen.getByText("HTTP 404")).toBeTruthy());
		expect(screen.getByText("environmentGit.missing")).toBeTruthy();
	});
});
