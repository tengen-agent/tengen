import { AppBootLoadingView } from "@tengen-agent/theme-ui/app-boot";
import { createRoot } from "react-dom/client";
import { preloadStartupPage } from "./root-layout/preload-startup-page";
import { installHairlineVariable } from "./shared/lib/hairline";
import { installInactiveWindowAnimationPause } from "./shared/lib/inactive-window-animations";
import { installLiveAnimations } from "./shared/lib/live-animations";
import { applyPlatformAttribute } from "./shared/lib/platform";
import { readStoredAnimationPreferences, subscribeAnimationPreferences } from "./shared/theme/animation-preferences";
import { applyInitialTheme } from "./shared/theme/apply";
import { applyInitialFontSizePreferences } from "./shared/theme/font-size";
import { applyInitialUserBubbleAppearance } from "./shared/theme/user-bubble-appearance";
import { initializeViteHmrDiagnostics } from "./diagnostics/vite-hmr-diagnostics";
import "./styles.css";

initializeViteHmrDiagnostics();

// 在首个 React 节点挂载前同步恢复持久化主题、字号与光标，保证窗口首次可见时已使用实际设计令牌。
applyPlatformAttribute();
applyInitialTheme();
applyInitialFontSizePreferences();
applyInitialUserBubbleAppearance();
// 页面缩放到非整数倍时，让需要和边框对齐的拼接处用真实的发丝线宽（见 hairline.ts）。
installHairlineVariable();
// 窗口看不见（最小化、隐藏到托盘）时停掉无限循环的动画：没人看的时候不该为它付费。
// 外观设置里打开「失去焦点时暂停动画」后，切到别的应用也停。
const inactiveWindowAnimationPause = installInactiveWindowAnimationPause({
	pauseWhenUnfocused: readStoredAnimationPreferences().pauseWhenUnfocused,
});
subscribeAnimationPreferences((preferences) =>
	inactiveWindowAnimationPause.setPauseWhenUnfocused(preferences.pauseWhenUnfocused),
);
// 「进行中」指示器的呼吸/波纹由这里统一挂 steps(16) 合成器动画并锁同一相位：整页每秒最多多出 10 帧。
installLiveAnimations();

const rootElement = document.getElementById("root");
if (!rootElement) {
	throw new Error("Missing root element");
}

const root = createRoot(rootElement);
const appReadyPromise = window.tengen.appLifecycle.whenReady();

root.render(<AppBootLoadingView />);

// 两帧后再通知主进程显示窗口，确保主题变量与 theme-ui 启动骨架已经完成绘制。
const bootPaintedPromise = new Promise<void>((resolve) => {
	requestAnimationFrame(() => {
		requestAnimationFrame(() => {
			window.tengen.appLifecycle.reportRendererBootPainted();
			resolve();
		});
	});
});
const renderAppPromise = import("./renderApp");
if (import.meta.env.DEV) void preloadStartupPage(window.location.hash);

void Promise.all([appReadyPromise, bootPaintedPromise, renderAppPromise])
	.then(([, , { renderApp }]) => {
		renderApp(root);
	})
	.catch((error: unknown) => {
		console.error("Failed to initialize renderer", error);
	});
