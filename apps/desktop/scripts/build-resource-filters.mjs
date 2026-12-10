// 可选应用图标只在运行时由 app-icon-service 读取：macOS 用自带超椭圆遮罩的 *-mac.png，
// Windows / Linux 用自带圆角的 *-round.png。无后缀的 <id>.png 是作图源文件，运行时不读，
// 不进任何安装包；设置页预览图由 renderer 自己打包。
export const APP_ICON_RESOURCE_FILTERS = Object.freeze({
	darwin: "app-icons/*-mac.png",
	roundedCorners: "app-icons/*-round.png",
});

export function resolveBuildResourceFilters(families) {
	const filters = new Set(["pet/**/*"]);
	if (families.has("darwin")) {
		filters.add(APP_ICON_RESOURCE_FILTERS.darwin);
		filters.add("icon.icns");
		filters.add("icon.png");
		filters.add("icon-dock.png");
		filters.add("tray/mac/*.png");
	}
	if (families.has("linux")) {
		filters.add(APP_ICON_RESOURCE_FILTERS.roundedCorners);
		filters.add("icon.png");
	}
	if (families.has("win32")) {
		filters.add(APP_ICON_RESOURCE_FILTERS.roundedCorners);
		filters.add("icon.ico");
		// file-transfer.ts 使用 PNG 作为可缩放的原生拖拽图标。
		filters.add("icon.png");
		filters.add("tray/win/*.ico");
	}
	return [...filters];
}
