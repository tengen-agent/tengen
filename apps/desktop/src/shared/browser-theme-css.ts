/**
 * 内置浏览器是独立文档，宿主的 `color-scheme` 不会随进程边界自动传入。
 * 把宿主解析后的主题作为 `color-scheme` 注入 guest，确保滚动条与表单控件跟随深浅色，
 * 同时不覆写站点自身的具体配色。
 */
export function browserThemeCss(theme: "light" | "dark"): string {
	return `:root { color-scheme: ${theme}; }`;
}
