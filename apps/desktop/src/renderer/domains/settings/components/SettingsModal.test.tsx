// @vitest-environment jsdom
import {
	aboutDialogOpenAtom,
	closeSettingsModal,
	confirmDialogAtom,
	diagnosticsExportDialogOpenAtom,
	filePreviewAtom,
	openSettingsModal,
	settingsModalAtom,
	updaterCurrentNotesDialogOpenAtom,
	updaterRestartDialogOpenAtom,
} from "@shared/store/atoms";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ShortcutRecorderView } from "@tengen-agent/theme-ui/settings/ShortcutRecorderView";
import { getDefaultStore } from "jotai";
import { useEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsModal } from "./SettingsModal";

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string) =>
			({
				title: "设置",
				"actions.close": "关闭",
			})[key] ?? key,
	}),
}));

vi.mock("@shared/lib/shortcuts", () => ({
	getEffectiveShortcut: () => "mod+,",
	loadShortcutBindings: async () => ({}),
}));

vi.mock("../../../route-page-loaders", () => ({
	loadSettingsPage: async () => ({
		default: function MockSettingsPage(): JSX.Element {
			const [subDialogOpen, setSubDialogOpen] = useState(false);
			return (
				<div data-testid="mock-settings-page">
					<button type="button" onClick={() => setSubDialogOpen(true)}>
						打开子弹窗
					</button>
					<ShortcutRecorderView
						value="mod+k"
						onChange={() => undefined}
						onReset={() => undefined}
						isDefault
						placeholder="按下快捷键..."
						resetLabel="重置"
						eventToShortcut={(e) => (e.key === "k" ? "k" : null)}
					/>
					{subDialogOpen && (
						<div data-slot="dialog-content">
							<span>二级编辑弹窗</span>
							<button type="button" onClick={() => setSubDialogOpen(false)}>
								关闭子弹窗
							</button>
						</div>
					)}
				</div>
			);
		},
	}),
}));

afterEach(() => {
	cleanup();
	closeSettingsModal();
	const store = getDefaultStore();
	store.set(confirmDialogAtom, null);
	store.set(aboutDialogOpenAtom, false);
	store.set(updaterRestartDialogOpenAtom, false);
	store.set(updaterCurrentNotesDialogOpenAtom, false);
	store.set(diagnosticsExportDialogOpenAtom, false);
	store.set(filePreviewAtom, null);
});

