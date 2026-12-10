import { BrowserCaptureDialog } from "@shared/components/BrowserCaptureDialog";
import { activeInputDraftKeyAtom } from "@shared/store/atoms";
import { BrowserSelectionView } from "@tengen-agent/theme-ui/activity";
import { BrowserPanelView } from "@tengen-agent/theme-ui/activity/BrowserPanelView";
import { ButtonGroup, ButtonGroupItem } from "@tengen-agent/ui/button-group";
import { useAtomValue } from "jotai";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useBrowserCapture } from "../hooks/useBrowserCapture";
import { useBrowserPanelModel } from "../hooks/useBrowserPanelModel";

/**
 * 宿主托管内置浏览器连接层：
 * - 页面和 WebContentsView 由 Electron Main `BuiltinBrowserHost` 按 `(workspaceId, tabId)` 拥有；
 * - 本组件仅渲染工具栏、内嵌多标签栏、占位洞及选区截图浮层，切换面板/工作空间零重载。
 */
export function BrowserPanel(): JSX.Element {
	const [captureActive, setCaptureActive] = useState(false);
	const [captureFrame, setCaptureFrame] = useState<{ dataUrl: string; width: number; height: number } | null>(null);

	const model = useBrowserPanelModel({
		captureActive,
		captureFrozenFrame: captureFrame,
	});
	const capture = useBrowserCapture({
		workspaceId: model.workspaceId,
		tabId: model.activeTabId,
		url: model.currentUrl,
	});

	// 同步 capture 选区状态与冻结帧给 model（驱动原生 WebContentsView 及时 park 与展示冻结帧底图）。
	const nextCaptureActive = capture.mode !== null || capture.preview !== null;
	if (nextCaptureActive !== captureActive) {
		setCaptureActive(nextCaptureActive);
	}
	if (capture.frozenFrame !== captureFrame) {
		setCaptureFrame(capture.frozenFrame);
	}

	const { t } = useTranslation("chat");
	const draftKey = useAtomValue(activeInputDraftKeyAtom);
	const selectionToolbar = capture.mode ? (
		<ButtonGroup aria-label={t("browserCapture.hint")}>
			{capture.mode === "element" && (
				<>
					<ButtonGroupItem
						label={t("browserCapture.expand")}
						disabled={!capture.locked || capture.busy || capture.level >= (capture.inspection?.elements.length ?? 0) - 1}
						onClick={capture.expand}
					/>
					<ButtonGroupItem
						label={t("browserCapture.shrink")}
						disabled={!capture.locked || capture.busy || capture.level === 0}
						onClick={capture.shrink}
					/>
				</>
			)}
			<ButtonGroupItem
				active
				label={t(capture.busy ? "browserCapture.busy" : "browserCapture.confirm")}
				disabled={
					capture.busy ||
					!capture.rect ||
					capture.rect.width < 2 ||
					capture.rect.height < 2 ||
					(capture.mode === "element" && !capture.locked)
				}
				onClick={capture.confirm}
			/>
			<ButtonGroupItem label={t("browserCapture.cancel")} onClick={capture.cancel} />
		</ButtonGroup>
	) : null;

	return (
		<>
			<BrowserPanelView
				{...model}
				captureAction={{
					label: t("browserCapture.select"),
					disabled:
						!draftKey || !model.activeTabId || !model.hasPage || model.loading || model.failed || !!capture.mode,
					onClick: capture.start,
				}}
			>
				{capture.mode && (
					<BrowserSelectionView
						mode={capture.mode}
						viewport={capture.inspection?.viewport ?? { width: 1, height: 1 }}
						rect={capture.rect}
						disabled={capture.busy || !capture.inspection}
						label={t("browserCapture.hint")}
						onInspect={capture.inspect}
						onRegionChange={capture.setRegion}
						onScroll={capture.scroll}
						toolbar={selectionToolbar}
					/>
				)}
			</BrowserPanelView>
			{capture.preview && (
				<BrowserCaptureDialog capture={capture.preview} onCancel={capture.cancel} onSave={capture.add} />
			)}
		</>
	);
}
