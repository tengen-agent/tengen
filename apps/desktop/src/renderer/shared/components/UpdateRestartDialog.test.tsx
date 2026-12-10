// @vitest-environment jsdom
import commonZh from "@/shared/i18n/locales/zh/common.json";
import { FilePreviewDialog } from "@domains/file-preview/components/FilePreviewDialog";
import {
	filePreviewAtom,
	updaterRestartDialogOpenAtom,
	updaterStateAtom,
} from "@shared/store/atoms";
import { diagnosticsExportDialogOpenAtom } from "@shared/store/diagnostics-export-atoms";
import { cleanup, render, screen } from "@testing-library/react";
import { createInstance } from "i18next";
import { createStore, Provider } from "jotai";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it } from "vitest";
import { DiagnosticsExportDialog } from "./DiagnosticsExportDialog";
import { UpdateRestartDialog } from "./UpdateRestartDialog";

async function createI18n() {
	const i18n = createInstance();
	await i18n.init({ lng: "zh", resources: { zh: { common: commonZh } } });
	return i18n;
}

afterEach(() => {
	cleanup();
});

describe("全局弹窗 Portal 层级隔离", () => {
	it("版本检查弹窗挂到 document.body，不被 AppFrame 的 isolate 层叠上下文困住", async () => {
		const i18n = await createI18n();
		const store = createStore();
		store.set(updaterStateAtom, { phase: "idle", currentVersion: "0.6.50" });
		store.set(updaterRestartDialogOpenAtom, true);

		const { container } = render(
			<Provider store={store}>
				<I18nextProvider i18n={i18n}>
					<div className="isolate">
						<UpdateRestartDialog />
					</div>
				</I18nextProvider>
			</Provider>,
		);

		const dialog = screen.getByRole("dialog", { name: commonZh.updateDialog.latestTitle });
		expect(container.contains(dialog)).toBe(false);
		expect(document.body.contains(dialog)).toBe(true);
	});

	it("导出诊断包弹窗挂到 document.body，不被 AppFrame 的 isolate 层叠上下文困住", async () => {
		const i18n = await createI18n();
		const store = createStore();
		store.set(diagnosticsExportDialogOpenAtom, true);

		const { container } = render(
			<Provider store={store}>
				<I18nextProvider i18n={i18n}>
					<div className="isolate">
						<DiagnosticsExportDialog />
					</div>
				</I18nextProvider>
			</Provider>,
		);

		const dialog = screen.getByRole("dialog", { name: commonZh.diagnosticsExport.title });
		expect(container.contains(dialog)).toBe(false);
		expect(document.body.contains(dialog)).toBe(true);
	});

	it("文件预览灯箱挂到 document.body，避免从版本介绍打开配图时被压在弹窗下方", async () => {
		const i18n = await createI18n();
		const store = createStore();
		store.set(filePreviewAtom, {
			name: "whats-new.webp",
			url: "data:image/webp;base64,UklGRg==",
			kind: "image",
		});

		const { container } = render(
			<Provider store={store}>
				<I18nextProvider i18n={i18n}>
					<div className="isolate">
						<FilePreviewDialog />
					</div>
				</I18nextProvider>
			</Provider>,
		);

		const closeButton = screen.getByTitle(commonZh.filePreview.close);
		expect(container.contains(closeButton)).toBe(false);
		expect(document.body.contains(closeButton)).toBe(true);
	});
});
