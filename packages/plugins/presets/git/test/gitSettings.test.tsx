// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitSettingsView } from "../src/components/GitSettingsView";
import { setGitCommand, setStorageApi } from "../src/git/runtime";

const pickerCapture = vi.hoisted(() => ({
	lastProps: null as {
		value: string | null;
		onChange: (key: string | null) => void;
		reasoning?: { value: string | undefined; onChange: (level: string) => void; fallback?: "default" | "lowest" };
		emptyOption?: { label: string };
	} | null,
}));

vi.mock("@tengen-agent/plugin-sdk", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@tengen-agent/plugin-sdk")>();
	return {
		...actual,
		useTranslation: () => ({ t: (key: string) => key, locale: "en" }),
		useActivityTab: () => ({ cwd: "/repo" }),
		// 宿主的模型选择器由宿主经 bridge 注入；插件测试里用窄 fake 代替，
		// 保留受控 value、reasoning 与空值项，好断言设置页与宿主控件的交互。
		ModelPicker: (props: {
			value: string | null;
			onChange: (key: string | null) => void;
			reasoning?: { value: string | undefined; onChange: (level: string) => void; fallback?: "default" | "lowest" };
			emptyOption?: { label: string };
		}) => {
			pickerCapture.lastProps = props;
			return (
				<div>
					<button type="button" data-testid="host-model-picker">
						{props.value ?? props.emptyOption?.label ?? ""}
						{props.reasoning?.value ? `:${props.reasoning.value}` : ""}
					</button>
					<button type="button" data-testid="pick-terra" onClick={() => props.onChange("openai/gpt-6.1-terra")}>
						pick-terra
					</button>
					<button type="button" data-testid="pick-medium" onClick={() => props.reasoning?.onChange("medium")}>
						pick-medium
					</button>
					<button type="button" data-testid="pick-default" onClick={() => props.onChange(null)}>
						pick-default
					</button>
				</div>
			);
		},
	};
});

afterEach(() => {
	cleanup();
});

function host(): void {
	setGitCommand({
		run: vi.fn(async (_file: string, args: string[] = []) =>
			args[0] === "--version"
				? { exitCode: 0, stdout: "git version 2.43.0\n", stderr: "" }
				: { exitCode: 0, stdout: "true\n", stderr: "" },
		),
	});
	// 已保存过「提交后自动推送」，用来确认读回来的值真的喂给了宿主控件。
	storageWith({ messageTemplate: "", modelKey: "openai/gpt-5", pushAfterCommit: true, confirmDiscard: true });
}

/** 插件的设置读写走 storage.readFile/writeFile，内容是一份 JSON。 */
function storageWith(value: Record<string, unknown> | null): void {
	setStorageApi({
		readFile: async () => (value === null ? null : JSON.stringify(value)),
		writeFile: async () => ({ revision: "1", changedPaths: [] }),
	} as never);
}

describe("Git settings page chrome", () => {
	it("composes the page from the host's setting sections instead of drawing its own cards", async () => {
		host();
		render(<GitSettingsView />);

		await screen.findByText("settings.commitSectionTitle");
		expect(screen.getByText("settings.behaviorSectionTitle")).toBeTruthy();

		// SettingSection 由宿主提供：标题与卡片容器上带着它自己的锚点标记，自绘的 div 不会有。
		expect(document.querySelector('[data-setting-section-id="git-commit-message"]')).not.toBeNull();
		expect(document.querySelector('[data-setting-section-id="git-panel-behavior"]')).not.toBeNull();
	});

	it("uses the host model picker and shows the saved model key", async () => {
		host();
		render(<GitSettingsView />);

		const picker = await screen.findByTestId("host-model-picker");
		expect(picker.textContent).toBe("openai/gpt-5");
	});

	it("falls back to the follow-default label when no model is pinned", async () => {
		host();
		storageWith({ messageTemplate: "", modelKey: null, pushAfterCommit: false, confirmDiscard: true });
		render(<GitSettingsView />);

		const picker = await screen.findByTestId("host-model-picker");
		expect(picker.textContent).toBe("settings.modelDefault");
	});

	it("wires lowest-fallback reasoning selection, persists explicit level, and resets reasoning on model change", async () => {
		host();
		let persistedRaw: string | null = JSON.stringify({
			messageTemplate: "",
			modelKey: "openai/gpt-5",
			reasoning: "high",
			pushAfterCommit: false,
			confirmDiscard: true,
		});
		setStorageApi({
			readFile: async () => persistedRaw,
			writeFile: async (_path: string, content: string) => {
				persistedRaw = content;
				return { revision: "2", changedPaths: [] };
			},
		} as never);
		render(<GitSettingsView />);

		const picker = await screen.findByTestId("host-model-picker");
		expect(picker.textContent).toBe("openai/gpt-5:high");
		expect(pickerCapture.lastProps?.reasoning?.fallback).toBe("lowest");

		// Switching model drops stale reasoning so the new model falls back to its own lowest level.
		fireEvent.click(screen.getByTestId("pick-terra"));
		expect(picker.textContent).toBe("openai/gpt-6.1-terra");

		fireEvent.click(screen.getByTestId("pick-medium"));
		expect(picker.textContent).toBe("openai/gpt-6.1-terra:medium");

		fireEvent.click(screen.getByRole("button", { name: "settings.save" }));
		await screen.findByText("settings.saved");
		expect(JSON.parse(persistedRaw ?? "{}")).toMatchObject({
			modelKey: "openai/gpt-6.1-terra",
			reasoning: "medium",
		});

		// Clearing back to default model also clears reasoning.
		fireEvent.click(screen.getByTestId("pick-default"));
		expect(picker.textContent).toBe("settings.modelDefault");
	});
});
