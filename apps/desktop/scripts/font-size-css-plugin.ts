import type { Plugin } from "vite";

const ARBITRARY_FONT_SIZE_SELECTOR = /text-\\\[[\d\\.]+(?:px|rem)\\\]/;
const LEAF_RULE_PATTERN = /([^{};]+)\{([^{}]+)\}/g;
const LITERAL_FONT_SIZE_DECLARATION =
	/(?<![-\w])font-size\s*:\s*(\d+(?:\.\d+)?)(px|rem)(?=\s*(?:!important\b|;|$))/g;
const THEME_TEXT_VAR_DECLARATION =
	/(?<![-\w])font-size\s*:\s*var\(--text-([a-z0-9]+)\)(?=\s*(?:!important\b|;|$))/g;

const LARGE_DISPLAY_TEXT_TOKENS = new Set(["3xl", "4xl", "5xl", "6xl", "7xl", "8xl", "9xl"]);

function scalePxFontSize(rawValue: string): string {
	const px = Number(rawValue);
	if (!Number.isFinite(px)) return `${rawValue}px`;
	// 极小角标（如 9px 未读计数）限制最大 12px，避免撑破固定尺寸的圆形徽标。
	if (px <= 9.5) {
		return `clamp(8px, calc(${rawValue}px * var(--tengen-font-scale, 1)), 12px)`;
	}
	// 超大装饰/统计数字使用温和上限，避免大字号下撑破卡片布局。
	if (px >= 26) {
		return `calc(${rawValue}px * min(var(--tengen-font-scale, 1), 1.2))`;
	}
	return `calc(${rawValue}px * var(--tengen-font-scale, 1))`;
}

function scaleThemeTextToken(token: string): string {
	if (LARGE_DISPLAY_TEXT_TOKENS.has(token)) {
		return `calc(var(--text-${token}) * min(var(--tengen-font-scale, 1), 1.2))`;
	}
	return `calc(var(--text-${token}) * var(--tengen-font-scale, 1))`;
}

/**
 * 重写 Tailwind 生成的字号工具类，使字号通过 `--tengen-font-scale` 实时缩放且在元素自身求值。
 *
 * 不能改 `html { font-size }`：Tailwind v4 间距/宽高基于 `rem`，改根字号会扭曲布局与标题栏几何对齐，
 * 且仓库中大量 `text-[Npx]` 不会随 `rem` 变化。也不能只在 `:root` 上覆写 `--text-xs`：CSS 自定义属性
 * 在定义节点求值，会导致子作用域 `[data-font-scope="process"]` 无法覆盖标准 `text-*` 类。
 */
export function transformFontSizeCss(css: string): string {
	if (!css.includes("font-size")) return css;

	return css.replace(LEAF_RULE_PATTERN, (fullMatch, selector: string, body: string) => {
		const trimmedSelector = selector.trimStart();
		if (trimmedSelector.startsWith("@")) return fullMatch;

		let nextBody = body.replace(
			THEME_TEXT_VAR_DECLARATION,
			(_decl, token: string) => `font-size: ${scaleThemeTextToken(token)}`,
		);

		if (ARBITRARY_FONT_SIZE_SELECTOR.test(selector)) {
			nextBody = nextBody.replace(
				LITERAL_FONT_SIZE_DECLARATION,
				(_decl, rawValue: string, unit: string) => {
					if (unit === "px") return `font-size: ${scalePxFontSize(rawValue)}`;
					return `font-size: calc(${rawValue}rem * var(--tengen-font-scale, 1))`;
				},
			);
		}

		return nextBody === body ? fullMatch : `${selector}{${nextBody}}`;
	});
}

function isCssAssetId(id: string): boolean {
	const [cleanId] = id.split("?", 1);
	if (!cleanId) return false;
	return cleanId.endsWith(".css") || id.includes("&lang.css");
}

/**
 * 必须以 `enforce: "pre"` 挂在 `tailwindcss()` 之后：在 dev 与 build 模式下都紧接 Tailwind 产物运行，
 * 且早于 Vite 内置 `vite:css` 将样式转成 JS 模块。
 */
export function fontSizeCssTransform(): Plugin {
	return {
		name: "tengen-font-size-css",
		enforce: "pre",
		transform(code, id) {
			if (!isCssAssetId(id) || !code.includes("font-size")) return null;
			const transformed = transformFontSizeCss(code);
			if (transformed === code) return null;
			return { code: transformed, map: null };
		},
	};
}