describe("SettingsModal", () => {
	it("打开和关闭设置弹窗时底页保持挂载，不卸载重绘，并恢复焦点", async () => {
		let mountCount = 0;
		let unmountCount = 0;

		function UnderlyingChat(): JSX.Element {
			useEffect(() => {
				mountCount += 1;
				return () => {
					unmountCount += 1;
				};
			}, []);
			return (
				<main>
					<button type="button" onClick={() => openSettingsModal({ tab: "general" })}>
						打开设置
					</button>
				</main>
			);
		}

		render(
			<>
				<UnderlyingChat />
				<SettingsModal />
			</>,
		);

		const trigger = screen.getByRole("button", { name: "打开设置" });
		trigger.focus();
		fireEvent.click(trigger);

		const dialog = await screen.findByRole("dialog", { name: "设置" });
		expect(dialog).toBeTruthy();
		expect(await screen.findByTestId("mock-settings-page")).toBeTruthy();
		expect(mountCount).toBe(1);
		expect(unmountCount).toBe(0);

		// 点击右上角关闭按钮
		fireEvent.click(screen.getByRole("button", { name: "关闭" }));
		await waitFor(() => {
			expect(getDefaultStore().get(settingsModalAtom).open).toBe(false);
		});
		expect(unmountCount).toBe(0);
		expect(document.activeElement).toBe(trigger);
	});

	it("Escape 与遮罩点击在无二级浮层时关闭，存在二级弹窗或确认框时让渡不级联误关", async () => {
		render(<SettingsModal />);

		openSettingsModal({ tab: "general" });
		expect(await screen.findByTestId("mock-settings-page")).toBeTruthy();

		// 打开二级 Dialog：Escape 不应被拦截（不 preventDefault），且不关闭设置弹窗
		fireEvent.click(screen.getByRole("button", { name: "打开子弹窗" }));
		expect(screen.getByText("二级编辑弹窗")).toBeTruthy();

		const subEscEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
		document.dispatchEvent(subEscEvent);
		expect(subEscEvent.defaultPrevented).toBe(false);
		expect(getDefaultStore().get(settingsModalAtom).open).toBe(true);

		const backdrop = document.querySelector<HTMLElement>('[data-slot="settings-modal-backdrop"]');
		expect(backdrop).toBeTruthy();
		fireEvent.mouseDown(backdrop!);
		expect(getDefaultStore().get(settingsModalAtom).open).toBe(true);

		// 关闭二级 Dialog 后，存在全局 ConfirmDialog 时同样不关闭设置
		fireEvent.click(screen.getByRole("button", { name: "关闭子弹窗" }));
		getDefaultStore().set(confirmDialogAtom, {
			title: "确认删除",
			message: "测试",
			onConfirm: () => undefined,
		});
		fireEvent.keyDown(document, { key: "Escape" });
		expect(getDefaultStore().get(settingsModalAtom).open).toBe(true);

		// 清空 ConfirmDialog 后，按 Escape 正常关闭设置
		getDefaultStore().set(confirmDialogAtom, null);
		fireEvent.keyDown(document, { key: "Escape" });
		expect(getDefaultStore().get(settingsModalAtom).open).toBe(false);
	});

	it("快捷键录制态按 Escape 仅退出录制，不关闭设置弹窗", async () => {
		render(<SettingsModal />);

		openSettingsModal({ tab: "shortcuts" });
		expect(await screen.findByTestId("mock-settings-page")).toBeTruthy();

		const recorderBtn = document.querySelector<HTMLButtonElement>("button:not([aria-label])");
		expect(recorderBtn).toBeTruthy();
		// 点开录制按钮（第二个普通按钮是 ShortcutRecorderView）
		const buttons = screen.getAllByRole("button");
		const recorder = buttons.find((btn) => btn.textContent?.includes("K") || btn.textContent?.includes("k"));
		expect(recorder).toBeTruthy();
		fireEvent.click(recorder!);
		expect(recorder!.getAttribute("data-shortcut-recording")).toBe("true");

		// 录制中按 Escape：退出录制，设置弹窗保持打开
		fireEvent.keyDown(document, { key: "Escape" });
		expect(recorder!.getAttribute("data-shortcut-recording")).toBeNull();
		expect(getDefaultStore().get(settingsModalAtom).open).toBe(true);
	});

	it("点击遮罩在无更高浮层时关闭设置弹窗", async () => {
		render(<SettingsModal />);

		openSettingsModal({ tab: "general" });
		expect(await screen.findByTestId("mock-settings-page")).toBeTruthy();

		const backdrop = document.querySelector<HTMLElement>('[data-slot="settings-modal-backdrop"]');
		expect(backdrop).toBeTruthy();
		fireEvent.mouseDown(backdrop!);
		expect(getDefaultStore().get(settingsModalAtom).open).toBe(false);
	});

	it("上层存在版本检查弹窗、诊断导出弹窗或文件预览灯箱时，Escape 与遮罩点击均不误关设置弹窗", async () => {
		render(<SettingsModal />);

		openSettingsModal({ tab: "about" });
		expect(await screen.findByTestId("mock-settings-page")).toBeTruthy();

		const store = getDefaultStore();
		const backdrop = document.querySelector<HTMLElement>('[data-slot="settings-modal-backdrop"]');
		expect(backdrop).toBeTruthy();

		// 版本检查弹窗打开时让渡 Escape 与遮罩点击
		store.set(updaterRestartDialogOpenAtom, true);
		fireEvent.keyDown(document, { key: "Escape" });
		fireEvent.mouseDown(backdrop!);
		expect(store.get(settingsModalAtom).open).toBe(true);
		store.set(updaterRestartDialogOpenAtom, false);

		// 导出诊断包弹窗打开时让渡 Escape
		store.set(diagnosticsExportDialogOpenAtom, true);
		fireEvent.keyDown(document, { key: "Escape" });
		expect(store.get(settingsModalAtom).open).toBe(true);
		store.set(diagnosticsExportDialogOpenAtom, false);

		// 图片灯箱打开时让渡 Escape（例如从版本介绍点开配图）
		store.set(filePreviewAtom, { name: "preview.webp", url: "data:image/webp;base64,UklGRg==", kind: "image" });
		fireEvent.keyDown(document, { key: "Escape" });
		expect(store.get(settingsModalAtom).open).toBe(true);
		store.set(filePreviewAtom, null);

		// 所有上层全局浮层关闭后，Escape 恢复正常关闭设置弹窗
		fireEvent.keyDown(document, { key: "Escape" });
		expect(store.get(settingsModalAtom).open).toBe(false);
	});
});
