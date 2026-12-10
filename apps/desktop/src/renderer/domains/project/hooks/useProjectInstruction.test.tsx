// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useProjectInstruction } from "./useProjectDetailPageModel";

const readFile = vi.fn();
const writeFile = vi.fn();

Object.defineProperty(window, "tengen", {
	configurable: true,
	value: { fs: { readFile, writeFile } },
});

afterEach(() => {
	vi.resetAllMocks();
});

describe("project instruction files", () => {
	it("loads AGENTS.md for the active project and reloads when cwd changes", async () => {
		readFile.mockImplementation(async (path: string) => ({
			content: path === "/project-b/AGENTS.md" ? "Project B rules" : "Project A rules",
		}));
		writeFile.mockResolvedValue(undefined);
		const { result, rerender } = renderHook(({ cwd }: { cwd: string }) => useProjectInstruction(cwd), {
			initialProps: { cwd: "/project-a" },
		});
		await waitFor(() => expect(result.current.content).toBe("Project A rules"));
		act(() => result.current.setContent("Draft A rules"));
		expect(result.current.isDirty).toBe(true);
		rerender({ cwd: "/project-b" });
		await waitFor(() => expect(result.current.content).toBe("Project B rules"));
		expect(result.current.isDirty).toBe(false);
		expect(readFile.mock.calls.map(([path]) => path)).toEqual(["/project-a/AGENTS.md", "/project-b/AGENTS.md"]);
	});

	it("creates AGENTS.md when missing and reports a failed save without losing the draft", async () => {
		readFile.mockRejectedValue(new Error("ENOENT"));
		writeFile.mockRejectedValueOnce(new Error("permission denied")).mockResolvedValueOnce(undefined);
		const { result } = renderHook(() => useProjectInstruction("/project"));
		await waitFor(() => expect(result.current.loading).toBe(false));
		act(() => result.current.setContent("Agent rules"));
		await act(async () => result.current.save());
		expect(result.current.saveStatus).toBe("error");
		expect(result.current.isDirty).toBe(true);
		await act(async () => result.current.save());
		expect(writeFile).toHaveBeenLastCalledWith("/project/AGENTS.md", "Agent rules");
		expect(result.current.saveStatus).toBe("saved");
		expect(result.current.isDirty).toBe(false);
	});
});
