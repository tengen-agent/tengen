import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ResourceAccessPort } from "../src/resources/contracts/resource-access.js";
import {
	discoverPromptFile,
	loadProjectContextFiles,
	resolvePromptInput,
} from "../src/resources/runtime/context-resources.js";

function createMemoryResourceAccess(
	entries: Readonly<Record<string, string>>,
	readFailures: ReadonlySet<string> = new Set(),
): ResourceAccessPort {
	const files = new Map(Object.entries(entries));
	return {
		files: {
			async stat(resourcePath) {
				if (files.has(resourcePath))
					return { kind: "file", modifiedAtMs: 0, size: files.get(resourcePath)!.length };
				const prefix = resourcePath.endsWith("/") ? resourcePath : `${resourcePath}/`;
				return [...files].some(([candidate]) => candidate.startsWith(prefix))
					? { kind: "directory", modifiedAtMs: 0, size: 0 }
					: undefined;
			},
			async readText(resourcePath) {
				if (readFailures.has(resourcePath)) throw new Error("unreadable");
				const content = files.get(resourcePath);
				if (content === undefined) throw new Error("missing");
				return content;
			},
			async readDirectory() {
				return [];
			},
			async realPath(resourcePath) {
				return resourcePath;
			},
		},
		paths: {
			separator: path.posix.sep,
			homeDirectory: () => "/home/test",
			basename: path.posix.basename,
			dirname: path.posix.dirname,
			isAbsolute: path.posix.isAbsolute,
			join: path.posix.join,
			relative: path.posix.relative,
			resolve: path.posix.resolve,
		},
	};
}

describe("context resources host port", () => {
	it("loads only AGENTS.md from agentDir and project ancestors while ignoring CLAUDE.md and fallback ~/.agents", async () => {
		const access = createMemoryResourceAccess({
			"/agent/AGENTS.md": "global agents",
			"/agent/CLAUDE.md": "global claude",
			"/home/test/.agents/AGENTS.md": "fallback agents",
			"/home/test/.agents/CLAUDE.md": "fallback claude",
			"/workspace/AGENTS.md": "workspace agents",
			"/workspace/CLAUDE.md": "workspace claude",
			"/workspace/project/AGENTS.md": "project agents",
			"/workspace/project/CLAUDE.md": "project claude",
		});

		await expect(loadProjectContextFiles(access, "/workspace/project", "/agent")).resolves.toEqual([
			{ path: "/agent/AGENTS.md", content: "global agents" },
			{ path: "/workspace/AGENTS.md", content: "workspace agents" },
			{ path: "/workspace/project/AGENTS.md", content: "project agents" },
		]);
	});

	it("falls back to ~/.agents/AGENTS.md when agentDir has no AGENTS.md", async () => {
		const access = createMemoryResourceAccess({
			"/agent/CLAUDE.md": "ignored global claude",
			"/home/test/.agents/AGENTS.md": "fallback global agents",
			"/home/test/.agents/CLAUDE.md": "ignored fallback claude",
			"/workspace/project/AGENTS.md": "project agents",
		});

		await expect(loadProjectContextFiles(access, "/workspace/project", "/agent")).resolves.toEqual([
			{ path: "/home/test/.agents/AGENTS.md", content: "fallback global agents" },
			{ path: "/workspace/project/AGENTS.md", content: "project agents" },
		]);
	});

	it("does not duplicate fallback ~/.agents/AGENTS.md when cwd is inside ~/.agents", async () => {
		const access = createMemoryResourceAccess({
			"/home/test/.agents/AGENTS.md": "fallback global agents",
			"/home/test/.agents/project/AGENTS.md": "nested project agents",
		});

		await expect(loadProjectContextFiles(access, "/home/test/.agents/project", "/agent")).resolves.toEqual([
			{ path: "/home/test/.agents/AGENTS.md", content: "fallback global agents" },
			{ path: "/home/test/.agents/project/AGENTS.md", content: "nested project agents" },
		]);
	});

	it("does not silently fall back when agentDir/AGENTS.md exists but is unreadable, and still loads project AGENTS.md", async () => {
		const primaryGlobalPath = "/agent/AGENTS.md";
		const access = createMemoryResourceAccess(
			{
				[primaryGlobalPath]: "unavailable",
				"/home/test/.agents/AGENTS.md": "fallback global agents",
				"/workspace/AGENTS.md": "project agents",
				"/workspace/CLAUDE.md": "ignored project claude",
			},
			new Set([primaryGlobalPath]),
		);
		const warnings: string[] = [];
		const error = vi.spyOn(console, "error").mockImplementation((message) => {
			warnings.push(String(message));
		});
		try {
			await expect(loadProjectContextFiles(access, "/workspace", "/agent")).resolves.toEqual([
				{ path: "/workspace/AGENTS.md", content: "project agents" },
			]);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain(primaryGlobalPath);
		} finally {
			error.mockRestore();
		}
	});

	it("continues loading deeper project AGENTS.md after an unreadable ancestor AGENTS.md", async () => {
		const ancestorPath = "/workspace/AGENTS.md";
		const access = createMemoryResourceAccess(
			{
				[ancestorPath]: "unavailable",
				"/workspace/project/AGENTS.md": "usable project agents",
			},
			new Set([ancestorPath]),
		);
		const warnings: string[] = [];
		const error = vi.spyOn(console, "error").mockImplementation((message) => {
			warnings.push(String(message));
		});
		try {
			await expect(loadProjectContextFiles(access, "/workspace/project", "/agent")).resolves.toEqual([
				{ path: "/workspace/project/AGENTS.md", content: "usable project agents" },
			]);
			expect(warnings).toHaveLength(1);
			expect(warnings[0]).toContain(ancestorPath);
		} finally {
			error.mockRestore();
		}
	});

	it("prefers the project prompt and resolves file or literal input through the port", async () => {
		const access = createMemoryResourceAccess({
			"/agent/SYSTEM.md": "global prompt",
			"/workspace/.tengen/SYSTEM.md": "project prompt",
		});

		await expect(discoverPromptFile(access, "/workspace", "/agent", "SYSTEM.md")).resolves.toBe(
			"/workspace/.tengen/SYSTEM.md",
		);
		await expect(resolvePromptInput(access, "/workspace/.tengen/SYSTEM.md", "system prompt")).resolves.toBe(
			"project prompt",
		);
		await expect(resolvePromptInput(access, "literal prompt", "system prompt")).resolves.toBe("literal prompt");
	});

	it("preserves the input path when an existing prompt file cannot be read", async () => {
		const promptPath = "/workspace/.tengen/SYSTEM.md";
		const access = createMemoryResourceAccess({ [promptPath]: "unavailable" }, new Set([promptPath]));
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		try {
			await expect(resolvePromptInput(access, promptPath, "system prompt")).resolves.toBe(promptPath);
			expect(error).toHaveBeenCalledOnce();
		} finally {
			error.mockRestore();
		}
	});

	it("propagates cancellation instead of treating it as a recoverable read failure", async () => {
		const promptPath = "/workspace/.tengen/SYSTEM.md";
		const access = createMemoryResourceAccess({ [promptPath]: "unavailable" }, new Set([promptPath]));
		const controller = new AbortController();
		controller.abort();

		await expect(resolvePromptInput(access, promptPath, "system prompt", controller.signal)).rejects.toMatchObject({
			name: "AbortError",
		});
	});
});
