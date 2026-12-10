import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
	clampGuestBounds,
	extractOrigin,
	isAllowedHttpUrl,
	normalizeHttpUrl,
	parseAllowedExternalUrl,
	resolveNavigationTarget,
	resolveWorkspaceLocalFile,
	scaleGuestRect,
} from "./url-policy.js";

const tempDirs: string[] = [];

function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "tengen-url-policy-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("builtin browser URL policy", () => {
	it("normalizes loopback, host:port, and bare domains while blocking unsafe schemes", () => {
		expect(normalizeHttpUrl("localhost:3000")).toBe("http://localhost:3000/");
		expect(normalizeHttpUrl("127.0.0.1:8080/app")).toBe("http://127.0.0.1:8080/app");
		expect(normalizeHttpUrl("example.com/docs")).toBe("https://example.com/docs");
		expect(normalizeHttpUrl("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
		expect(normalizeHttpUrl("javascript:alert(1)")).toBeNull();
		expect(normalizeHttpUrl("data:text/html,hi")).toBeNull();
		expect(normalizeHttpUrl("   ")).toBeNull();
	});

	it("validates allowed http and external schemes", () => {
		expect(isAllowedHttpUrl("https://example.com")).toBe(true);
		expect(isAllowedHttpUrl("file:///tmp/a.html")).toBe(false);
		expect(parseAllowedExternalUrl("mailto:test@example.com")).toBe("mailto:test@example.com");
		expect(parseAllowedExternalUrl("javascript:void(0)")).toBeNull();
		expect(extractOrigin("http://localhost:3000/dashboard")).toBe("http://localhost:3000");
		expect(extractOrigin("file:///tmp/index.html")).toBeNull();
	});

	it("enforces workspace containment for agent local files while allowing arbitrary existing files from address bar", () => {
		const workspace = createTempDir();
		const outside = createTempDir();
		const insideFile = join(workspace, "index.html");
		const outsideFile = join(outside, "external.html");
		writeFileSync(insideFile, "<h1>Inside</h1>");
		writeFileSync(outsideFile, "<h1>Outside</h1>");

		expect(resolveWorkspaceLocalFile("./index.html", workspace)).toBeTruthy();
		expect(resolveWorkspaceLocalFile(outsideFile, workspace)).toBeNull();
		expect(resolveWorkspaceLocalFile("../outside.html", workspace)).toBeNull();

		const agentAllowed = resolveNavigationTarget("./index.html", workspace, { workspaceOnlyLocalFiles: true });
		expect(agentAllowed.ok).toBe(true);
		if (agentAllowed.ok) expect(agentAllowed.url).toBe(pathToFileURL(agentAllowed.localPath!).toString());

		const agentDenied = resolveNavigationTarget(outsideFile, workspace, { workspaceOnlyLocalFiles: true });
		expect(agentDenied).toEqual({ ok: false, error: "LOCAL_FILE_NOT_ALLOWED" });

		const userAllowed = resolveNavigationTarget(outsideFile, workspace, { workspaceOnlyLocalFiles: false });
		expect(userAllowed.ok).toBe(true);

		const missingFile = resolveNavigationTarget(join(outside, "missing.html"), workspace);
		expect(missingFile).toEqual({ ok: false, error: "LOCAL_FILE_NOT_ALLOWED" });
	});

	it("scales CSS pixel bounds by uiZoomFactor and clamps within window content rect", () => {
		const scaled = scaleGuestRect({ x: 100, y: 50, width: 400, height: 300 }, 1.25);
		expect(scaled).toEqual({ x: 125, y: 62.5, width: 500, height: 375 });

		expect(clampGuestBounds({ x: 0, y: 0, width: 500, height: 400 }, scaled)).toEqual({
			x: 125,
			y: 62,
			width: 375,
			height: 337,
		});
		expect(
			clampGuestBounds({ x: 0, y: 0, width: 100, height: 100 }, { x: 200, y: 0, width: 50, height: 50 }),
		).toBeNull();
	});
});
