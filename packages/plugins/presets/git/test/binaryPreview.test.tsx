// @vitest-environment jsdom
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginCommandApi, PluginFsApi } from "@tengen-agent/plugin-sdk";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { HostFilePreviewProvider } from "@tengen-agent/theme-ui/file-preview/host-file-preview";
import type { FilePreviewProps } from "@tengen-agent/theme-ui/file-preview/host-file-preview";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitChanges } from "../src/components/GitChanges";
import { setFsApi, setGitCommand, setPanelOpener, setPanelResizer } from "../src/git/runtime";

let root = "";

vi.mock("@tengen-agent/plugin-sdk", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tengen-agent/plugin-sdk")>();
	return {
		...actual,
		useTranslation: () => ({
			t: (key: string, params?: Record<string, string | number>) =>
				params ? `${key}(${Object.entries(params).map(([k, v]) => `${k}=${v}`).join(",")})` : key,
			locale: "en",
		}),
		useActiveConversation: () => ({ id: "s1", cwd: root, sessionPath: null, model: null, isStreaming: false }),
		useActivityTab: () => ({ cwd: root, active: true }),
	};
});

/** Word documents are zip archives: NUL bytes make git call them binary, and UTF-8 decoding mangles them. */
const DRAFT = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0xff, 0x80]);
const FINAL = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x02, 0xfe, 0xc3]);

const isolatedGitEnv = {
	...process.env,
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
};

const bytesOf = (data: Buffer | Uint8Array): string => [...data].join(",");
const git = (...args: string[]): string =>
	execFileSync("git", args, { cwd: root, env: isolatedGitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function fixtureCommand(): PluginCommandApi {
	return {
		appIcon: async () => null,
		spawn: async () => {
			throw new Error("not used");
		},
		run: async (_file, args = [], options) => {
			if (options?.cwd !== root) throw new Error("Fixture command escaped the project directory");
			try {
				const stdout = execFileSync("git", args, {
					cwd: root,
					env: { ...isolatedGitEnv, ...options.env },
					stdio: ["ignore", "pipe", "pipe"],
				});
				return { exitCode: 0, stdout: stdout.toString(options.stdoutEncoding ?? "utf8"), stderr: "" };
			} catch (error) {
				const failed = error as { status?: number; stdout?: Buffer; stderr?: Buffer };
				return { exitCode: failed.status ?? 1, stdout: String(failed.stdout ?? ""), stderr: String(failed.stderr ?? "") };
			}
		},
	};
}

/** Stands in for the host's previewer: shows which file and which bytes it was handed. */
function FakeHostPreview({ name, data }: FilePreviewProps): JSX.Element {
	return <p data-testid="file-preview">{`${name}:${bytesOf(data as Uint8Array)}`}</p>;
}

function renderWithHost(node: ReactElement): void {
	render(<HostFilePreviewProvider renderer={FakeHostPreview}>{node}</HostFilePreviewProvider>);
}

const shown = async (): Promise<string> => (await screen.findByTestId("file-preview")).textContent ?? "";

beforeEach(() => {
	Object.defineProperty(CSSStyleSheet.prototype, "replaceSync", { configurable: true, value() {} });
	Element.prototype.scrollIntoView = vi.fn();
	vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 900, 600));
	vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
	for (const name of ["ResizeObserver", "IntersectionObserver"]) {
		vi.stubGlobal(
			name,
			class {
				observe() {}
				unobserve() {}
				disconnect() {}
			},
		);
	}
	setPanelResizer(() => {});
	setPanelOpener(() => {});
	root = realpathSync(mkdtempSync(join(tmpdir(), "tengen-git-binary-preview-")));
	setGitCommand(fixtureCommand());
	setFsApi({
		readBinaryFile: async (path: string) => {
			const data = readFileSync(path);
			return { data: data.toString("base64"), mimeType: "application/octet-stream", size: data.length };
		},
	} as unknown as PluginFsApi);
});

afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	rmSync(root, { recursive: true, force: true });
});

describe("previewing documents git cannot diff as text", () => {
	it("shows an unstaged document from disk against the version in the index", async () => {
		git("init", "-b", "main");
		writeFileSync(join(root, "report.docx"), DRAFT);
		git("add", "report.docx");
		writeFileSync(join(root, "report.docx"), FINAL);

		renderWithHost(
			<GitChanges
				root={root}
				groups={{ conflict: [], staged: [], unstaged: [{ path: "report.docx", code: "M" }] }}
				onOpenGraph={() => {}}
			/>,
		);

		expect(await shown()).toBe(`report.docx:${bytesOf(FINAL)}`);
		expect(screen.queryByText("diff.binary")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "binaryPreview.before" }));
		expect(await shown()).toBe(`report.docx:${bytesOf(DRAFT)}`);
	});
});
