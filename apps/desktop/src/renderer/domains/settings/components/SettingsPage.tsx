import { useThemeSurface } from "@tengen-agent/theme-sdk/appearance";
import { lazy, Suspense, type ComponentType, type LazyExoticComponent } from "react";
import { SettingsPageView } from "./SettingsPageView";
import { SETTINGS_TAB_LOADERS, useIdleSettingsTabPrefetch } from "./settings-tab-loaders";
import type { ActiveSettingsTab } from "./types";
import { useSettingsPageModel } from "./useSettingsPageModel";
import "./settings-highlight.css";

/** MCP 已迁至扩展 → 连接器，extensions 已迁至主侧边栏「更多 → 插件配置」；二者不在此处渲染。 */
const SETTINGS_CONTENT: Record<ActiveSettingsTab, LazyExoticComponent<ComponentType>> = {
	usage: lazy(SETTINGS_TAB_LOADERS.usage),
	general: lazy(SETTINGS_TAB_LOADERS.general),
	launcher: lazy(SETTINGS_TAB_LOADERS.launcher),
	appearance: lazy(SETTINGS_TAB_LOADERS.appearance),
	conversation: lazy(SETTINGS_TAB_LOADERS.conversation),
	models: lazy(SETTINGS_TAB_LOADERS.models),
	environment: lazy(SETTINGS_TAB_LOADERS.environment),
	storage: lazy(SETTINGS_TAB_LOADERS.storage),
	experimental: lazy(SETTINGS_TAB_LOADERS.experimental),
	permissions: lazy(SETTINGS_TAB_LOADERS.permissions),
	im: lazy(SETTINGS_TAB_LOADERS.im),
	webhook: lazy(SETTINGS_TAB_LOADERS.webhook),
	spaces: lazy(SETTINGS_TAB_LOADERS.spaces),
	shortcuts: lazy(SETTINGS_TAB_LOADERS.shortcuts),
	appshot: lazy(SETTINGS_TAB_LOADERS.appshot),
	archive: lazy(SETTINGS_TAB_LOADERS.archive),
	context: lazy(SETTINGS_TAB_LOADERS.context),
	knowledge: lazy(SETTINGS_TAB_LOADERS.knowledge),
	pet: lazy(SETTINGS_TAB_LOADERS.pet),
	remote: lazy(SETTINGS_TAB_LOADERS.remote),
	sshHosts: lazy(SETTINGS_TAB_LOADERS.sshHosts),
	about: lazy(SETTINGS_TAB_LOADERS.about),
};

/** 离线语音模型与 OCR 引擎区段追加在「环境」页内容之后，不新增设置分类。 */
const SpeechInputSettings = lazy(() =>
	import("./SpeechInputSettings").then((module) => ({ default: module.SpeechInputSettings })),
);
const OcrEngineSettings = lazy(() =>
	import("./OcrEngineSettings").then((module) => ({ default: module.OcrEngineSettings })),
);

export function SettingsPage(): JSX.Element {
	const model = useSettingsPageModel();
	const contentSurface = useThemeSurface("settings.pageContent");
	const activeTab = model.activeTab;
	const Content = SETTINGS_CONTENT[activeTab];

	useIdleSettingsTabPrefetch(activeTab);

	const content = (
		<Suspense fallback={null}>
			{/* key=tab：切换侧栏时重挂载，避免不同 tab 复用同一组件实例的残留状态 */}
			<div key={activeTab} className="w-full min-h-0">
				<Content />
				{activeTab === "environment" ? (
					<>
						<Suspense fallback={null}>
							<SpeechInputSettings />
						</Suspense>
						<Suspense fallback={null}>
							<OcrEngineSettings />
						</Suspense>
					</>
				) : null}
			</div>
		</Suspense>
	);

	return (
		<SettingsPageView
			content={content}
			contentSurfaceRootClassName={contentSurface?.rootClassName}
			model={model}
		/>
	);
}
